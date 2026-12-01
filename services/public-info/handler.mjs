/** @param {Request} request @param {Record<string, {body: string, type: string, etag: string}>} assets */
export function servePublicInfo(request, assets) {
  if (!['GET', 'HEAD'].includes(request.method))
    return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
  const path = new URL(request.url).pathname;
  const asset = Object.hasOwn(assets, path === '/' ? '/about.html' : path)
    ? assets[path === '/' ? '/about.html' : path] : undefined;
  if (!asset) return new Response('Not found', { status: 404 });
  const headers = new Headers({
    'Content-Type': asset.type,
    'Cache-Control': 'public, max-age=300',
    ETag: asset.etag,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  });
  const validators = request.headers.get('if-none-match')?.split(',').map(value => value.trim().replace(/^W\//, ''));
  if (validators?.some(value => value === '*' || value === asset.etag))
    return new Response(null, { status: 304, headers });
  return new Response(request.method === 'HEAD' ? null : asset.body, { headers });
}
