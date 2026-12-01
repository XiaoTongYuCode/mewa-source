import { createElement, Fragment, useSyncExternalStore, type ReactNode } from 'react';
import { messageTemplate, getLanguagePreference, getLocale, subscribeLanguage } from './i18n';

export function useLocale() { return useSyncExternalStore(subscribeLanguage, getLocale, () => 'zh-CN' as const); }
export function useLanguagePreference() { return useSyncExternalStore(subscribeLanguage, getLanguagePreference, () => 'system' as const); }

/** Translate a complete sentence while keeping inline React content and its order. */
export function tr(source: string, values: Record<string, ReactNode>) {
  return messageTemplate(source, getLocale(), values).split(/(\{\w+\})/g).map((part, index) => {
    const key = /^\{(\w+)\}$/.exec(part)?.[1];
    return createElement(Fragment, { key: index }, key && Object.hasOwn(values, key) ? values[key] : part);
  });
}
