import type { Bootstrap, Conversation, Message, Principal } from "../types";

/** Only a body being delivered gets a bubble; queued work and tools do not. */
export function pendingReplyPrincipals(
  data: Pick<Bootstrap, "principals" | "replying" | "avatarActivities">,
  conversation: Pick<Conversation, "id" | "memberIds">,
  connected: boolean,
): Principal[] {
  if (!connected) return [];
  const pending = new Set(data.replying?.find((item) => item.conversationId === conversation.id)?.principalIds);
  const responding = new Set(data.avatarActivities?.filter(activity =>
    activity.conversationId === conversation.id && activity.phase === "responding",
  ).map(activity => activity.principalId));
  return data.principals.filter((principal) =>
    principal.kind === "agent" && pending.has(principal.id) && responding.has(principal.id) && conversation.memberIds.includes(principal.id),
  );
}

/** A reply's prefilled row uses the same run ID as its live and saved message. */
export function pendingReplyMessages(data: Pick<Bootstrap, 'principals' | 'replying' | 'avatarActivities' | 'messages'>,
  conversation: Pick<Conversation, 'id' | 'memberIds'>, connected: boolean): Message[] {
  const pending = new Set(pendingReplyPrincipals(data, conversation, connected).map(person => person.id));
  const known = new Set(data.messages.map(message => message.id));
  const placeholders = new Map<string, Message>();
  for (const activity of data.avatarActivities ?? []) {
    if (activity.conversationId !== conversation.id || activity.phase !== 'responding'
      || !pending.has(activity.principalId) || known.has(activity.runId)) continue;
    placeholders.set(activity.runId, { id: activity.runId, conversationId: conversation.id,
      senderId: activity.principalId, text: '', createdAt: activity.updatedAt, generating: true, reactions: {} });
  }
  return [...placeholders.values()];
}
