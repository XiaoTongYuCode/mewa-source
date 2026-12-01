import { RequestError } from "./ConnectionBanner";
import { useRef, useState } from "react";
import { t } from "../lib/i18n";
import { useLocale } from "../lib/use-locale";
import { userFacingError } from "../lib/client";
import { Modal } from "./Modal";

export function GroupNameDialog({ name, subject = 'group', onSave, onClose }: {
  name: string;
  subject?: 'group' | 'thread';
  onSave: (name: string) => Promise<void>;
  onClose: () => void;
}) {
  useLocale();
  const [draft, setDraft] = useState(name);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [error, setError] = useState("");
  const trimmed = draft.trim();
  async function save() {
    if (pending.current || !trimmed || trimmed === name) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await onSave(trimmed);
      onClose();
    } catch (cause) {
      setError(userFacingError(cause, t(subject === 'thread' ? '旁聊名称未能保存，请重试。' : "群名称未能保存，请重试。")));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return <Modal title={t(subject === 'thread' ? '修改旁聊名称' : "修改群名称")} className="social-form-dialog" onClose={() => { if (!pending.current) onClose(); }}>
    <form onSubmit={event => { event.preventDefault(); void save(); }} aria-busy={busy}>
      <p className="modal-description">{t(subject === 'thread' ? '给这件事起个方便找回的名字。' : "新名称会同步显示给所有群成员。")}</p>
      <label className="form-field">
        {t(subject === 'thread' ? '旁聊名称' : "群聊名称")}
        <input autoFocus required maxLength={80} value={draft} disabled={busy}
          onChange={event => { setDraft(event.target.value); setError(""); }} />
      </label>
      {error && <RequestError as="p" className="form-error" message={t(error)} />}
      <div className="group-name-actions">
        <button type="button" className="button secondary" disabled={busy} onClick={onClose}>{t("取消")}</button>
        <button type="submit" className="button primary" disabled={busy || !trimmed || trimmed === name}>{busy ? t("保存中…") : t("保存")}</button>
      </div>
    </form>
  </Modal>;
}
