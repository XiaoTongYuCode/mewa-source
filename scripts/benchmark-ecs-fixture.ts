import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import type { Database } from '../server/seed.js';
import { toolResultBody, externalResultMetadata } from '../server/tool-result-bodies.js';
import { writeToolResultBodies } from '../server/tool-result-body-repository.js';

export type BenchmarkUser = { cookie: string; agentId: string; humanConversationId: string };

/** Synthetic identities and paused tasks only; body generation is bounded to 2 MiB. */
export async function createContainerBenchmarkFixture(pool: Pool, secret: string, userCount: number, evidenceMiB: number, progress: (count: number, bytes: number) => void) {
  const users: BenchmarkUser[] = [], now = Date.now(), at = new Date(now).toISOString();
  const database: Database = { version: 1, revision: 1, principals: [], conversations: [], messages: [], friendsByActor: {}, requests: {}, pendingAgentReplies: {},
    auth: { accounts: {}, sessions: {}, challenges: {}, limits: {} }, agentWork: { items: [] }, agentIdeas: { items: [] }, agentWakes: { events: [], policies: {} }, agentResultArtifacts: {} };
  for (let i = 0; i < userCount; i++) {
    const ownerId = `perf-person-${i}`, agentId = `perf-agent-${i}`, chatId = `perf-agent-chat-${i}`, humanConversationId = `perf-human-chat-${i}`;
    database.principals.push({ id: ownerId, kind: 'human', name: `Synthetic person ${i}`, avatar: '/avatars/onboard-1.svg', bio: 'Synthetic benchmark', online: true },
      { id: agentId, kind: 'agent', name: `Synthetic agent ${i}`, ownerId, avatar: '/avatars/corn.png', bio: 'Synthetic benchmark', online: false });
    database.conversations.push({ id: chatId, kind: 'direct', name: 'Synthetic companion', ownerId, memberIds: [ownerId, agentId], createdAt: at },
      { id: humanConversationId, kind: 'direct', name: 'Synthetic humans', memberIds: [ownerId, `perf-person-${(i + 1) % userCount}`], createdAt: at });
    database.friendsByActor[ownerId] = [`perf-person-${(i + 1) % userCount}`];
    const email = `perf-${i}@example.test`, token = randomBytes(32).toString('hex');
    database.auth!.accounts[email] = { id: ownerId, email, onboarded: true, createdAt: now };
    database.auth!.sessions[createHmac('sha256', secret).update(`session:${token}`).digest('hex')] = { actorId: ownerId, expiresAt: now + 86_400_000 };
    users.push({ cookie: `mewa_session=${token}`, agentId, humanConversationId });
    database.agentWakes!.policies[agentId] = { enabled: false, timezone: 'Asia/Shanghai', quietStart: 23, quietEnd: 8, nextReviewAt: now + 86_400_000, notifiedCount: 0 };
    for (let j = 0; j < 20; j++) {
      const id = `${i}-${j}`, sourceMessageId = `perf-source-${id}`;
      database.messages.push({ id: sourceMessageId, conversationId: chatId, senderId: ownerId, text: `Synthetic source ${id}`, createdAt: at, reactions: {} });
      database.agentWork!.items.push({ id: `perf-work-${id}`, ownerId, agentId, conversationId: chatId, sourceKey: sourceMessageId, sourceMessageId, title: `Synthetic goal ${id}`, instruction: 'Paused fixture', status: 'paused', revision: 1, createdAt: at, updatedAt: at, step: 1, attempts: 0, taskHistory: [] });
      database.agentIdeas!.items.push({ id: `perf-idea-${id}`, ownerId, agentId, conversationId: chatId, topicKey: id, title: `Synthetic idea ${id}`, summary: 'Synthetic list item', reason: 'Fixture', nextStep: 'No external action', evidence: 'Synthetic source', category: 'work', sourceMessageIds: [sourceMessageId], assessment: { relevance: 3, value: 2, novelty: 2, confidence: 3, timing: 1 }, status: 'suggested', revision: 1, createdAt: at, updatedAt: at, expiresAt: new Date(now + 86_400_000).toISOString(), delivery: 'ideas', runId: `perf-run-${id}` });
    }
  }
  const totalBytes = evidenceMiB * 1024 * 1024, digest = createHash('sha256');
  let bytes = 0, count = 0;
  const client = await pool.connect();
  try {
    while (bytes < totalBytes) {
      const size = Math.min(2 * 1024 * 1024, totalBytes - bytes), prefix = '独立证据😀\n';
      const text = prefix + randomBytes(Math.ceil((size - Buffer.byteLength(prefix)) * 3 / 4)).toString('base64').slice(0, size - Buffer.byteLength(prefix));
      const owner = count % userCount, id = `perf-body-${String(count).padStart(6, '0')}`;
      const item = { id, ownerId: `perf-person-${owner}`, agentId: `perf-agent-${owner}`, conversationId: `perf-agent-chat-${owner}`, runId: `perf-run-${id}`, toolName: 'research', toolId: id, contentVersion: 'v1', createdAt: at, sources: [], text };
      const body = toolResultBody(item, text);
      await writeToolResultBodies(client, [body]);
      database.agentResultArtifacts![id] = externalResultMetadata(item, body);
      digest.update(`${id}:${body.body.sha256}:${body.body.byteLength}\n`); bytes += body.body.byteLength; count++;
      if (count % 100 === 0) progress(count, bytes);
    }
  } finally { client.release(); }
  return { database, users, bodyCount: count, bodyBytes: bytes, bodyHash: digest.digest('hex') };
}
