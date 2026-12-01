import assert from "node:assert/strict";
import test from "node:test";
import type { Conversation, Message, Principal } from "../types";
import { ownCompanionConversations, reusableSideChat, sideChatMatchesSearch } from "./companion-sidebar";

const principals: Principal[] = [
  { id: "me", kind: "human", name: "Me", avatar: "", bio: "", online: true },
  { id: "bot", kind: "agent", ownerId: "me", name: "Bot", avatar: "", bio: "", online: true },
  { id: "other-bot", kind: "agent", ownerId: "other", name: "Other Bot", avatar: "", bio: "", online: true },
];
const main: Conversation = { id: "main", kind: "direct", memberIds: ["me", "bot"], name: "Bot", createdAt: "2026-10-22T10:00:00Z" };
const thread = (patch: Partial<Conversation> = {}): Conversation => ({ ...main, id: "side", name: "职业计划", ownerId: "me",
  thread: { parentId: main.id, purpose: "task", requestId: "request", requestSignature: "signature" }, ...patch });
const message = (patch: Partial<Message> = {}): Message => ({ id: "message", conversationId: "side", senderId: "bot", text: "准备训练模型", reactions: {}, createdAt: main.createdAt, ...patch });

test("new side chat reuses the current empty thread, then the newest untouched one", () => {
  const empty = thread({ name: '新旁聊', thread: { ...thread().thread!, autoTitle: true } });
  const newer = { ...empty, id: 'newer', createdAt: '2026-10-22T11:00:00Z' };
  assert.equal(reusableSideChat([empty, newer], [], main, 'me')?.id, 'newer');
  assert.equal(reusableSideChat([empty, newer], [], main, 'me', empty.id)?.id, empty.id);
  for (const messagePatch of [{}, { text: '', deletedAt: main.createdAt }, { text: '', generating: true }])
    assert.equal(reusableSideChat([empty], [message(messagePatch)], main, 'me'), undefined);
  for (const threadPatch of [{ autoTitle: false }, { purpose: 'goal' as const }, { sourceMessageId: 'source' }, { category: '职业' }, { workId: 'work' }, { parentId: 'other' }])
    assert.equal(reusableSideChat([{ ...empty, thread: { ...empty.thread!, ...threadPatch } }], [], main, 'me'), undefined);
  assert.equal(reusableSideChat([{ ...empty, ownerId: 'other' }], [], main, 'me'), undefined);
});

test("the companion menu includes only the current owner's main chat and its own side chats", () => {
  const own = thread();
  const stranger = thread({ id: "stranger", ownerId: "other" });
  const wrongBot = thread({ id: "wrong-bot", memberIds: ["me", "other-bot"] });
  const wrongParent = thread({ id: "wrong-parent", thread: { ...own.thread!, parentId: "someone-else" } });
  const group = thread({ id: "group", kind: "group", memberIds: ["me", "bot", "other"] });
  const result = ownCompanionConversations([stranger, wrongBot, wrongParent, group, own, main], principals, "me");
  assert.equal(result.main, main);
  assert.deepEqual(result.threads, [own]);
});

test("an absent owner bot or main chat cannot expose another conversation's side chats", () => {
  assert.deepEqual(ownCompanionConversations([main, thread()], principals, "visitor"), { main: undefined, threads: [] });
  assert.deepEqual(ownCompanionConversations([thread()], principals, "me"), { main: undefined, threads: [] });
  assert.deepEqual(ownCompanionConversations([main], principals, "me"), { main, threads: [] });
});

test("side chat search finds names, saved message text and attachment names", () => {
  assert.equal(sideChatMatchesSearch(thread(), [], " 职业 "), true);
  assert.equal(sideChatMatchesSearch(thread(), [message()], "模型"), true);
  assert.equal(sideChatMatchesSearch(thread(), [message({ attachment: { name: "PLAN.pdf", url: "/file", type: "file" } })], "plan.PDF"), true);
  assert.equal(sideChatMatchesSearch(thread(), [], "missing"), false);
  assert.equal(sideChatMatchesSearch(thread(), [], ""), true);
});

test("side chat search ignores deleted messages, in-progress replies and system notices", () => {
  const messages = [message({ deletedAt: main.createdAt }), message({ generating: true }),
    message({ system: { type: "member_joined", inviterId: "me", inviterName: "Me", memberId: "bot", memberName: "Bot" } })];
  assert.equal(sideChatMatchesSearch(thread(), messages, "模型"), false);
});
