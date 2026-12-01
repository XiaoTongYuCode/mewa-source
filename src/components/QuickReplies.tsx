import { RequestError } from "./ConnectionBanner";
import { useRef, useState } from 'react';
import type { Message } from '../types';
import { t } from '../lib/i18n';
import { userFacingError } from '../lib/client';

export function QuickReplies({ message, answered, disabled, send }: {
  message: Message; answered: boolean; disabled: boolean;
  send: (option: string, index: number) => Promise<unknown>;
}) {
  const lock = useRef(false);
  const [pending, setPending] = useState<number | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [error, setError] = useState('');
  async function choose(option: string, index: number) {
    if (lock.current || answered || disabled || selected !== null) return;
    lock.current = true; setPending(index); setError('');
    try { await send(option, index); setSelected(index); }
    catch (cause) { setError(userFacingError(cause, t('发送失败，内容已保留，请重试'))); }
    finally { lock.current = false; setPending(null); }
  }
  return <div className="reply-options" role="group" aria-label={t('快速回答')}>
    {message.replyOptions?.options.map((option, index) => <button key={option} type="button"
      disabled={disabled || answered || pending !== null || selected !== null}
      aria-busy={pending === index} aria-pressed={selected === index}
      onClick={() => void choose(option, index)}>{option}</button>)}
    {error && <RequestError as="p" message={error} />}
  </div>;
}
