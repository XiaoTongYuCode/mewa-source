import assert from "node:assert/strict";
import test from "node:test";
import type { Message } from "../types";
import { avatarUnreadConversations } from "./avatar-unread";

const message = (patch: Partial<Message> = {}): Message => ({
  id: "message", conversationId: "chat", senderId: "bot", text: "Hello", reactions: {},
  createdAt: "2026-10-22T10:00:00Z", recipientIds: ["me", "other"], readBy: {}, ...patch,
});

test("unread avatar defaults are scoped to the sender and conversation for the current viewer", () => {
  const messages = [message(), message({ conversationId: "group" }), message({ senderId: "another-bot", conversationId: "other-chat" })];
  const unread = avatarUnreadConversations(messages, "me", {});
  assert.deepEqual([...unread.get("bot")!], ["chat", "group"]);
  assert.deepEqual([...unread.get("another-bot")!], ["other-chat"]);
  assert.equal(unread.has("me"), false);
  const readByMe = messages.map(item => ({ ...item, readBy: { me: item.createdAt } }));
  assert.equal(avatarUnreadConversations(readByMe, "me", {}).size, 0);
  assert.equal(avatarUnreadConversations(readByMe, "other", {}).size, 2);
});

test("drafts, deleted messages, notices, own messages and messages for other recipients do not notify", () => {
  const messages = [
    message({ generating: true }), message({ deletedAt: "2026-10-22T10:01:00Z" }),
    message({ system: { type: "member_joined", inviterId: "other", inviterName: "Other", memberId: "bot", memberName: "Bot" } }),
    message({ senderId: "me" }), message({ recipientIds: ["other"] }), message({ readBy: { me: "2026-10-22T10:01:00Z" } }),
  ];
  assert.equal(avatarUnreadConversations(messages, "me", {}).size, 0);
});

test("clearing one conversation leaves the other unread scope for that same bot", () => {
  const unread = avatarUnreadConversations([message({ readBy: { me: "read" } }), message({ conversationId: "group" })], "me", {});
  assert.deepEqual([...unread.get("bot")!], ["group"]);
});

test("legacy read timestamps match inbox semantics while server receipts stay authoritative", () => {
  const legacy = message({ recipientIds: undefined, readBy: undefined });
  assert.equal(avatarUnreadConversations([legacy], "me", {}).has("bot"), true);
  const seen = { chat: "2026-10-22T10:00:00Z" };
  assert.equal(avatarUnreadConversations([legacy], "me", seen).size, 0);
  assert.equal(avatarUnreadConversations([message()], "me", seen).has("bot"), true);
});
