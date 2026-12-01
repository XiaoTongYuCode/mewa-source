/** Optional, verified Google ID-token claims are defaults, never account identifiers. */
export function googleProfileDefaults(name: unknown, picture: unknown): { name?: string; avatar?: string } {
  const profile: { name?: string; avatar?: string } = {};
  if (typeof name === 'string') {
    const normalized = name.normalize('NFC').replace(/[\x00-\x1f\x7f]/g, '').trim();
    if (normalized) profile.name = Array.from(normalized).slice(0, 24).join('');
  }
  if (typeof picture === 'string' && picture.length <= 2048) {
    try {
      const url = new URL(picture);
      if (url.protocol === 'https:' && !url.username && !url.password && !url.port
        && /(^|\.)(googleusercontent\.com|ggpht\.com)$/.test(url.hostname)) profile.avatar = url.href;
    } catch { /* Missing or malformed profile images must not prevent sign-in. */ }
  }
  return profile;
}
