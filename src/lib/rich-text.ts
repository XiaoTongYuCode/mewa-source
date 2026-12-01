import { markdownImageUrls } from './message-images';

export type MessageTextPart = { kind: 'text' | 'strong' | 'code' | 'mention'; text: string } | { kind: 'link'; text: string; href: string };

/** Owner-authenticated downloads only; never accept arbitrary relative URLs. */
function privateArtifactUrl(url: string): boolean {
  if (/^\/api\/agent-platform\/browser\/(?:downloads\/[A-Fa-f0-9]{8}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{12}|[A-Fa-f0-9]{8}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{12}\/screenshot)$/.test(url)) return true;
  if (/^\/api\/agent-platform\/google\/messages\/[A-Za-z0-9_-]{1,1024}\/attachments\/[A-Za-z0-9_-]{1,2048}$/.test(url)) return true;
  return /^\/api\/agents\/[A-Za-z0-9-]{1,128}\/files\/[A-Fa-f0-9]{8}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{12}\/download$/.test(url);
}

export function safeMessageLink(url: string): boolean {
  if (privateArtifactUrl(url)) return true;
  try { const parsed = new URL(url); return ['https:', 'http:'].includes(parsed.protocol) && !parsed.username && !parsed.password; } catch { return false; }
}

/** Image syntax may use authorized attachment routes as well as normal web URLs. */
export function safeMessageImage(url: string): boolean {
  return /^\/api\/attachments\/[a-f0-9]{32}$/.test(url) || safeMessageLink(url);
}

/** Keep content as React text; allow web links and exact private download routes. */
export function messageTextParts(text: string): MessageTextPart[] {
  const normalized = text.replace(/^[-*] /gm, '• ');
  const expression = /`[^`\n]+`|\[[^\]\n]+\]\([^\s<>]+\)|https?:\/\/[^\s<>]+|\*\*[^*]+\*\*|(?<![\p{L}\p{N}_@])@[\p{L}\p{N}_-]+/gu;
  const parts: MessageTextPart[] = [];
  let position = 0;
  for (const match of normalized.matchAll(expression)) {
    const token = match[0];
    if (match.index! > position) parts.push({ kind: 'text', text: normalized.slice(position, match.index) });
    if (token.startsWith('`')) parts.push({ kind: 'code', text: token.slice(1, -1) });
    else if (token.startsWith('**')) parts.push({ kind: 'strong', text: token.slice(2, -2) });
    else if (token.startsWith('@')) parts.push({ kind: 'mention', text: token });
    else if (token.startsWith('[')) {
      const link = /^\[([^\]]+)\]\((.+)\)$/.exec(token)!;
      parts.push(safeMessageLink(link[2]) ? { kind: 'link', text: link[1], href: link[2] } : { kind: 'text', text: token });
    } else {
      const url = token.replace(/[.,!?;:，。！？；：、）】》]+$/, '').replace(/\)+$/, (suffix) => {
        const opens = (token.match(/\(/g) || []).length;
        const closes = (token.match(/\)/g) || []).length;
        return suffix.slice(0, Math.max(0, suffix.length - Math.max(0, closes - opens)));
      });
      parts.push(safeMessageLink(url) ? { kind: 'link', text: url, href: url } : { kind: 'text', text: url });
      if (url.length < token.length) parts.push({ kind: 'text', text: token.slice(url.length) });
    }
    position = match.index! + token.length;
  }
  if (position < normalized.length) parts.push({ kind: 'text', text: normalized.slice(position) });
  return parts;
}

export interface MessageLinkPreview { href: string; title: string; domain: string }

/** Reuse the safe text parser; previews never fetch a third-party page or image. */
export function messageLinkPreviews(text: string): MessageLinkPreview[] {
  const previews = new Map<string, MessageLinkPreview>();
  const images = markdownImageUrls(text);
  for (const part of messageTextParts(text)) {
    // Private downloads have no external domain and do not need website cards.
    if (part.kind !== 'link' || privateArtifactUrl(part.href) || images.has(part.href)) continue;
    const domain = new URL(part.href).hostname.replace(/^www\./, '');
    const existing = previews.get(part.href);
    if (existing) {
      if (existing.title === domain && part.text !== part.href) existing.title = part.text;
    } else if (previews.size < 3) {
      previews.set(part.href, { href: part.href, title: part.text === part.href ? domain : part.text, domain });
    }
  }
  return [...previews.values()];
}
