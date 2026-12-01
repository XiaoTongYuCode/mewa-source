import type { Conversation, Message, Principal } from './types';

/** Reserved server identity: it has no login account or AI runtime. */
export const OFFICIAL_ID = 'mewa-official';
export const OFFICIAL_NAME = 'Mewa 官方';
export const OFFICIAL_AVATAR = '/favicon.svg?v=blue-wave-1';
export const isOfficial = (person?: Pick<Principal, 'id' | 'official'>) => person?.id === OFFICIAL_ID && person.official === true;
export interface OfficialRecipient { id: string; name: string; avatar?: string; account: string; onboarded: boolean }
export interface OfficialRecipients { recipients: OfficialRecipient[]; total: number; allTotal: number; page: number; pageSize: number; audienceVersion: string }
export interface OfficialThread { recipient: OfficialRecipient; conversationId: string; lastMessage?: Message; unread: number }
export interface OfficialInbox { threads: OfficialThread[]; total: number; unread: number; page: number; pageSize: number; revision: number }
export interface OfficialConversation { recipient: OfficialRecipient; conversation: Conversation; messages: Message[]; hasMore: boolean }
export interface OfficialSendInput { requestId: string; text: string; audience: 'selected' | 'all'; recipientIds?: string[]; audienceVersion?: string }
export interface OfficialSendResult { requestId: string; count: number; sentAt: string; conversationIds: string[] }
