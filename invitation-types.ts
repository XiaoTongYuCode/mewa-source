/** Shared URL token contract, safe to carry through a same-origin OAuth callback. */
export const isInvitationToken = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
export interface InvitationPreview {
  inviter: { id: string; name: string };
  group?: { name: string };
  expiresAt: string;
}
