import { randomUUID } from "node:crypto";
import type { PlatformModule, PlatformModuleOptions, PlatformScope } from "./agent-platform-types.js";
import { BrowserPolicyError } from "./browser-egress.js";
import { errorResult } from "./browser-tools.js";

export interface BrowserOperation {
  id: string; owner_id: string; agent_id: string; conversation_id: string; source_message_id: string;
  source_version: string;
  run_id: string; tool_name: string; input_cipher: string; result: Record<string, unknown> | null;
  status: string; deadline: Date; provider: string; executor_id: string; created_at: Date;
}
const purpose = (op: Pick<BrowserOperation, "id" | "owner_id" | "agent_id">) => `browser-operation:${op.owner_id}:${op.agent_id}:${op.id}`;

/** Durable external-effect outbox. Never wait for browser I/O under the application state lease. */
export function createBrowserOperationQueue(options: PlatformModuleOptions & { browser: PlatformModule; execute?: PlatformModule["execute"] }) {
  const env = options.env ?? process.env;
  const provider = env.MEWA_BROWSER_PROVIDER || "local", executorId = randomUUID();
  const active = new Set<AbortController>();
  let closing = false;
  return {
    async initialize() {
      const client = await options.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended('mewa-browser-operations-schema',0))");
        await client.query(`CREATE TABLE IF NOT EXISTS mewa_browser_operations (
          id uuid PRIMARY KEY,owner_id text NOT NULL,agent_id text NOT NULL,conversation_id text NOT NULL,source_message_id text NOT NULL,
          source_version text NOT NULL,
          run_id text NOT NULL,tool_name text NOT NULL,input_cipher text NOT NULL,result jsonb,
          status text NOT NULL DEFAULT 'queued',delivered boolean NOT NULL DEFAULT false,
          provider text NOT NULL,executor_id text NOT NULL,deadline timestamptz NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
          UNIQUE(owner_id,agent_id,run_id));
          CREATE INDEX IF NOT EXISTS mewa_browser_operations_pending ON mewa_browser_operations(status,delivered,created_at);`);
        await client.query("COMMIT");
      } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    },
    async submit(name: string, input: unknown, scope: PlatformScope) {
      try {
        if (!scope.browserRequest?.sourceMessageId) throw new BrowserPolicyError("BROWSER_AUTH_REQUIRED", "浏览器操作需要当前主人的聊天请求。");
        const client = await options.pool.connect();
        try {
          await client.query("BEGIN"); await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`browser-queue:${scope.ownerId}`]);
          let operation = (await client.query<BrowserOperation>("SELECT * FROM mewa_browser_operations WHERE owner_id=$1 AND agent_id=$2 AND run_id=$3", [scope.ownerId, scope.agentId, scope.runId])).rows[0];
          if (!operation) {
            if (scope.browserRequest.parentOperationId) {
              const parent = (await client.query<BrowserOperation>("SELECT * FROM mewa_browser_operations WHERE id=$1 AND owner_id=$2 AND agent_id=$3 AND conversation_id=$4 AND source_message_id=$5 AND status='completed'", [scope.browserRequest.parentOperationId, scope.ownerId, scope.agentId, scope.conversationId, scope.browserRequest.sourceMessageId])).rows[0];
              if (!parent || scope.runId !== `browser-${parent.id}` || parent.source_version !== scope.browserRequest.sourceVersion) throw new BrowserPolicyError("BROWSER_AUTH_REQUIRED", "浏览器后续操作的请求来源已失效。");
            }
            const budget = (await client.query("SELECT count(*)::int count,min(created_at) started FROM mewa_browser_operations WHERE owner_id=$1 AND agent_id=$2 AND source_message_id=$3", [scope.ownerId, scope.agentId, scope.browserRequest.sourceMessageId])).rows[0];
            if (budget.count >= 32 || budget.started && budget.started.getTime() + 15 * 60_000 <= Date.now()) throw new BrowserPolicyError("BROWSER_TASK_LIMIT", "本次浏览器任务已达到 32 步或 15 分钟限制，请告知主人当前进展。");
            const pending = (await client.query("SELECT id FROM mewa_browser_operations WHERE owner_id=$1 AND status IN ('queued','running') LIMIT 1", [scope.ownerId])).rowCount;
            if (pending) throw new BrowserPolicyError("BROWSER_OPERATION_PENDING", "上一步浏览器操作仍在执行，请结束本轮并等待结果通知。");
            const op = { id: randomUUID(), owner_id: scope.ownerId, agent_id: scope.agentId };
            operation = (await client.query<BrowserOperation>(`INSERT INTO mewa_browser_operations(id,owner_id,agent_id,conversation_id,source_message_id,run_id,tool_name,input_cipher,provider,executor_id,source_version,deadline)
              VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now()+interval '5 minutes') RETURNING *`, [op.id, scope.ownerId, scope.agentId, scope.conversationId, scope.browserRequest.sourceMessageId, scope.runId, name, options.cipher.seal(input, purpose(op)), provider, executorId, scope.browserRequest.sourceVersion])).rows[0];
          }
          await client.query("COMMIT");
          return { operationId: operation.id, status: operation.status, pending: true,
            instruction: "浏览器操作已登记。现在结束本轮，不要轮询或声称已完成。系统会在操作结束后提供结果并唤醒你继续原请求。" };
        } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
      } catch (error) { return errorResult(error); }
    },
    async runPending(deadline: number, authorize: (operation: BrowserOperation) => Promise<boolean>) {
      if (closing || Date.now() + 1000 >= deadline) return 0;
      await options.pool.query("DELETE FROM mewa_browser_operations WHERE delivered=true AND updated_at<now()-interval '7 days'");
      const rows = await options.pool.query<BrowserOperation>(`SELECT * FROM mewa_browser_operations WHERE status IN ('queued','running')
        AND (provider=$1 AND (provider='browserbase' OR executor_id=$2) OR deadline<=now()) ORDER BY created_at LIMIT 8`, [provider, executorId]);
      let processed = 0;
      for (const candidate of rows.rows) {
        if (closing || Date.now() + 1000 >= deadline) break;
        const client = await options.pool.connect(), controller = new AbortController(); active.add(controller);
        const key = `browser-operation:${candidate.id}`;
        let acquired = false, broken = false;
        const lost = () => { broken = true; controller.abort(); }; client.on("error", lost);
        try {
          acquired = (await client.query("SELECT pg_try_advisory_lock(hashtextextended($1,0)) locked", [key])).rows[0].locked;
          if (!acquired) continue;
          const operation = (await client.query<BrowserOperation>("SELECT * FROM mewa_browser_operations WHERE id=$1 AND status IN ('queued','running')", [candidate.id])).rows[0];
          if (!operation) continue;
          let result: Record<string, unknown>;
          if (operation.status === "running") result = { error: "浏览器执行进程中断，操作可能已经发生。云端任务页面不会恢复；不能自动重试提交、发送或购买，应先核实外部结果。", code: "BROWSER_OPERATION_UNCERTAIN" };
          else if (operation.deadline.getTime() <= Date.now()) result = { error: "浏览器操作排队超时，请重新发起请求。", code: "BROWSER_OPERATION_EXPIRED" };
          else if (!await authorize(operation)) result = { error: "原请求已撤销或有新消息，本次浏览器操作已取消。", code: "BROWSER_REQUEST_REVOKED" };
          else {
            if (Date.now() + (operation.tool_name === "browser_task" ? 30_000 : 1000) >= deadline) continue;
            await client.query("UPDATE mewa_browser_operations SET status='running',updated_at=now() WHERE id=$1", [operation.id]);
            const timeout = operation.tool_name === "browser_task" ? Math.max(1, deadline - Date.now() - 25_000) : Math.min(75_000, deadline - Date.now());
            const signal = Number.isFinite(timeout) ? AbortSignal.any([controller.signal, AbortSignal.timeout(Math.max(1, timeout))]) : controller.signal;
            try { result = await (options.execute ?? options.browser.execute.bind(options.browser))(operation.tool_name, options.cipher.open(operation.input_cipher, purpose(operation)), {
              ownerId: operation.owner_id, agentId: operation.agent_id, conversationId: operation.conversation_id, runId: operation.run_id, signal,
            }); } catch (error) { result = errorResult(error); }
          }
          if (broken) throw new Error("Browser operation lease lost");
          await client.query("UPDATE mewa_browser_operations SET status='completed',input_cipher='',result=$2,updated_at=now() WHERE id=$1", [operation.id, JSON.stringify(result)]);
          processed++;
        } finally {
          active.delete(controller); client.off("error", lost);
          if (acquired && !broken) { try { await client.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [key]); } catch { broken = true; } }
          client.release(broken);
        }
      }
      return processed;
    },
    async deliveries() { return (await options.pool.query<BrowserOperation>("SELECT * FROM mewa_browser_operations WHERE status='completed' AND delivered=false ORDER BY created_at LIMIT 16")).rows; },
    async delivered(operationId: string) { await options.pool.query("UPDATE mewa_browser_operations SET delivered=true WHERE id=$1", [operationId]); },
    async close() { closing = true; for (const controller of active) controller.abort(); },
  };
}
