(() => {
  // Public website ID, not an account credential. Keep local/preview traffic out.
  const website = 'ccc6954d-2d0b-4457-859a-01183e3fa77f';
  if (!['mewa.site', 'www.mewa.site'].includes(location.hostname)
    || window.self !== window.top || navigator.doNotTrack === '1'
    || document.getElementById('mewa-umami')) return;

  const pages = {
    '/': 'Home', '/welcome': 'Home', '/welcome/index.html': 'Home',
    '/chat': 'Chat', '/friends': 'Friends', '/agents': 'Companions',
    '/goals': 'Goals', '/ideas': 'Ideas', '/settings': 'Settings',
    '/billing': 'Plans', '/billing/plans': 'Plans', '/billing/usage': 'Usage',
    '/billing/orders': 'Orders', '/billing/explanation': 'Billing information',
    '/about.html': 'About', '/privacy.html': 'Privacy', '/terms.html': 'Terms',
  };
  function pagePath(value) {
    const path = new URL(value, location.origin).pathname.replace(/\/+$/, '') || '/';
    if (Object.hasOwn(pages, path)) return path;
    if (/^\/chat\/[^/]+$/.test(path)) return '/chat/:id';
    if (/^\/profiles\/[^/]+$/.test(path)) return '/profiles/:id';
    return '/not-found';
  }
  function referrer(value) {
    if (!value) return '';
    try {
      const url = new URL(value, location.origin);
      if (!['https:', 'http:'].includes(url.protocol)) return '';
      return ['mewa.site', 'www.mewa.site'].includes(url.hostname)
        ? url.origin + pagePath(url.href) : url.origin;
    } catch { return ''; }
  }

  // Rebuild the payload from an allowlist: no conversation/profile IDs, query
  // strings, fragments, dynamic document titles, user IDs or event properties.
  window.mewaAnalyticsBeforeSend = (type, payload) => {
    if (type !== 'event' || payload.name) return false;
    let path;
    try { path = pagePath(payload.url); } catch { return false; }
    return {
      website,
      hostname: location.hostname,
      language: navigator.language,
      screen: payload.screen,
      url: path,
      title: `Mewa | ${pages[path] || (path === '/chat/:id' ? 'Chat' : path === '/profiles/:id' ? 'Profile' : 'Page not found')}`,
      referrer: referrer(payload.referrer),
    };
  };
  const script = document.createElement('script');
  script.id = 'mewa-umami';
  script.src = 'https://cloud.umami.is/script.js';
  script.defer = true;
  script.referrerPolicy = 'strict-origin';
  script.setAttribute('data-website-id', website);
  script.setAttribute('data-domains', 'mewa.site,www.mewa.site');
  script.setAttribute('data-exclude-search', 'true');
  script.setAttribute('data-exclude-hash', 'true');
  script.setAttribute('data-do-not-track', 'true');
  script.setAttribute('data-before-send', 'mewaAnalyticsBeforeSend');
  document.head.appendChild(script);
  // The Cloud tracker observes pushState/replaceState; cover browser Back/Forward.
  window.addEventListener('popstate', () => {
    window.umami?.track(props => ({ ...props, url: location.href, referrer: '' }));
  });
})();
