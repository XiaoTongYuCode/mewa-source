export function normalizeWebsiteHostname(website: unknown): string | null {
  if (typeof website !== "string" || !website.trim()) return null;
  const value = website.trim();
  const address = /^[a-z][a-z0-9+.-]*:/i.test(value) ? value : `https://${value}`;
  if (!URL.canParse(address)) return null;
  const { protocol, hostname } = new URL(address);
  return ["http:", "https:"].includes(protocol) && hostname ? hostname.replace(/\.$/, "") : null;
}

export const faviconProviders = ["cravatar", "favicon-im"] as const;

export function websiteFaviconSources(hostname: string) {
  return faviconProviders.map(provider => {
    const query = new URLSearchParams({ provider, hostname });
    return `/api/website-favicon?${query}`;
  });
}
