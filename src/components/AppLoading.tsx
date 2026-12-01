import { t } from '../lib/i18n';
import { useLocale } from '../lib/use-locale';
import "./app-loading.css";

export function AppLoading() {
  useLocale();
  return <main className="app-loading" role="status" aria-label={t("正在打开 mewa")}>
    <div className="app-loading-logo" aria-hidden="true">
      <img src="/brand/logo.svg" width="2092" height="314" alt="" />
    </div>
    <footer className="app-loading-footer" aria-hidden="true">by xiaotongyu.com</footer>
  </main>;
}
