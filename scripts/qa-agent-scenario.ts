// Send an authorized synthetic test request to the running qa-agent-tools server.
import { readFileSync, writeFileSync } from 'node:fs';
import { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
const directory = '.data/agent-tools-20261030';
const session = JSON.parse(readFileSync(`${directory}/session.json`, 'utf8'));
const scenario = JSON.parse(readFileSync(process.argv[2], 'utf8')) as { id: string; prompt: string; timeoutMs?: number; attachmentPath?: string };
const pool = new Pool({ connectionString: session.connectionString });
try {
  const attachment = scenario.attachmentPath ? { type: 'file', name: scenario.attachmentPath.split('/').at(-1), url: `data:application/octet-stream;base64,${readFileSync(scenario.attachmentPath).toString('base64')}` } : undefined;
  const response = await fetch('http://127.0.0.1:8787/api/messages', { method: 'POST', headers: { 'content-type': 'application/json', cookie: session.cookie }, body: JSON.stringify({ conversationId: session.conversationId, text: scenario.prompt, requestId: randomUUID(), attachment }) });
  const source = await response.json(); if (!response.ok) throw Error(JSON.stringify(source));
  const started = Date.now(); console.log(JSON.stringify({ scenario: scenario.id, sourceId: source.id }));
  let completed = false;
  while (Date.now() - started < (scenario.timeoutMs ?? 300000)) {
    const replies = await pool.query('SELECT payload FROM mewa_messages WHERE id=$1', [`reply-${source.id}-${session.agentId}`]);
    if (replies.rowCount) {
      const workspace = (await pool.query('SELECT payload FROM mewa_agent_workspaces WHERE agent_id=$1', [session.agentId])).rows[0].payload;
      const reply = replies.rows[0].payload;
      const tools = workspace.activities.filter((a: { runId: string }) => a.runId === reply.id);
      const evidence = { scenario, sourceId: source.id, durationMs: Date.now() - started, reply, tools, files: workspace.files, artifacts: workspace.artifacts };
      writeFileSync(`${directory}/${scenario.id}-result.json`, JSON.stringify(evidence, null, 2));
      console.log(JSON.stringify({ scenario: scenario.id, durationMs: evidence.durationMs, reply: reply.text, artifacts: reply.artifacts?.length ?? 0, tools: tools.map((a: { toolName: string; status: string }) => `${a.toolName}:${a.status}`) }));
      completed = true;
      break;
    }
    await new Promise(done => setTimeout(done, 1000));
  }
  if (!completed) throw Error(`Scenario ${scenario.id} did not finish before its deadline`);
} finally { await pool.end(); }
