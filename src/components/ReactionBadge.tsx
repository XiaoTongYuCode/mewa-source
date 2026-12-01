import { t } from '../lib/i18n';
import { useLocale } from '../lib/use-locale';
import { useEffect, useRef } from "react";
import type { CSSProperties } from "react";
import { REACTION_EFFECT_LIFETIME, reactionEffect } from "../lib/reaction-effects";
import "./reaction-badge.css";

interface ReactionBadgeProps {
  emoji: string;
  count: number;
  reacted: boolean;
  showCount: boolean;
  names: string;
  pending: boolean;
  sending?: boolean;
  burst?: number;
  onToggle: () => void;
  onBurstEnd: (burst: number) => void;
}

export function ReactionBadge({ emoji, count, reacted, showCount, names, pending, sending, burst, onToggle, onBurstEnd }: ReactionBadgeProps) {
  useLocale();
  const complete = useRef(onBurstEnd);
  complete.current = onBurstEnd;
  useEffect(() => {
    if (burst === undefined) return;
    // A timer also clears the effect when reduced motion disables CSS animations.
    const timer = window.setTimeout(() => complete.current(burst), REACTION_EFFECT_LIFETIME);
    return () => window.clearTimeout(timer);
  }, [burst]);
  const effect = reactionEffect(emoji);

  return (
    <button
      type="button"
      aria-label={t("{0}，{1} 人回应，{2}", { 0: emoji, 1: count, 2: reacted ? t("取消我的回应") : t("用此表情回应") })}
      aria-pressed={reacted}
      aria-disabled={pending}
      aria-busy={pending || undefined}
      className={`reaction-badge ${reacted ? "reacted" : ""} ${sending ? "is-sending" : ""} ${burst !== undefined ? "is-animating" : ""}`}
      data-effect={effect.name}
      style={{ "--reaction-tone": effect.tone, "--reaction-motion": `reaction-${effect.name}` } as CSSProperties}
      title={names}
      onClick={() => { if (!pending) onToggle(); }}
    >
      <span key={burst ?? "rest"} className="reaction-emoji" aria-hidden="true">{emoji}</span>
      {showCount && count}
      {burst !== undefined && (
        <span key={`burst-${burst}`} className="reaction-animation" aria-hidden="true">
          {effect.glow && <span className="reaction-glow" />}
          {effect.particles.map((particle, index) => (
            <span
              key={index}
              className={`reaction-particle particle-${particle.shape}`}
              style={{
                "--particle-x": `${particle.x}px`, "--particle-y": `${particle.y}px`,
                "--particle-from-x": `${particle.fromX ?? 0}px`, "--particle-from-y": `${particle.fromY ?? 0}px`,
                "--particle-rotate": `${particle.rotate ?? 0}deg`, "--particle-delay": `${particle.delay ?? 0}ms`,
                "--particle-size": `${particle.size}px`, "--particle-color": particle.color ?? effect.tone,
              } as CSSProperties}
            />
          ))}
        </span>
      )}
    </button>
  );
}
