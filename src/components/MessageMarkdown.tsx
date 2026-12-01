import Markdown, { type Components } from 'react-markdown';
import { createContext, memo, useContext, useEffect, useMemo, useRef, type ReactNode } from 'react';
import remarkGfm from 'remark-gfm';
import { safeMessageImage, safeMessageLink } from '../lib/rich-text';
import { isMessageScreenshot } from '../lib/message-images';
import { AttachmentImage } from './AttachmentImage';
import { t } from '../lib/i18n';
import { useLocale } from '../lib/use-locale';

interface MarkdownNode { type: string; value?: string; children?: MarkdownNode[]; data?: Record<string, unknown> }
// Preserve mention styling without reparsing escaped Markdown or code as markup.
function remarkMentions() {
  return (tree: MarkdownNode) => {
    const visit = (node: MarkdownNode) => {
      if (!node.children || ['link', 'linkReference', 'code', 'inlineCode'].includes(node.type)) return;
      node.children = node.children.flatMap(child => {
        if (child.type !== 'text' || !child.value) { visit(child); return [child]; }
        const parts: MarkdownNode[] = []; let start = 0;
        for (const match of child.value.matchAll(/(?<![\p{L}\p{N}_@])@[\p{L}\p{N}_-]+/gu)) {
          if (match.index! > start) parts.push({ type: 'text', value: child.value.slice(start, match.index) });
          parts.push({ type: 'mention', data: { hName: 'span', hProperties: { className: 'mention-text' } }, children: [{ type: 'text', value: match[0] }] });
          start = match.index! + match[0].length;
        }
        if (!parts.length) return [child];
        if (start < child.value.length) parts.push({ type: 'text', value: child.value.slice(start) });
        return parts;
      });
    };
    visit(tree);
  };
}

const plugins = [remarkGfm, remarkMentions];
const transformUrl: NonNullable<React.ComponentProps<typeof Markdown>['urlTransform']> = (url, _key, node) =>
  (node.tagName === 'img' ? safeMessageImage(url) : safeMessageLink(url) || /^#user-content-fn(?:ref)?-[\w-]+$/.test(url)) ? url : undefined;
interface ImageActions { onImage: (url: string, name?: string) => void; onImageLoad?: () => void }
const ImageContext = createContext<ImageActions | null>(null);
function MarkdownImage({ url, name }: { url: string; name?: string }) {
  const actions = useContext(ImageContext);
  const label = name || t('聊天分享的图片.jpg');
  return <AttachmentImage className="shared-image" url={url} name={label}
    onOpen={() => actions?.onImage(url, label)} onSettled={actions?.onImageLoad} />;
}
function MarkdownScroll({ kind, children }: { kind: 'table' | 'code'; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const update = () => {
      element.dataset.scrollStart = String(element.scrollLeft > 1);
      element.dataset.scrollEnd = String(element.scrollLeft + element.clientWidth < element.scrollWidth - 1);
    };
    const observer = new ResizeObserver(update);
    observer.observe(element);
    if (element.firstElementChild) observer.observe(element.firstElementChild);
    element.addEventListener('scroll', update, { passive: true }); update();
    return () => { observer.disconnect(); element.removeEventListener('scroll', update); };
  }, []);
  return <div className={`markdown-frame markdown-${kind}-frame`}><div ref={ref} className={`markdown-scroll message-${kind}-scroll`}
    role="region" aria-label={t(kind === 'table' ? '表格' : '代码块')} tabIndex={0}>{children}</div></div>;
}
const components: Components = {
  a: ({ href, children, node }) => {
    if (node?.children.some(child => child.type === 'element' && child.tagName === 'img')) return <>{children}</>;
    if (href && isMessageScreenshot(href)) return <MarkdownImage url={href} name={t('浏览器截图')} />;
    return href ? <a href={href} target={href.startsWith('#') ? undefined : '_blank'} rel="noopener noreferrer">{children}</a> : <>{children}</>;
  },
  img: ({ src, alt }) => typeof src === 'string' && src ? <MarkdownImage url={src} name={alt} /> : <>{alt}</>,
  p: ({ children, node }) => {
    const media = (child: NonNullable<typeof node>['children'][number]) => child.type === 'element' &&
      (child.tagName === 'img' || child.tagName === 'a' && (isMessageScreenshot(String(child.properties.href ?? '')) || child.children.some(n => n.type === 'element' && n.tagName === 'img')));
    const imageOnly = node?.children.every(child => child.type === 'text' ? !child.value.trim() : media(child));
    if (imageOnly) return <div className="markdown-image-row">{children}</div>;
    // The shared image error/retry surface is a block, so avoid placing it in a p.
    return node?.children.some(media) ? <div className="markdown-media-paragraph">{children}</div> : <p>{children}</p>;
  },
  table: ({ children }) => <MarkdownScroll kind="table"><table>{children}</table></MarkdownScroll>,
  pre: ({ children }) => <MarkdownScroll kind="code"><pre>{children}</pre></MarkdownScroll>,
};
export const MessageMarkdown = memo(function MessageMarkdown({ text, onImage, onImageLoad }: { text: string } & ImageActions) {
  useLocale();
  const actions = useMemo(() => ({ onImage, onImageLoad }), [onImage, onImageLoad]);
  return <ImageContext.Provider value={actions}><div className="message-markdown"><Markdown remarkPlugins={plugins} skipHtml urlTransform={transformUrl} components={components}>{text}</Markdown></div></ImageContext.Provider>;
});
