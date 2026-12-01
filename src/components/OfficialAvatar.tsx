import { OFFICIAL_AVATAR, OFFICIAL_NAME } from '../official-types';
import './official-avatar.css';

export function OfficialAvatar({ size = 40 }: { size?: number }) {
  return <span className="official-avatar" style={{ width: size, height: size }} role="img" aria-label={`${OFFICIAL_NAME}，已认证`}>
    <img src={OFFICIAL_AVATAR} alt="" width={size} height={size} />
    <span className="official-avatar-badge" aria-hidden="true" style={{ width: Math.max(12, Math.round(size * .28)), height: Math.max(12, Math.round(size * .28)), fontSize: Math.max(9, Math.round(size * .18)) }}>V</span>
  </span>;
}
