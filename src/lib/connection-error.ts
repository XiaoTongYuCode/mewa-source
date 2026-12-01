import { en } from '../locales/en';

// Error states already contain localized copy. Match only known transport failures,
// never validation, permission, billing or domain-specific operation errors.
const keys = [
  '暂时连不上 mewa，请检查网络后重试。',
  '等待时间有点久，请稍后再试。',
  '暂时连不上 Google，请稍后重试。',
  '暂时连不上 Google，请稍后重试，或使用邮箱验证码登录。',
];
const messages = new Set([...keys, ...keys.map(key => en[key]), 'Failed to fetch', 'Load failed', 'NetworkError when attempting to fetch resource.', 'Network request failed']);

export function isConnectionErrorMessage(message: string): boolean {
  return messages.has(message.trim());
}
