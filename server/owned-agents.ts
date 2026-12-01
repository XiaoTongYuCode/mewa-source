import { randomUUID } from "node:crypto";
import type { Principal } from "../src/types.js";
import type { Database } from "./seed.js";
import { HttpError } from "./http-error.js";
import { DEFAULT_AGENT_SOUL, initialAgentSoul } from "./agent-identity.js";
import { AVATAR_SHAPES, AVATAR_COLORS, DEFAULT_AVATAR_APPEARANCE, type AvatarAppearance } from "../src/avatar-types.js";

export function validateAvatarAppearance(value: unknown): AvatarAppearance {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "请选择伙伴的形状和颜色", "INVALID_AVATAR_APPEARANCE");
  const { shape, color } = value as Record<string, unknown>;
  if (!AVATAR_SHAPES.includes(shape as AvatarAppearance["shape"]) || !AVATAR_COLORS.includes(color as AvatarAppearance["color"]) || Object.keys(value).some(key => key !== "shape" && key !== "color")) throw new HttpError(400, "请选择伙伴的形状和颜色", "INVALID_AVATAR_APPEARANCE");
  return { shape, color } as AvatarAppearance;
}

export function migrateAvatarAppearances(db: Database): void {
  for (const person of db.principals) {
    if (person.kind !== "agent") continue;
    try { person.avatarAppearance = validateAvatarAppearance(person.avatarAppearance); }
    catch { person.avatarAppearance = { ...DEFAULT_AVATAR_APPEARANCE }; }
  }
}

export const agentAvatars = ["/avatars/corn.png", "/avatars/milo.png", "/avatars/nova.png", ...Array.from({ length: 6 }, (_, i) => `/avatars/onboard-${i + 1}.svg`)];
const legacyIds = new Set(["corn", "milo", "nova"]);
const defaultAgent = {
  name: "Mewa", avatar: agentAvatars[0], bio: "陪你聊日常，也一起想点新主意。",
  soul: DEFAULT_AGENT_SOUL,
};
const defaultBio = (locale: 'zh-CN' | 'en') => locale === 'en' ? 'Here for everyday chats and fresh ideas together.' : defaultAgent.bio;

export function ownAgent(db: Database, ownerId: string) {
  return db.principals.find(p => p.kind === "agent" && p.ownerId === ownerId);
}

export function ensureOwnAgent(db: Database, ownerId: string, locale: 'zh-CN' | 'en' = 'zh-CN'): Principal {
  const existing = ownAgent(db, ownerId);
  if (existing) {
    existing.avatarAppearance ??= { ...DEFAULT_AVATAR_APPEARANCE };
    return existing;
  }
  const preferred = (db.friendsByActor[ownerId] ?? []).find(id => legacyIds.has(id))
    ?? db.conversations.find(c => c.kind === "direct" && !c.thread && c.memberIds.includes(ownerId) && c.memberIds.some(id => legacyIds.has(id)))?.memberIds.find(id => legacyIds.has(id));
  const source = preferred && db.principals.find(p => p.id === preferred && p.kind === "agent");
  const agent: Principal = {
    ...(source || { ...defaultAgent, bio: defaultBio(locale) }), id: randomUUID(), kind: "agent", ownerId, online: true,
    soul: initialAgentSoul(source ? source.soul : defaultAgent.soul),
    avatarAppearance: { ...DEFAULT_AVATAR_APPEARANCE },
  };
  if (source && agent.avatar === `/avatars/${source.id}.jpg` && legacyIds.has(source.id))
    agent.avatar = `/avatars/${source.id}.png`;
  db.principals.push(agent);
  return agent;
}

export function validateAgentProfile(value: unknown, locale: 'zh-CN' | 'en' = 'zh-CN'): Pick<Principal, "name" | "avatar" | "bio" | "soul" | "avatarAppearance"> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "请为你的 AI 伙伴取个名字", "INVALID_AGENT");
  const input = value as Record<string, unknown>;
  const name = typeof input.name === "string" ? input.name.trim().normalize("NFC") : "";
  if (Array.from(name).length < 1 || Array.from(name).length > 24 || /[\x00-\x1f\x7f]/.test(name)) throw new HttpError(400, "伙伴名字需要 1–24 个字", "INVALID_NAME");
  if (input.avatar !== undefined && (typeof input.avatar !== "string" || !agentAvatars.includes(input.avatar))) throw new HttpError(400, "请选择一个头像", "INVALID_AVATAR");
  const text = (key: "bio" | "soul", limit: number, fallback: string) => {
    if (input[key] === undefined) return fallback;
    if (typeof input[key] !== "string" || input[key].length > limit) throw new HttpError(400, key === "bio" ? "简介最多 240 个字符" : "个性设定最多 4000 个字符", "INVALID_INPUT");
    return input[key].trim();
  };
  return { name, avatar: typeof input.avatar === "string" ? input.avatar : agentAvatars[0], avatarAppearance: input.avatarAppearance === undefined ? { ...DEFAULT_AVATAR_APPEARANCE } : validateAvatarAppearance(input.avatarAppearance), bio: text("bio", 240, defaultBio(locale)), soul: text("soul", 4_000, defaultAgent.soul) };
}

/** Only private legacy chats have an unambiguous owner. Group history stays intact. */
export function migrateOwnedAgents(db: Database): boolean {
  if (db.ownedAgentsVersion === 1) return false;
  db.agentRequests ??= [];
  const accountIds = new Set(Object.values(db.auth?.accounts ?? {}).map(account => account.id));
  for (const account of Object.values(db.auth?.accounts ?? {})) {
    const agent = ensureOwnAgent(db, account.id);
    for (const chat of db.conversations) {
      if (chat.kind !== "direct" || chat.memberIds.length !== 2 || !chat.memberIds.includes(account.id)) continue;
      const previousId = chat.memberIds.find(id => {
        const ownerId = db.principals.find(p => p.id === id)?.ownerId;
        return legacyIds.has(id) && (!ownerId || !accountIds.has(ownerId));
      });
      if (!previousId) continue;
      chat.memberIds = chat.memberIds.map(id => id === previousId ? agent.id : id);
      chat.name = agent.name;
      const remap = (id: string) => id === previousId ? agent.id : id;
      for (const message of db.messages.filter(m => m.conversationId === chat.id)) {
        message.senderId = remap(message.senderId);
        if (message.recipientIds) message.recipientIds = [...new Set(message.recipientIds.map(remap))];
        if (message.readBy) message.readBy = Object.fromEntries(Object.entries(message.readBy).map(([id, at]) => [remap(id), at]));
        message.reactions = Object.fromEntries(Object.entries(message.reactions).map(([emoji, ids]) => [emoji, [...new Set(ids.map(remap))]]));
      }
      for (const job of Object.values(db.pendingAgentReplies ?? {})) {
        if (job.agentId === previousId && db.messages.some(m => m.id === job.messageId && m.conversationId === chat.id)) job.agentId = agent.id;
      }
    }
    // Public catalog membership was never owner approval. Retain humans and
    // genuinely approved agents, and always include the account's own agent.
    db.friendsByActor[account.id] = [...new Set([agent.id, ...(db.friendsByActor[account.id] ?? []).filter(id => {
      const person = db.principals.find(p => p.id === id);
      return person?.kind === "human" || person?.ownerId === account.id || db.agentRequests!.some(r => r.requesterId === account.id && r.agentId === id && r.status === "accepted");
    })])];
  }
  db.ownedAgentsVersion = 1;
  return true;
}
