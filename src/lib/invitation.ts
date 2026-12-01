import { appRouter, chatRoute } from './app-route';
import { isInvitationToken } from '../../invitation-types';

const STORAGE = 'mewa-pending-invitation-v1';
export interface PendingInvitation { token: string; accepted: boolean }
export function readInvitation(): PendingInvitation | null {
  const fromUrl = new URL(location.href).searchParams.get('invite');
  let saved: PendingInvitation | null = null;
  try {
    const entry = JSON.parse(sessionStorage.getItem(STORAGE) || 'null');
    if (isInvitationToken(entry?.token) && typeof entry.accepted === 'boolean' && entry.savedAt > Date.now() - 7 * 86_400_000) saved = entry;
  } catch { /* The URL still carries the invitation when storage is unavailable. */ }
  if (fromUrl !== null) {
    // Keep malformed links visible so they get an explicit expired-link screen.
    const value = saved?.token === fromUrl ? saved : { token: fromUrl.slice(0, 256), accepted: false };
    saveInvitation(value);
    return value;
  }
  return saved;
}
export function saveInvitation(value: PendingInvitation | null) {
  try {
    if (value && isInvitationToken(value.token)) sessionStorage.setItem(STORAGE, JSON.stringify({ ...value, savedAt: Date.now() }));
    else sessionStorage.removeItem(STORAGE);
  } catch { /* Email onboarding works without browser storage too. */ }
}
export function finishInvitation(conversationId?: string) {
  saveInvitation(null);
  appRouter().updateQuery({ invite: null });
  if (conversationId) appRouter().navigate(chatRoute(conversationId), true);
}
