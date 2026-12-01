import { setLanguagePreference, t, type LanguagePreference } from '../lib/i18n';
import { useLanguagePreference, useLocale } from '../lib/use-locale';
import { FilledSelect } from './FilledSelect';

export function LanguageSetting({ compact = false }: { compact?: boolean }) {
  useLocale();
  const preference = useLanguagePreference();
  return <div className="setting-row language-setting">
    <div><label htmlFor="mewa-language"><strong>{t('语言')}</strong></label>{!compact && <p>{t('仅此设备')}</p>}</div>
    <FilledSelect<LanguagePreference> id="mewa-language" value={preference} onChange={setLanguagePreference} options={[
      { value: 'system', label: t('跟随浏览器') },
      { value: 'zh-CN', label: '简体中文' },
      { value: 'en', label: 'English' },
    ]} />
  </div>;
}
