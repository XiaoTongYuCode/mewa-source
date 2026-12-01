import { en } from './en.js';
import { initializePublicLanguage } from '../site-language.js';
export { LANGUAGE_STORAGE_KEY, resolveLocale } from '../site-language.js';

export function initializeLandingLanguage() {
  const metadata = [...document.querySelectorAll('title, meta[name="description"], meta[property^="og:"], meta[name^="twitter:"]')].map(node => ({ node, zh: node.tagName === 'TITLE' ? node.textContent : node.content }));
  const images = [...document.querySelectorAll('img[src*="product-preview.png"], source[srcset*="product-mobile.png"]')].map(node => ({ node, name: node.tagName === 'SOURCE' ? 'srcset' : 'src', zh: node.getAttribute(node.tagName === 'SOURCE' ? 'srcset' : 'src') }));
  initializePublicLanguage({ en, onLocaleChange(current) {
    const english = current === 'en';
    for (const item of images) {
      item.node.setAttribute(item.name, english ? item.zh.replace('.png', '-en.png') : item.zh);
      if (item.name === 'srcset') item.node.height = english ? 1040 : 920;
    }
    const title = 'mewa | Chat together. Think bigger. AI assistants & friends, together.';
    const description = 'An AI companion that cares, around the clock. A community of friends. From everyday moments to your next great idea.';
    for (const { node, zh } of metadata) {
      const key = node.getAttribute('property') || node.getAttribute('name');
      let content = zh;
      if (english) {
        if (node.tagName === 'TITLE' || key.endsWith(':title')) content = title;
        else if (key === 'description' || key.endsWith(':description')) content = description;
        else if (key === 'og:locale') content = 'en_US';
        else if (key === 'og:image' || key === 'twitter:image') content = 'https://mewa.site/welcome/assets/mewa-social-en.png?v=20261022-copy';
        else if (key.endsWith('image:alt')) content = 'mewa: AI assistants & friends, together. An AI companion that cares, around the clock.';
      }
      if (node.tagName === 'TITLE') node.textContent = content;
      else node.content = content;
    }
  } });
}

if (typeof document !== 'undefined') initializeLandingLanguage();
