import { t, getLocale } from '../lib/i18n';
import { tr, useLocale } from '../lib/use-locale';
import { CaretUp } from "@phosphor-icons/react";
import { MESSAGE_HISTORY_PAGE_SIZE } from "../lib/use-message-history";
import "./history-loader.css";

export function HistoryLoader({ remainingCount, hasMore = false, loading = false, onLoad }: { remainingCount: number; hasMore?: boolean; loading?: boolean; onLoad: () => void }) {
  useLocale();
  if (remainingCount <= 0 && !hasMore) return null;
  return <div className="history-loader"><button type="button" disabled={loading} onClick={onLoad}>
    <CaretUp size={16} aria-hidden="true" />{loading ? t('正在加载…') : remainingCount > 0 ? t('查看更早的 {0} 条消息', { 0: Math.min(MESSAGE_HISTORY_PAGE_SIZE, remainingCount) }) : t('查看更早的消息')}</button>{!hasMore && <span>{tr("还有 {0} 条历史消息", { 0: remainingCount.toLocaleString(getLocale()) })}</span>}</div>;
}
