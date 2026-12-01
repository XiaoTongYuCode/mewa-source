import { useSyncExternalStore, type ReactNode } from 'react';
import { Provider as MotionProvider } from '@rc-component/motion';
import ConfigProvider from 'antd/es/config-provider';
import theme from 'antd/es/theme';
import enUS from 'antd/locale/en_US';
import zhCN from 'antd/locale/zh_CN';
import { useLocale } from '../lib/use-locale';

const darkMode = window.matchMedia('(prefers-color-scheme: dark)');
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const subscribeAppearance = (callback: () => void) => {
  darkMode.addEventListener('change', callback);
  reducedMotion.addEventListener('change', callback);
  return () => { darkMode.removeEventListener('change', callback); reducedMotion.removeEventListener('change', callback); };
};

export function UIProvider({ children }: { children: ReactNode }) {
  const locale = useLocale();
  const dark = useSyncExternalStore(subscribeAppearance, () => darkMode.matches);
  const reduceMotion = useSyncExternalStore(subscribeAppearance, () => reducedMotion.matches);
  // Keep the provider mounted: changing AntD's token.motion inserts a wrapper
  // and remounts the app. Disable the motion lifecycle as well as CSS, otherwise
  // animation:none leaves menus waiting forever in their transparent first frame.
  return <MotionProvider motion={!reduceMotion}><ConfigProvider locale={locale === 'en' ? enUS : zhCN} wave={{ disabled: reduceMotion }} theme={{
    algorithm: dark ? theme.darkAlgorithm : theme.defaultAlgorithm,
    token: { colorPrimary: '#0866df', borderRadius: 12, controlHeight: 32, fontFamily: 'inherit',
      motionEaseOut: 'cubic-bezier(0.22, 1, 0.36, 1)' },
  }}>{children}</ConfigProvider></MotionProvider>;
}
