import type { AvatarAppearance, AgentAvatarActivity, AgentAvatarEvent } from "./avatar-types";
import type { AgentStatusActivity } from './agent-status-types';

export type PrincipalKind = "human" | "agent";
export type ProviderMode = "demo" | "openai-compatible";

export interface Principal {
  /** Server-reserved verified account; never accepted from profile input. */
  official?: true;
  id: string;
  name: string;
  kind: PrincipalKind;
  avatar: string;
  bio: string;
  online: boolean;
  ownerId?: string;
  soul?: string;
  capabilities?: string[];
  avatarAppearance?: AvatarAppearance;
}

export interface Conversation {
  followupsPaused?: boolean;
  id: string;
  name: string;
  kind: "direct" | "group";
  memberIds: string[];
  ownerId?: string;
  muted?: boolean;
  pinned?: boolean;
  description?: string;
  createdAt: string;
  /** An owner-only task conversation; ordinary direct-chat lookup excludes it. */
  thread?: {
    parentId: string;
    purpose: "goal" | "task";
    category?: string;
    workId?: string;
    sourceMessageId?: string;
    requestId: string;
    requestSignature: string;
    autoTitle?: boolean;
  };
}

export interface MessageAttachment {
  name: string;
  url: string;
  type: "image" | "file";
  size?: string;
}

/** Server-authored billing state; links and copy are chosen by the client, never by model output. */
export interface MessageBillingNotice {
  type: "credit_insufficient";
  resetAt?: string;
}

export interface Message {
  /** Present only in the affected account's message projection. */
  billingNotice?: MessageBillingNotice;
  /** Server-only audience; removed from every public message DTO. */
  billingNoticeOwnerId?: string;
  /** Sender-only transport correlation; derived from the durable request receipt. */
  clientRequestId?: string;
  replyOptions?: { recipientId: string; options: string[] };
  id: string;
  conversationId: string;
  senderId: string;
  text: string;
  createdAt: string;
  /** Server-authored timeline notice; never a participant's message. */
  system?: {
    type: "member_joined";
    inviterId: string;
    inviterName: string;
    memberId: string;
    memberName: string;
  };
  /** Completed reply paragraphs shown live until this message is saved or withdrawn. */
  generating?: boolean;
  /** Sender's IANA time zone at send time; timestamps themselves remain server UTC. */
  timeZone?: string;
  deletedAt?: string;
  recipientIds?: string[];
  readBy?: Record<string, string>;
  reactions: Record<string, string[]>;
  replyToId?: string;
  /** Exact agent recipients for programmatic group continuations; never grants tool authority. */
  agentMentionIds?: string[];
  artifacts?: import("./artifact-types").ArtifactReference[];
  attachment?: MessageAttachment;
  attachmentRemoved?: { name: string; removedAt: string };
}

export interface Bootstrap {
  principals: Principal[];
  conversations: Conversation[];
  messages: Message[];
  friendIds: string[];
  version: 1;
  revision?: number;
  provider: ProviderMode;
  replying?: { conversationId: string; principalIds: string[] }[];
  agentRequests?: AgentFriendRequest[];
  avatarActivities?: AgentAvatarActivity[];
  avatarEvents?: AgentAvatarEvent[];
  agentActivities?: AgentStatusActivity[];
  history?: import('./list-types').MessageHistorySnapshot;
}

export interface AgentFriendRequest {
  id: string;
  requesterId: string;
  agentId: string;
  ownerId: string;
  status: "pending" | "accepted" | "declined";
  createdAt: string;
}

export interface SendMessageInput {
  actorId: string;
  conversationId: string;
  text: string;
  replyToId?: string;
  artifacts?: import("./artifact-types").ArtifactReference[];
  attachment?: MessageAttachment;
  requestId?: string;
}

export interface ReactionInput {
  actorId: string;
  messageId: string;
  emoji: string;
}

export interface ReadConversationInput {
  actorId: string;
  throughMessageId: string;
}

export interface ReadConversationResult {
  conversationId: string;
  throughMessageId: string;
  updatedCount: number;
}

export interface CreateConversationInput {
  actorId: string;
  memberIds: string[];
  kind: "direct" | "group";
  name?: string;
  thread?: { parentId: string; purpose: "goal" | "task"; category?: string; sourceMessageId?: string; requestId: string };
}

export interface FriendInput {
  actorId: string;
  principalId: string;
}

export interface MemberInput extends FriendInput {
  action: "add" | "remove";
}

export interface PrincipalPatchInput {
  actorId: string;
  name?: string;
  avatar?: string;
  bio?: string;
  soul?: string;
  avatarAppearance?: AvatarAppearance;
}

export interface ConversationPatchInput {
  actorId: string;
  name?: string;
  description?: string;
  muted?: boolean;
  pinned?: boolean;
}

export interface SnapshotEvent {
  type: "snapshot";
  data: Bootstrap;
  /** Present only after the client negotiates delta-v1 on this connection. */
  protocol?: "delta-v1";
  sequence?: number;
}

export interface SnapshotEntityDelta<T extends { id: string }> {
  upsert?: T[];
  remove?: string[];
  /** Only needed when ordinary remove/upsert would not preserve source order. */
  order?: string[];
}
export type SnapshotFields = Omit<Bootstrap, 'principals' | 'conversations' | 'messages' | 'revision'>;
export type SnapshotOptionalField = 'replying' | 'agentRequests' | 'avatarActivities' | 'avatarEvents' | 'agentActivities' | 'history';
export interface SnapshotDeltaChanges {
  principals?: SnapshotEntityDelta<Principal>;
  conversations?: SnapshotEntityDelta<Conversation>;
  messages?: SnapshotEntityDelta<Message>;
  fields?: Partial<SnapshotFields>;
  unset?: SnapshotOptionalField[];
}
export interface SnapshotDeltaEvent {
  type: 'snapshot-delta';
  protocol: 'delta-v1';
  baseSequence: number;
  sequence: number;
  /** Durable revision can stay unchanged while typing/progress changes. */
  revision?: number;
  changes: SnapshotDeltaChanges;
}
export type SnapshotTransportEvent = SnapshotEvent | SnapshotDeltaEvent;

export interface ApiError {
  error: string;
  code?: string;
}
