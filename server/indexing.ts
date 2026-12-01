import type { RequestHandler } from 'express';

// Only these anonymous, public pages belong in the search index. Never derive
// canonicals from Host / forwarded headers: the ECS bridge uses another host.
const publicPages = new Set(['/', '/welcome/', '/about.html', '/privacy.html', '/terms.html']);
const crawlFiles = new Set(['/robots.txt', '/sitemap.xml']);
const publicAssets = new Set(['/favicon.svg', '/site-info.css', '/typing-loader.svg']);
const publicOrigin = 'https://mewa.site';

export const indexingHeaders: RequestHandler = (req, res, next) => {
  const publicPath = req.path === '/welcome' ? '/welcome/' : req.path;
  if (publicPages.has(publicPath) && !req.originalUrl.includes('?')) {
    res.set('Link', `<${publicOrigin}${publicPath === '/welcome/' ? '/' : publicPath}>; rel="canonical"`);
  } else if (!crawlFiles.has(req.path) && !publicAssets.has(req.path)
    && !/^\/(?:(?:assets|brand|images|avatars)\/|welcome\/assets\/)/.test(req.path)) {
    // This includes private SPA shells, APIs, admin, unknown paths and URLs
    // carrying invitation / OAuth / account parameters. Auth remains separate.
    res.set('X-Robots-Tag', 'noindex, nofollow');
  }
  next();
};
