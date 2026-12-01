import { useEffect, useLayoutEffect, useState } from 'react';
import { t } from '../lib/i18n';
import { useLocale } from '../lib/use-locale';
import './sending-status.css';

export function SendingStatus({ startedAt, onVisible }: { startedAt: number; onVisible: () => void }) {
  useLocale();
  const deadline = startedAt + 5000;
  const [slow, setSlow] = useState(() => Date.now() >= deadline);
  useEffect(() => {
    setSlow(Date.now() >= deadline);
    const timer = window.setTimeout(() => setSlow(true), Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [deadline]);
  useLayoutEffect(() => { if (slow) onVisible(); }, [slow, onVisible]);
  return slow ? <div className="message-delivered message-sending-status" role="status">{t('仍在发送')}</div> : null;
}
