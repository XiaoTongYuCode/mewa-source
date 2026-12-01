import { CreditCard, ChevronRight } from 'lucide-react';
import { appRouter, chatRoute } from '../lib/app-route';
import { t } from '../lib/i18n';
import { useLocale } from '../lib/use-locale';
import { LanguageSetting } from './LanguageSetting';
import { FilledSelect } from './FilledSelect';

export function AccountSettings({ actorId, demo, onBilling }: { actorId: string; demo: boolean; onBilling(): void }) {
  useLocale();
  return <>
    <LanguageSetting compact />
    <button type="button" className="account-settings-link" onClick={onBilling}>
      <CreditCard size={19} aria-hidden="true" /><span>{t('套餐与用量')}</span><ChevronRight size={17} aria-hidden="true" />
    </button>
    {demo && <div className="setting-row"><strong>{t('体验账号')}</strong><FilledSelect aria-label={t('选择体验账号')} value={actorId}
      onChange={value => { appRouter().updateQuery({ as: value }); appRouter().navigate(chatRoute('weekend')); }}
      options={[{ value: 'me', label: t('肖彤宇') }, { value: 'xia', label: t('林小夏') }]} /></div>}
  </>;
}
