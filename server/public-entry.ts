// These existing root links enter the app even before authentication. Ordinary
// campaign parameters must still open the public landing page.
export function isAppEntryUrl(url: string): boolean {
  const query = new URL(url, 'http://localhost').searchParams;
  return ['invite', 'conversation', 'google', 'google_login_error', 'paymentOrder', 'as']
    .some(key => query.has(key));
}
