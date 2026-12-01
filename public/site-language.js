export const LANGUAGE_STORAGE_KEY = 'mewa-language';
// Keep negotiation aligned with src/lib/i18n.ts; the contract test covers both.
// This small standalone entry avoids loading the application on the public page.
export function resolveLocale(saved, languages) {
  if (saved === 'zh-CN' || saved === 'en') return saved;
  for (const language of languages) {
    if (/^zh(?:-|$)/i.test(language)) return 'zh-CN';
    if (/^en(?:-|$)/i.test(language)) return 'en';
  }
  return 'en';
}

export function initializePublicLanguage({ en, onLocaleChange = () => {} }) {
  const picker = document.querySelector('.language-picker');
  const toggle = picker.querySelector('.language-toggle');
  const menu = picker.querySelector('.language-options');
  const options = [...menu.querySelectorAll('[data-locale]')];
  const copy = [...document.querySelectorAll('[data-i18n]')].filter(node => !node.parentElement.closest('[data-i18n]')).map(node => ({ node, zh: node.innerHTML, en: en[node.dataset.i18n] }));
  const attributes = ['aria-label', 'alt', 'content'].flatMap(name => [...document.querySelectorAll(`[data-en-${name}]`)].map(node => ({ node, name, zh: node.getAttribute(name), en: node.getAttribute(`data-en-${name}`) })));
  let saved;
  try { saved = localStorage.getItem(LANGUAGE_STORAGE_KEY); } catch { /* Current-page switching works without storage. */ }
  let current;
  function apply() {
    current = resolveLocale(saved, navigator.languages?.length ? navigator.languages : [navigator.language]);
    const english = current === 'en';
    document.documentElement.lang = current;
    for (const item of copy) item.node.innerHTML = english ? (item.en ?? item.zh) : item.zh;
    for (const item of attributes) item.node.setAttribute(item.name, english ? (item.en ?? item.zh) : item.zh);
    onLocaleChange(current);
    toggle.setAttribute('aria-label', english ? 'Change language, English selected' : '切换语言，当前为中文');
    toggle.title = english ? 'Change language' : '切换语言';
    options.forEach(option => option.setAttribute('aria-checked', String(option.dataset.locale === current)));
  }
  function close(restoreFocus = false) {
    menu.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
    if (restoreFocus) toggle.focus();
  }
  function open() {
    menu.hidden = false;
    toggle.setAttribute('aria-expanded', 'true');
    options.find(option => option.dataset.locale === current).focus();
  }
  toggle.addEventListener('click', () => menu.hidden ? open() : close());
  toggle.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); event.stopPropagation(); open(); }
  });
  menu.addEventListener('click', event => {
    const option = event.target.closest('[data-locale]');
    if (!option) return;
    saved = option.dataset.locale;
    try { localStorage.setItem(LANGUAGE_STORAGE_KEY, saved); } catch { /* Preserve in-memory choice. */ }
    apply();
    close(true);
  });
  picker.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); close(true); }
    if (menu.hidden) return;
    const index = options.indexOf(document.activeElement);
    const target = { ArrowDown: (index + 1) % options.length, ArrowUp: (index + options.length - 1) % options.length, Home: 0, End: options.length - 1 }[event.key];
    if (target !== undefined) { event.preventDefault(); options[target].focus(); }
  });
  document.addEventListener('pointerdown', event => { if (!picker.contains(event.target)) close(); });
  picker.addEventListener('focusout', event => { if (!picker.contains(event.relatedTarget)) close(); });
  window.addEventListener('storage', event => {
    if (event.key === LANGUAGE_STORAGE_KEY || event.key === null) { saved = event.newValue; apply(); }
  });
  window.addEventListener('languagechange', () => { if (saved !== 'zh-CN' && saved !== 'en') apply(); });
  // Reconcile a preference changed in the app when returning through the back/forward cache.
  window.addEventListener('pageshow', event => {
    if (!event.persisted) return;
    try { saved = localStorage.getItem(LANGUAGE_STORAGE_KEY); } catch { /* Retain current choice. */ }
    apply();
  });
  apply();
  picker.hidden = false;
}

