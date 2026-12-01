import { ArtifactCard } from "./ArtifactPreview";
import { t } from '../lib/i18n';
import { useLocale } from '../lib/use-locale';
import { useMemo, type ReactNode } from "react";
import { ArrowDown, ArrowUpRight, Files } from "@phosphor-icons/react";
import type { Message } from "../types";
import { messageLinkPreviews } from "../lib/rich-text";
import { messageParagraphs } from "../lib/message-paragraphs";
import { MessageBillingNotice } from "./MessageBillingNotice";
import { ReplyBubble } from './ReplyBubble';
import { AttachmentImage } from "./AttachmentImage";
import { WebsiteIcon } from "./WebsiteIcon";
import { MessageMarkdown } from './MessageMarkdown';
import "./message-content.css";

interface MessageContentProps {
  message: Message;
  loading?: boolean;
  morphReply?: boolean;
  motionEnabled?: boolean;
  splitParagraphs?: boolean;
  paragraphLimit?: number;
  animateParagraphs?: boolean;
  children?: ReactNode;
  replyOptions?: ReactNode;
  reactions?: ReactNode;
  onImage: (url: string, name?: string) => void;
  onImageLoad: () => void;
}

export function MessageContent({ message, loading = false, morphReply = false, motionEnabled = true, splitParagraphs = false, paragraphLimit = Infinity, animateParagraphs = false, children, replyOptions, reactions, onImage, onImageLoad }: MessageContentProps) {
  useLocale();
  const attachment = message.deletedAt ? undefined : message.attachment;
  const links = useMemo(() => message.deletedAt ? [] : messageLinkPreviews(message.text), [message.deletedAt, message.text]);
  const billingNotice = !message.deletedAt && message.billingNotice?.type === "credit_insufficient" ? message.billingNotice : undefined;
  const paragraphs = message.deletedAt ? [""] : billingNotice ? [] : splitParagraphs ? messageParagraphs(message.text) : [message.text];
  if (!paragraphs.length && children) paragraphs.push("");
  const sticker = !message.deletedAt && !attachment && !children && message.text.length <= 32 && /\p{Extended_Pictographic}/u.test(message.text) && /^[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D\s]+$/u.test(message.text);
  const pieces: { key: string; className?: string; content: ReactNode; animate?: boolean }[] = [];
  if (loading) pieces.push({ key: 'loading', className: 'text-bubble', content: null });
  else {
    if (attachment) pieces.push({ key: 'attachment', className: attachment.type === 'image' ? 'image-bubble' : 'file-bubble', content:
      attachment.type === 'image' ? <AttachmentImage className="shared-image" url={attachment.url} name={attachment.name}
        onOpen={() => onImage(attachment.url, attachment.name)} onSettled={onImageLoad} /> :
      <a className="file-attachment" href={attachment.url} download={attachment.name} aria-label={t("下载文件：{0}", { 0: attachment.name })}>
        <Files size={28} /><span><strong>{attachment.name}</strong><small>{attachment.size || t("下载文件")}</small></span><ArrowDown size={19} />
      </a> });
    if (!message.deletedAt && message.attachmentRemoved) pieces.push({ key: 'removed', className: 'file-bubble removed-attachment', content: <>
      <Files size={24} aria-hidden="true" /><span><strong>{message.attachmentRemoved.name}</strong><small>{t("附件已清理")}</small></span>
    </> });
    if (message.text || message.deletedAt || children) paragraphs.slice(0, paragraphLimit).forEach((paragraph, index) => pieces.push({
      key: `text-${index}`, className: `text-bubble${sticker ? ' emoji-sticker' : ''}`, animate: animateParagraphs,
      content: <>{index === 0 && children}
        {message.deletedAt ? <p className="deleted-message">{t("消息已删除")}</p> : paragraph && <MessageMarkdown text={paragraph} onImage={onImage} onImageLoad={onImageLoad} />}
        {!message.deletedAt && index === paragraphs.length - 1 && replyOptions}
      </>,
    }));
    if (billingNotice) pieces.push({ key: 'billing-notice', className: 'text-bubble message-billing-notice', content:
      <MessageBillingNotice notice={billingNotice} conversationId={message.conversationId} /> });
    if (!message.deletedAt && paragraphLimit >= paragraphs.length) for (const artifact of message.artifacts ?? [])
      pieces.push({ key: `artifact-${artifact.id}`, content: <ArtifactCard artifact={artifact} /> });
    if (paragraphLimit >= paragraphs.length) for (const link of links) pieces.push({ key: link.href, content:
      <a className="message-bubble link-preview" href={link.href} target="_blank" rel="noreferrer noopener" aria-label={t("在新标签页打开：{0}", { 0: link.title })}>
        <WebsiteIcon className="link-preview-icon" website={link.href} label={link.title} />
        <span className="link-preview-copy"><strong>{link.title}</strong><small>{link.domain}</small></span>
        <ArrowUpRight className="link-preview-arrow" size={17} aria-hidden="true" />
      </a> });
  }
  return <div className="message-content">
    {pieces.map((piece, index) => <div className="message-piece" key={morphReply && index === 0 ? 'reply-first' : piece.key}>
      {morphReply && index === 0 ?
      <ReplyBubble loading={loading} hasContent={!!(message.text || attachment || message.artifacts?.length || billingNotice)} motionEnabled={motionEnabled} className={piece.className ?? 'artifact-bubble'}
        animate={animateParagraphs} contentKey={JSON.stringify([piece.key, message.text, message.attachment, message.attachmentRemoved, message.replyOptions, message.billingNotice, message.deletedAt])}
        onResize={onImageLoad}>{piece.content}</ReplyBubble> : piece.className ?
      <div onAnimationEnd={event => { if (event.animationName === 'message-float-in') event.currentTarget.classList.remove('bubble-arriving'); }}
        className={`message-bubble ${piece.className}${piece.animate ? ' bubble-arriving' : ''}`}>{piece.content}</div> :
      piece.content}
      {index === pieces.length - 1 && !loading && !message.deletedAt && reactions}
    </div>)}
  </div>;
}
