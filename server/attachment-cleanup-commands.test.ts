import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createAttachmentCleanup } from './attachment-cleanup.js';
import { createStateCommands } from './state-commands.js';
import type { Database } from './seed.js';
import type { FileStore } from './file-store.js';
import type { AttachmentMetadata } from './attachments.js';

function deferred() {
  let resolve!: () => void, reject!: (reason: unknown) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  void promise.catch(() => {});
  return { promise, resolve, reject };
}
function fixture(t: TestContext, options: { blockList?: ReturnType<typeof deferred>; blockDelete?: ReturnType<typeof deferred>; unreferenced?: boolean } = {}) {
  const files = new Map<string, AttachmentMetadata>([1, 2, 3, 4].map(index => {
    const id = index.toString().repeat(32);
    return [id, { id, ownerId: 'owner', name: `${index}.txt`, type: 'file', contentType: 'text/plain', bytes: 4, createdAt: `2026-10-0${index}T00:00:00Z` }];
  }));
  const initial: Database = { version: 1, revision: 0, principals: [], conversations: [], requests: {}, friendsByActor: {},
    messages: options.unreferenced ? [] : [...files.values()].map(file => ({ id: file.id, senderId: 'owner', conversationId: 'chat', text: 'preserved', createdAt: file.createdAt!, reactions: {}, attachment: { type: 'file', name: file.name, url: `/api/attachments/${file.id}` } })),
    pendingAgentReplies: { reply: { agentId: 'agent', messageId: '1'.repeat(32) } },
  };
  let held = false, stored = structuredClone(initial), cancellations = 0, deletions = 0;
  const gates: { entered: ReturnType<typeof deferred>; ack: ReturnType<typeof deferred> }[] = [], allGates: typeof gates = [];
  const commands = createStateCommands({ initial, adapter: {
    async acquire() { assert.equal(held, false); held = true; return async () => { held = false; }; },
    async loadIfChanged(revision) { return revision === stored.revision ? undefined : structuredClone(stored); },
    async persist(draft) { const gate = gates.shift(); if (gate) { gate.entered.resolve(); await gate.ack.promise; } stored = structuredClone(draft); },
  } });
  const listed = deferred(), deleting = deferred();
  const assertExternal = () => { assert.equal(commands.isMutating(), false); assert.equal(held, false, 'file I/O cannot occupy the command lease'); };
  const store: Pick<FileStore, "usage" | "list" | "discard" | "discardMany"> = {
    async list() { assertExternal(); listed.resolve(); await options.blockList?.promise; return [...files.values()]; },
    async usage() { assertExternal(); return { bytes: [...files.values()].reduce((sum, file) => sum + file.bytes, 0), files: files.size, quotaBytes: 100, maxFiles: 10 }; },
    async discard(id: string) { assertExternal(); deleting.resolve(); await options.blockDelete?.promise; files.delete(id); deletions++; },
  };
  const cleanup = createAttachmentCleanup({ db: commands.db, commands, store, commit: () => commands.markDirty(), authorize: () => {}, cancelledReplies(ids) {
    assertExternal(); cancellations += ids.size;
  } });
  t.after(async () => { options.blockList?.resolve(); options.blockDelete?.resolve(); for (const gate of allGates) gate.ack.resolve(); await commands.close(); });
  return { commands, cleanup, files, listed, deleting, cancellations: () => cancellations, deletions: () => deletions,
    nextCommit() { const gate = { entered: deferred(), ack: deferred() }; gates.push(gate); allGates.push(gate); return gate; },
  };
}

test('failed detach acknowledgement leaves message pointers, reply work and physical files intact', async t => {
  const f = fixture(t), gate = f.nextCommit(), pending = f.cleanup('owner', 'failed');
  await gate.entered.promise;
  assert.equal(f.deletions(), 0); assert.equal(f.cancellations(), 0);
  assert.equal(f.commands.snapshot().attachmentCleanups, undefined);
  assert(f.commands.snapshot().messages.every(message => message.attachment));
  gate.ack.reject(new Error('commit rejected')); await assert.rejects(pending, /commit rejected/);
  assert.equal(f.files.size, 4); assert.equal(f.cancellations(), 0);
  assert(f.commands.snapshot().pendingAgentReplies!.reply);
});

test('file I/O releases the command queue and fresh selection protects avatars added while listing', async t => {
  const blockList = deferred(), f = fixture(t, { blockList });
  const pending = f.cleanup('owner', 'fresh'); await f.listed.promise;
  await f.commands.mutate(() => {
    f.commands.db.principals.push({ id: 'owner', kind: 'human', name: 'Owner', avatar: `/api/attachments/${'1'.repeat(32)}`, bio: '', online: true });
    f.commands.markDirty();
  });
  blockList.resolve();
  const result = await pending;
  assert.equal(result.removedFiles, 2);
  assert(f.files.has('1'.repeat(32))); assert(!f.files.has('2'.repeat(32))); assert(!f.files.has('3'.repeat(32)));
  assert(f.commands.snapshot().messages[0].attachment);
});

test('deletion runs after detach acknowledgement; failed completion resumes the same batch under a fresh request ID', async t => {
  const blockDelete = deferred(), f = fixture(t, { blockDelete });
  const pending = f.cleanup('owner', 'first'); await f.deleting.promise;
  assert.equal(f.cancellations(), 1);
  assert.equal(f.commands.snapshot().messages.filter(message => !message.attachment).length, 2);
  assert.equal(f.commands.snapshot().pendingAgentReplies!.reply, undefined);
  await f.commands.mutate(() => { f.commands.db.friendsByActor.unrelated = ['done']; f.commands.markDirty(); });
  const completion = f.nextCommit(); blockDelete.resolve(); await completion.entered.promise;
  assert.equal(f.files.size, 2); assert.equal(f.commands.snapshot().attachmentCleanups!['owner:first'].result, undefined);
  completion.ack.reject(new Error('commit rejected'));
  await assert.rejects(pending, { code: 'ATTACHMENT_CLEANUP_INCOMPLETE' });
  const result = await f.cleanup('owner', 'refreshed');
  assert.equal(result.removedFiles, 2); assert.equal(result.removedBytes, 8); assert.equal(f.files.size, 2);
  assert.deepEqual(await f.cleanup('owner', 'first'), result);
  assert.deepEqual(f.commands.snapshot().attachmentCleanups!['owner:refreshed'].result, result);
  assert(f.commands.snapshot().messages.every(message => message.text === 'preserved'));
});

test('new uploads without committed chat pointers are never selected by old attachment cleanup', async t => {
  const f = fixture(t, { unreferenced: true });
  await assert.rejects(f.cleanup('owner', 'new'), { code: 'ATTACHMENT_CLEANUP_UNAVAILABLE' });
  assert.equal(f.files.size, 4); assert.equal(f.deletions(), 0); assert.equal(f.commands.snapshot().attachmentCleanups, undefined);
});
