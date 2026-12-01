import { t } from '../lib/i18n';
import { RequestError } from './ConnectionBanner';
import { tr, useLocale } from '../lib/use-locale';
import { Trash } from "@phosphor-icons/react";
import type { AttachmentStorageUsage } from "../attachment-storage-types";
import "./attachment-quota-notice.css";

export function attachmentStorageSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB`;
}

export function AttachmentQuotaNotice({ usage, busy, disabled, error, onCleanup }: {
  usage: AttachmentStorageUsage; busy: boolean; disabled?: boolean; error: string; onCleanup(): void;
}) {
  useLocale();
  return <section className="attachment-quota-notice" role="alert" aria-label={t("附件空间上限")}>
    <div className="attachment-quota-copy">
      <strong>{t("附件空间已达上限")}</strong>
      <p>{tr("已用 {0} / {1} · {2} / {3} 个附件", { 0: attachmentStorageSize(usage.bytes), 1: attachmentStorageSize(usage.quotaBytes), 2: usage.files, 3: usage.maxFiles })}</p>
      <p>{tr("从最旧附件开始，释放至少 50% 已用空间{0}。清理后旧附件无法下载，聊天文字保留。", { 0: usage.files >= usage.maxFiles ? t("及附件数量") : "" })}</p>
      {busy && <p role="status">{t("正在清理，请稍候…")}</p>}
      {error && <RequestError as="p" className="attachment-quota-error" message={error} />}
    </div>
    <button type="button" className="attachment-cleanup-button" disabled={busy || disabled} aria-busy={busy} onClick={onCleanup}><Trash size={16} aria-hidden="true" />{t("清理")}</button>
  </section>;
}
