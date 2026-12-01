import { en } from '../locales/en';

export type Locale = 'zh-CN' | 'en';
export type LanguagePreference = Locale | 'system';
export const LANGUAGE_STORAGE_KEY = 'mewa-language';
type Values = Record<string, string | number | null | undefined>;
const listeners = new Set<() => void>();
const sourceByEnglish = new Map(Object.entries(en).map(([source, english]) => [english, source]));
const hasTranslation = (source: string) => Object.hasOwn(en, source);
const singular: Readonly<Record<string, string>> = {
  '伙伴 · {0} 条好友申请': 'Companions · {0} friend request',
  '{0} 项任务需要审核': '{0} task needs review',
  '每 {0} 天': 'Every {0} day',
  '每 {0} 小时': 'Every {0} hour',
  '每 {0} 分钟': 'Every {0} minute',
  '{0} 个文件': '{0} file',
  '{0} 条结果': '{0} result',
  '还有 {0} 件事': '{0} more activity',
  '还有 {0} 条历史消息': '{0} older message remaining',
  '查看更早的 {0} 条消息': 'Load {0} earlier message',
};
let preference: LanguagePreference = 'system';
let locale: Locale = 'zh-CN';
let initialized = false;

export function detectLocale(languages: readonly string[]): Locale {
  for (const language of languages) {
    if (/^zh(?:-|$)/i.test(language)) return 'zh-CN';
    if (/^en(?:-|$)/i.test(language)) return 'en';
  }
  return 'en';
}
export function parseLanguagePreference(value: unknown): LanguagePreference {
  return value === 'zh-CN' || value === 'en' ? value : 'system';
}
export function getBrowserLocale(): Locale {
  return typeof window === 'undefined' ? 'zh-CN' : detectLocale(navigator.languages?.length ? navigator.languages : [navigator.language]);
}
function updateDocument() {
  if (typeof document === 'undefined') return;
  document.documentElement.lang = locale;
  document.title = locale === 'en' ? 'mewa | Chat together, think bigger' : 'mewa｜一起 聊想更多';
  const description = document.querySelector<HTMLMetaElement>('meta[name="description"]');
  if (description) description.content = locale === 'en'
    ? 'Chat with friends, bring AI companions into your groups, or talk with your companion one-to-one.'
    : 'mewa｜一起聊、想到更多。和朋友聊日常，邀 AI 伙伴进群出主意，也可以和伙伴单独聊聊。';
}
function applyPreference(next: LanguagePreference) {
  const nextLocale = next === 'system' ? getBrowserLocale() : next;
  const changed = next !== preference || nextLocale !== locale;
  preference = next;
  locale = nextLocale;
  updateDocument();
  if (changed) listeners.forEach(listener => listener());
}
export function initializeLanguage() {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;
  let saved: unknown;
  try { saved = localStorage.getItem(LANGUAGE_STORAGE_KEY); } catch { /* Language switching still works when storage is unavailable. */ }
  applyPreference(parseLanguagePreference(saved));
  window.addEventListener('storage', event => {
    if (event.key === LANGUAGE_STORAGE_KEY || event.key === null) applyPreference(parseLanguagePreference(event.newValue));
  });
  window.addEventListener('languagechange', () => { if (preference === 'system') applyPreference('system'); });
}
export function getLocale(): Locale { initializeLanguage(); return locale; }
export function getLanguagePreference(): LanguagePreference { initializeLanguage(); return preference; }
export function setLanguagePreference(value: LanguagePreference) {
  initializeLanguage();
  const next = parseLanguagePreference(value);
  try {
    if (next === 'system') localStorage.removeItem(LANGUAGE_STORAGE_KEY);
    else localStorage.setItem(LANGUAGE_STORAGE_KEY, next);
  } catch { /* Keep the current tab usable even if persistence is blocked. */ }
  applyPreference(next);
}
export function subscribeLanguage(listener: () => void) {
  initializeLanguage();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function messageTemplate(source: string, language: Locale, values: Record<string, unknown> = {}): string {
  const key = source.trim();
  const count = values.count ?? values[0];
  const translated = language === 'en' && hasTranslation(key) ? (Number(count) === 1 && Object.hasOwn(singular, key) ? singular[key] : en[key]) : undefined;
  return translated ? source.replace(key, translated) : source;
}
export function formatMessage(source: string, language: Locale, values: Values = {}): string {
  const message = messageTemplate(source, language, values);
  return message.replace(/\{(\w+)\}/g, (token, key: string) => Object.hasOwn(values, key) ? String(values[key] ?? '') : token);
}
const escapePattern = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Complete, anchored messages only. This also keeps existing notices reactive when the language changes.
const messagePatterns = Object.entries(en).filter(([source]) => /\{\w+\}/.test(source)).flatMap(([source, english]) => [source, english].map(message => {
  const keys: string[] = [];
  const parts = message.split(/(\{\w+\})/g).map(part => {
    const key = /^\{(\w+)\}$/.exec(part)?.[1];
    if (key) { keys.push(key); return '([\\s\\S]*?)'; }
    return escapePattern(part);
  });
  return { source, keys, pattern: new RegExp(`^${parts.join('')}$`) };
}));
/** Only authored interface copy belongs here; never pass chat messages or profile text. */
export function t(source: string, values?: Values): string {
  const language = getLocale();
  if (hasTranslation(source.trim()) || values) return formatMessage(source, language, values);
  const original = sourceByEnglish.get(source.trim());
  if (original) return formatMessage(source.replace(source.trim(), original), language);
  for (const { source: key, keys, pattern } of messagePatterns) {
    const match = pattern.exec(source);
    if (match) return formatMessage(key, language, Object.fromEntries(keys.map((key, index) => [key, match[index + 1]])));
  }
  return source;
}

/** Unknown server wording uses an actionable localized fallback instead of leaking raw errors. */
export function apiErrorMessage(source: string, status: number, fallback: string): string {
  const localized = t(source);
  if (localized !== source || getLocale() !== 'en' || !/\p{Script=Han}/u.test(localized)) return localized;
  if (status === 401) return t('登录已过期，请重新登录。');
  if (status === 403) return t('你没有执行此操作的权限。');
  if (status === 404) return t('没有找到此内容，可能已被删除。');
  if (status === 409) return t('内容已更新，请刷新后重试。');
  if (status === 429) return t('操作过于频繁，请稍后重试。');
  if (status === 413) return t('文件过大，请选择较小的文件。');
  return t(fallback);
}
