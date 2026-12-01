import type { Message, Principal } from './types';
import type { AgentIdea, GoalItem } from './initiative-types';

export interface MessagePage {
  conversationId: string;
  items: Message[];
  /** One-level reply targets, restricted to this conversation. */
  relatedMessages: Message[];
  principals: Principal[];
  revision: number;
  nextCursor: string | null;
  nextAfterCursor: string | null;
}
export interface ConversationSummary {
  conversationId: string;
  lastMessage?: Message;
  unreadCount: number;
  unreadSenderIds: string[];
  /** Pre-receipt messages retain the browser's existing seen watermark. */
  legacyUnreadCount?: number;
  legacyUnreadSenderIds?: string[];
  legacyNewestAt?: string;
}
export type MessageHistoryChange = { id: string; conversationId: string; message: Message; removed?: never }
  | { id: string; conversationId: string; removed: true; message?: never };
export interface MessageHistorySnapshot {
  protocol: 'window-v1';
  conversationId?: string;
  nextCursor: string | null;
  nextAfterCursor: string | null;
  /** A connection's first frame and every change-log gap discard cached pages. */
  reset: boolean;
  changes: MessageHistoryChange[];
  summaries: ConversationSummary[];
  relatedMessages?: Message[];
}
export interface ListPage<T> { items: T[]; nextCursor: string | null; revision: number; contentVersion?: string }
export type IdeaCard = Pick<AgentIdea, 'id' | 'agentId' | 'conversationId' | 'title' | 'summary' | 'category' | 'status' | 'revision' | 'updatedAt' | 'moreLikeAt'>;
export type GoalCard = Pick<GoalItem, 'id' | 'agentId' | 'conversationId' | 'title' | 'status' | 'revision' | 'updatedAt' | 'nextReviewAt' | 'activeTaskId' | 'scheduleId' | 'schedule'> & { summary: string };

export interface ConversationSearchResult { conversationIds: string[]; truncated: boolean; revision: number }
