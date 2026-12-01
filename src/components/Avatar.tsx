import { OfficialAvatar } from "./OfficialAvatar";
import { isOfficial } from "../official-types";
import { t } from '../lib/i18n';
import { useLocale } from '../lib/use-locale';
import type { Principal } from "../types";
import { BloubAvatar, type BloubAvatarProps } from "./BloubAvatar";
import { useAvatarBehavior } from "./AvatarRuntime";
import { nameInitial } from '../lib/principal-presentation';
import type { CSSProperties } from 'react';
import { ProfileImage } from './ProfileImage';

type AvatarFraming = BloubAvatarProps["framing"];

function AgentAvatar({ principal, size, conversationId, framing }: { principal: Principal; size: number; conversationId?: string; framing?: AvatarFraming }) {
  useLocale();
  const behavior = useAvatarBehavior(principal.id, conversationId);
  return <BloubAvatar className="avatar agent-avatar" label={principal.name} size={size} framing={framing} appearance={principal.avatarAppearance} state={behavior.state} playbackKey={behavior.playbackKey} />;
}

export function Avatar({ principal, size = 40, onClick, conversationId, framing }: { principal: Principal; size?: number; onClick?: () => void; conversationId?: string; framing?: AvatarFraming }) {
  useLocale();
  const content = isOfficial(principal) ? <OfficialAvatar size={size} /> : principal.kind === "agent"
    ? <AgentAvatar principal={principal} size={size} conversationId={conversationId} framing={framing} />
    : !principal.avatar || /^\/avatars\/onboard-[1-6]\.svg$/.test(principal.avatar)
      ? <span className="avatar human-avatar-placeholder" role="img" aria-label={principal.name} style={{ '--avatar-size': `${size}px` } as CSSProperties}>{nameInitial(principal.name)}</span>
      : <ProfileImage className="avatar" src={principal.avatar} alt={principal.name} width={size} height={size}
          fallback={<span className="avatar human-avatar-placeholder" role="img" aria-label={principal.name} style={{ '--avatar-size': `${size}px` } as CSSProperties}>{nameInitial(principal.name)}</span>} />;
  return onClick ? <button type="button" className="avatar-button" aria-label={t("查看 {0} 的资料", { 0: principal.name })} onClick={onClick}>{content}</button> : content;
}
