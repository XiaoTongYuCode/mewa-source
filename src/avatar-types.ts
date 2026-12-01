export type AvatarShape = "cercle" | "galet" | "squircle" | "capsule" | "triangle" | "hexagone" | "nuage" | "goutte";
export type AvatarColor = "encre" | "creme" | "brun" | "rouge" | "orange" | "ambre" | "vert" | "turquoise" | "bleu" | "violet" | "rose" | "gris";
export type AvatarState = "idle" | "thinking" | "wink" | "wide" | "alert" | "notify" | "exclaim" | "sleep" | "egg" | "hexagon" | "play" | "orbit" | "burst" | "comet";

export interface AvatarAppearance { shape: AvatarShape; color: AvatarColor }
export const DEFAULT_AVATAR_APPEARANCE: AvatarAppearance = { shape: "cercle", color: "bleu" };
export const AVATAR_SHAPES: AvatarShape[] = ["cercle", "galet", "squircle", "capsule", "triangle", "hexagone", "nuage", "goutte"];
export const AVATAR_COLORS: AvatarColor[] = ["encre", "creme", "brun", "rouge", "orange", "ambre", "vert", "turquoise", "bleu", "violet", "rose", "gris"];
export const AVATAR_STATES: AvatarState[] = ["idle", "thinking", "wink", "wide", "alert", "notify", "exclaim", "sleep", "egg", "hexagon", "play", "orbit", "burst", "comet"];

export interface AgentAvatarActivity {
  conversationId: string;
  principalId: string;
  runId: string;
  phase: "queued" | "thinking" | "tool" | "responding";
  updatedAt: string;
}

export interface AgentAvatarEvent {
  id: string;
  conversationId: string;
  principalId: string;
  runId: string;
  type: "expression" | "completed" | "failed" | "cancelled" | "notify";
  state?: AvatarState;
  createdAt: string;
  expiresAt: string;
}
