import { ProfileImage } from '../components/ProfileImage';
import { nameInitial } from '../lib/principal-presentation';

export function UserAvatar({ user, className = 'user-avatar' }: { user: { id: string; name: string; avatar?: string }; className?: string }) {
  const avatar = user.avatar;
  // Administrator cookies are scoped to billing-admin; user image endpoints
  // require a separate ordinary-user session and cannot serve this console.
  const uploaded = avatar?.match(/^\/api\/(?:auth\/avatars|attachments)\/([a-f0-9]{32})$/);
  const src = uploaded ? `/api/billing-admin/official/avatars/${encodeURIComponent(user.id)}?v=${uploaded[1]}`
    : !avatar || /^\/avatars\/onboard-[1-6]\.svg$/.test(avatar) ? undefined : avatar;
  return <span className={className} aria-hidden="true">
    <ProfileImage src={src} alt="" fallback={nameInitial(user.name)} />
  </span>;
}
