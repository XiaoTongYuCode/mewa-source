import { RequestError } from "../components/ConnectionBanner";
import { Skeleton } from "../components/Skeleton";
import { skeletonDate } from "../components/loading-placeholders";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { Check, RefreshCw } from "lucide-react";
import type {
  PendingUsageReceipt,
  UsageReconciliationInput,
} from "../billing-types";
import { api, ApiError, message, number } from "./api";
import { Modal } from "./modal";

const names = {
  model: "模型调用",
  browser: "浏览器",
  code: "代码运行",
  search: "联网搜索",
};

export function UnresolvedUsage({
  revision,
  onExpired,
  onDirty,
  onChanged,
}: {
  revision: number;
  onExpired(): void;
  onDirty(dirty: boolean): void;
  onChanged(): void;
}) {
  const [rowsData, setRows] = useState<PendingUsageReceipt[] | null>(null),
    [error, setError] = useState("");
  const [loading, setLoading] = useState(true),
    [localRevision, setLocalRevision] = useState(0);
  const [selected, setSelected] = useState<PendingUsageReceipt | null>(null),
    [notice, setNotice] = useState("");
  const refresh = useCallback(() => setLocalRevision((value) => value + 1), []);
  useEffect(() => {
    let current = true;
    setLoading(true);
    setError("");
    api<PendingUsageReceipt[]>("/commerce/usage-unresolved")
      .then((result) => {
        if (current) setRows(result);
      })
      .catch((cause) => {
        if (current) {
          if (cause instanceof ApiError && cause.status === 401) onExpired();
          else setError(message(cause));
        }
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [revision, localRevision, onExpired]);
  const initialLoading = loading && !rowsData;
  const rows: PendingUsageReceipt[] = rowsData ?? (initialLoading ? Array.from({ length: 3 }, (_, i) => ({ id: `skeleton-${i}`, ownerId: '', kind: 'model', model: 'AI 对话', startedAt: skeletonDate, status: 'pending', reservedCredits: 0, reconcilable: false })) : []);

  return (
    <section
      className="panel transaction-reconciliation"
      aria-label="积分预占核实"
    >
      <div className="panel-heading">
        <div>
          <h2>积分预占核实</h2>
          <p>到期预占自动释放；待核实记录保留，按真实用量结算。</p>
        </div>
        <button
          className="icon-button outlined"
          aria-label="刷新待核实用量"
          disabled={loading}
          onClick={refresh}
        >
          <RefreshCw size={17} />
        </button>
      </div>
      <div className="transaction-usage-body">
      {error && (
        <RequestError className="transaction-inline-error" message={error}>
          <button onClick={refresh}>重试</button>
        </RequestError>
      )}
      {notice && (
        <p className="transaction-inline-success" role="status">
          <Check size={16} />
          {notice}
        </p>
      )}
      {!error && !loading && rows.length === 0 && (
        <p className="panel-note">当前没有待核实的积分预占。</p>
      )}
      {rows.length > 0 && (
        <Skeleton active={initialLoading}>
          <div className="table-scroll" aria-busy={loading}>
            <table className="transaction-table">
              <thead>
                <tr>
                  <th>任务 / 用户</th>
                  <th>类型</th>
                  <th>预占积分</th>
                  <th>开始时间</th>
                  <th>状态</th>
                  <th>
                    <span className="sr-only">操作</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <strong>{row.model ?? names[row.kind]}</strong>
                      <small className="transaction-owner">{row.ownerId}</small>
                    </td>
                    <td>{names[row.kind]}</td>
                    <td>{number(row.reservedCredits, 4)}</td>
                    <td>
                      {new Date(row.startedAt).toLocaleString("zh-CN", {
                        timeZone: "Asia/Shanghai",
                      })}
                    </td>
                    <td>
                      <span className="transaction-status">
                        {row.reservationReleasedAt ? "预占已释放，待核实" : row.reconcilable ? "待核实" : "可能仍在执行"}
                      </span>
                    </td>
                    <td>
                      <button
                        className="transaction-detail-button"
                        disabled={!row.reconcilable}
                        onClick={() => setSelected(row)}
                      >
                        核实用量
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="panel-note">
            最多显示最早的 100 条记录。普通请求无响应活动满 30 分钟后自动释放预占；浏览器按最长会话时间加缓冲期释放。预占到期后可人工核实。
          </p>
        </Skeleton>
      )}
      </div>
      {selected && (
        <UsageModal
          key={selected.id}
          record={selected}
          onExpired={onExpired}
          onDirty={onDirty}
          onClose={() => setSelected(null)}
          onSaved={() => {
            setSelected(null);
            setNotice("用量已核实，积分余额已更新。");
            refresh();
            onChanged();
          }}
        />
      )}
    </section>
  );
}

function UsageModal({
  record,
  onExpired,
  onDirty,
  onClose,
  onSaved,
}: {
  record: PendingUsageReceipt;
  onExpired(): void;
  onDirty(value: boolean): void;
  onClose(): void;
  onSaved(): void;
}) {
  const [mode, setMode] = useState<"measured" | "no-charge">("measured");
  const [input, setInput] = useState(""),
    [output, setOutput] = useState(""),
    [cached, setCached] = useState("0"),
    [quantity, setQuantity] = useState("");
  const [reason, setReason] = useState(""),
    [evidence, setEvidence] = useState(""),
    [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [resolved, setResolved] = useState(false);
  const lock = useRef(false),
    mounted = useRef(true);
  const dirty = Boolean(input || output || quantity || reason || evidence);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    onDirty(dirty);
    return () => onDirty(false);
  }, [dirty, onDirty]);
  async function save(event: FormEvent) {
    event.preventDefault();
    if (lock.current || resolved || !confirmed) return;
    lock.current = true;
    setBusy(true);
    setError("");
    const details: UsageReconciliationInput = {
      reason: reason.trim(),
      evidence: evidence.trim(),
      ...(mode === "no-charge"
        ? { noCharge: true }
        : record.kind === "model"
          ? {
              usage: {
                prompt_tokens: Number(input),
                completion_tokens: Number(output),
                prompt_tokens_details: { cached_tokens: Number(cached) },
              },
            }
          : { quantity: Number(quantity) }),
    };
    try {
      await api("/commerce/usage-reconcile", {
        ownerId: record.ownerId,
        eventId: record.id,
        ...details,
      });
      if (mounted.current) onSaved();
    } catch (cause) {
      if (!mounted.current) return;
      if (cause instanceof ApiError && cause.status === 401) onExpired();
      else {
        setError(message(cause));
        try {
          const latest = await api<PendingUsageReceipt[]>(
            `/commerce/usage-unresolved?ownerId=${encodeURIComponent(record.ownerId)}`,
          );
          if (
            mounted.current &&
            !latest.some((item) => item.id === record.id)
          ) {
            setResolved(true);
            setError("此记录已不在待核实列表中，请关闭弹窗并刷新账户余额。");
          }
        } catch {
          /* Preserve the original result when status verification is unavailable. */
        }
      }
    } finally {
      lock.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  return (
    <Modal
      title="核实用量与积分"
      description={record.id}
      busy={busy}
      dirty={dirty && !resolved}
      onClose={onClose}
    >
      {(requestClose) => (
        <form className="transaction-usage-form" onSubmit={save}>
          <dl className="transaction-detail-fields">
            <div>
              <dt>用户账号</dt>
              <dd>{record.ownerId}</dd>
            </div>
            <div>
              <dt>用量类型</dt>
              <dd>
                {names[record.kind]}
                {record.model ? ` · ${record.model}` : ""}
              </dd>
            </div>
            <div>
              <dt>预占积分</dt>
              <dd>{number(record.reservedCredits, 4)}</dd>
            </div>
          </dl>
          <fieldset disabled={busy || resolved}>
            <legend>核实结果</legend>
            <label className="transaction-radio">
              <input
                type="radio"
                name="usage-result"
                value="measured"
                checked={mode === "measured"}
                onChange={() => setMode("measured")}
              />
              <span>按已确认用量结算</span>
            </label>
            <label className="transaction-radio">
              <input
                type="radio"
                name="usage-result"
                value="no-charge"
                checked={mode === "no-charge"}
                onChange={() => setMode("no-charge")}
              />
              <span>已确认未计费，释放全部预占</span>
            </label>
            {mode === "measured" &&
              (record.kind === "model" ? (
                <div className="transaction-usage-inputs">
                  <label>
                    输入 token
                    <input
                      type="number"
                      inputMode="numeric"
                      min="0"
                      step="1"
                      required
                      value={input}
                      onChange={(event) => setInput(event.target.value)}
                    />
                  </label>
                  <label>
                    输出 token
                    <input
                      type="number"
                      inputMode="numeric"
                      min="0"
                      step="1"
                      required
                      value={output}
                      onChange={(event) => setOutput(event.target.value)}
                    />
                  </label>
                  <label>
                    缓存输入 token
                    <input
                      type="number"
                      inputMode="numeric"
                      min="0"
                      max={input || undefined}
                      step="1"
                      required
                      value={cached}
                      onChange={(event) => setCached(event.target.value)}
                    />
                  </label>
                </div>
              ) : (
                <label className="transaction-usage-quantity">
                  {record.kind === "search"
                    ? "已确认搜索次数"
                    : "已确认使用时长（秒）"}
                  <input
                    type="number"
                    inputMode="decimal"
                    min="0"
                    step={record.kind === "search" ? "1" : "0.001"}
                    required
                    value={quantity}
                    onChange={(event) => setQuantity(event.target.value)}
                  />
                </label>
              ))}
            <label className="transaction-usage-field">
              核实理由
              <textarea
                required
                minLength={4}
                maxLength={300}
                rows={2}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                placeholder="说明为何采用本次结算结果"
              />
            </label>
            <label className="transaction-usage-field">
              核实依据
              <textarea
                required
                minLength={8}
                maxLength={2000}
                rows={3}
                value={evidence}
                onChange={(event) => setEvidence(event.target.value)}
                placeholder="例如供应商请求编号、用量记录与核实结论"
              />
            </label>
            <p className="transaction-policy">
              {mode === "no-charge"
                ? "仅在确认供应商未计费后释放预占；无法取得用量不代表没有消费。"
                : "按请求发生时的价格结算，释放未使用的预占。核实消耗不得超过预占额度。"}
            </p>
            <label className="transaction-refund-confirm">
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(event) => setConfirmed(event.target.checked)}
              />
              <span>已核对依据，确认更新用户积分余额</span>
            </label>
          </fieldset>
          {error && (
            <RequestError as="p" className="form-error" message={error} />
          )}
          <div className="modal-actions">
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={requestClose}
            >
              取消
            </button>
            <button
              type="submit"
              className="primary"
              disabled={
                busy ||
                resolved ||
                !confirmed ||
                reason.trim().length < 4 ||
                evidence.trim().length < 8
              }
            >
              {busy ? "正在结算…" : "确认核实并结算"}
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}
