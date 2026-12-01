import { t } from '../lib/i18n';
import { useLocale } from '../lib/use-locale';
import { useLayoutEffect, useRef, useState } from "react";
import { ImageBroken, ArrowClockwise } from "@phosphor-icons/react";
import "./attachment-image.css";

/** Keep failed attachments recoverable without rendering a broken-image icon. */
export function AttachmentImage({
  url,
  name,
  className = "",
  onOpen,
  onSettled,
}: {
  url: string;
  name: string;
  className?: string;
  onOpen: () => void;
  onSettled?: () => void;
}) {
  useLocale();
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const settledCallback = useRef(onSettled);
  settledCallback.current = onSettled;
  useLayoutEffect(() => {
    // The replacement has a different height; settle scroll after it is mounted.
    if (failedUrl === url) settledCallback.current?.();
  }, [failedUrl, url]);
  if (failedUrl === url) {
    return (
      <div className={`${className} image-unavailable`} role="group" aria-label={t("图片未能显示：{0}", { 0: name })}>
        <ImageBroken size={28} aria-hidden="true" />
        <span className="image-unavailable-name" title={name}>{name}</span>
        <span>{t("图片未能显示，请重试。")}</span>
        <button type="button" onClick={() => { setAttempt((value) => value + 1); setFailedUrl(null); }}>
          <ArrowClockwise size={15} aria-hidden="true" />{t("重试")}</button>
      </div>
    );
  }
  return (
    <button className={className} type="button" aria-label={t("放大聊天图片：{0}", { 0: name })} onClick={onOpen}>
      <img
        key={`${url}:${attempt}`}
        src={url}
        alt={name}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onLoad={onSettled}
        onError={() => setFailedUrl(url)}
      />
    </button>
  );
}
