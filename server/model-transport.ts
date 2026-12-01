/** The API key remains project-owned. A relay is an explicit trusted transport,
 * limited to official OpenAI inference endpoints; it cannot proxy arbitrary URLs. */
export function createModelTransport(config: { proxyUrl?: string; proxySecret?: string }, request: typeof fetch = (...args) => fetch(...args)) {
  const { proxyUrl, proxySecret } = config;
  if (Boolean(proxyUrl) !== Boolean(proxySecret)) throw new Error('OpenAI proxy URL and secret must be configured together');
  if (proxyUrl) {
    const url = new URL(proxyUrl);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) || url.username || url.password || url.search || url.hash || proxySecret!.length < 32)
      throw new Error('OpenAI proxy requires HTTPS and a secret of at least 32 characters');
  }
  return (endpoint: string, init: RequestInit): Promise<Response> => {
    if (!proxyUrl) return request(endpoint, { ...init, redirect: 'error' });
    const url = new URL(endpoint);
    if (url.origin !== 'https://api.openai.com' || !['/v1/responses', '/v1/chat/completions'].includes(url.pathname) || url.search || url.hash || url.username || url.password)
      throw new Error('OpenAI relay only accepts official inference endpoints');
    const headers = new Headers(init.headers);
    const credential = headers.get('authorization');
    if (!credential?.startsWith('Bearer ')) throw new Error('OpenAI relay requires API credentials');
    return request(proxyUrl, { ...init, redirect: 'error', headers: {
      'Content-Type': 'application/json', Authorization: `Bearer ${proxySecret}`,
      'X-Mewa-OpenAI-Key': credential.slice(7), 'X-Mewa-OpenAI-Endpoint': url.pathname,
    } });
  };
}
