import { RequestError } from "./ConnectionBanner";
import { DeliverableContent } from './DeliverableContent';
import { Skeleton } from "./Skeleton";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ArrowsOut, ArrowsIn, Code, DownloadSimple, FileText, FileCode, FileXls, FileZip, X } from '@phosphor-icons/react';
import type { AgentArtifact, ArtifactReference } from '../artifact-types';
import { request, userFacingError } from '../lib/client';
import { messageTextParts } from '../lib/rich-text';
import { t } from '../lib/i18n';
import { useMotionPresence } from '../lib/use-motion-presence';
import './artifact-preview.css';
const OpenArtifact = createContext<(artifact: ArtifactReference) => void>(() => {});
function Inline({ text }: { text: string }) {
  return <>{messageTextParts(text).map((p, i) => p.kind === 'strong' ? <strong key={i}>{p.text}</strong> : p.kind === 'code' ? <code key={i}>{p.text}</code> : p.kind === 'link' ? <a key={i} href={p.href} target="_blank" rel="noopener noreferrer">{p.text}</a> : <span key={i}>{p.text}</span>)}</>;
}
/** Render Markdown as React text nodes, never executable HTML. */
export function ArtifactDocument({ content, name }: { content: string; name: string }) {
  if (!/\.(?:md|markdown|txt)$/i.test(name)) return <pre className="artifact-source"><code>{content}</code></pre>;
  const lines = content.split('\n'), blocks: ReactNode[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i], key = i;
    if (!line.trim()) continue;
    if (/^```/.test(line)) {
      const code: string[] = []; while (++i < lines.length && !/^```/.test(lines[i])) code.push(lines[i]);
      blocks.push(<pre key={key}><code>{code.join('\n')}</code></pre>); continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) { const Tag = `h${heading[1].length}` as 'h1'; blocks.push(<Tag key={key}><Inline text={heading[2]} /></Tag>); continue; }
    if (line.includes('|') && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1] ?? '')) {
      const cells = (row: string) => row.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
      const head = cells(line), rows: string[][] = []; i++;
      while (i + 1 < lines.length && lines[i + 1].includes('|') && lines[i + 1].trim()) rows.push(cells(lines[++i]));
      blocks.push(<div className="artifact-table" key={key}><table><thead><tr>{head.map((c,j) => <th key={j}><Inline text={c} /></th>)}</tr></thead><tbody>{rows.map((row,j) => <tr key={j}>{row.map((c,k) => <td key={k}><Inline text={c} /></td>)}</tr>)}</tbody></table></div>); continue;
    }
    if (/^\s*(?:[-*]|\d+[.)])\s/.test(line)) {
      const ordered = /^\s*\d/.test(line), items: string[] = [line.replace(/^\s*(?:[-*]|\d+[.)])\s+/, '')];
      while (i + 1 < lines.length && /^\s*(?:[-*]|\d+[.)])\s/.test(lines[i+1])) items.push(lines[++i].replace(/^\s*(?:[-*]|\d+[.)])\s+/, ''));
      const List = ordered ? 'ol' : 'ul'; blocks.push(<List key={key}>{items.map((item,j) => <li key={j}><Inline text={item} /></li>)}</List>); continue;
    }
    blocks.push(<p key={key}><Inline text={line} /></p>);
  }
  return <div className="artifact-markdown">{blocks}</div>;
}
function FileIcon({ kind }: { kind?: ArtifactReference['kind'] }) {
  const Icon = kind === 'spreadsheet' ? FileXls : kind === 'archive' ? FileZip : kind === 'code' ? FileCode : FileText;
  return <Icon size={26} weight="light" />;
}
export function ArtifactCard({ artifact }: { artifact: ArtifactReference }) {
  const open = useContext(OpenArtifact);
  return <button className="artifact-card" onClick={event => { event.currentTarget.focus({ preventScroll: true }); open(artifact); }} aria-label={t('打开文件：{0}', { 0: artifact.title })}>
    <div className="artifact-card-page" aria-hidden="true" inert><DeliverableContent file={artifact} content={artifact.preview} compact fallback={<ArtifactDocument content={artifact.preview} name={artifact.name} />} /></div>
    <div className="artifact-card-caption"><FileIcon kind={artifact.kind} /><span><strong>{artifact.title}</strong><small>{artifact.name.split('.').at(-1)?.toUpperCase()} · {t('已完成')}</small></span></div>
  </button>;
}
export function ArtifactPreviewProvider({ viewerId, children }: { viewerId: string; children: ReactNode }) {
  const [selected, setSelected] = useState<ArtifactReference | null>(null), [artifact, setArtifact] = useState<AgentArtifact | null>(null);
  const [opened, setOpened] = useState(false), [resizing, setResizing] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const presence = useMotionPresence(opened, panel, '--panel-close-dur');
  const [error, setError] = useState(''), [source, setSource] = useState(false), [full, setFull] = useState(false), [width, setWidth] = useState(50), [reload, setReload] = useState(0);
  const [mobile, setMobile] = useState(() => window.matchMedia('(max-width: 900px)').matches);
  const previousFocus = useRef<HTMLElement | null>(null), closeRef = useRef<HTMLButtonElement>(null);
  function close() { setOpened(false); setResizing(false); }
  const open = useCallback((value: ArtifactReference) => {
    if (!panel.current?.contains(document.activeElement)) previousFocus.current = document.activeElement as HTMLElement;
    setSource(false); setFull(false); setSelected(value); setOpened(true);
    // Selecting the already-open file still moves keyboard control into its panel.
    closeRef.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    const query = window.matchMedia('(max-width: 900px)');
    const update = () => setMobile(query.matches); query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  useEffect(() => {
    if (!opened || !(mobile || full)) return;
    const shell = document.querySelector<HTMLElement>('.app-shell');
    if (!shell) return;
    const previous = shell.inert; shell.inert = true;
    return () => { shell.inert = previous; };
  }, [opened, mobile, full]);
  useEffect(() => {
    if (!selected || !opened) return;
    let cancelled = false; setArtifact(null); setError(''); setSource(false);
    request<AgentArtifact>(`/agents/${encodeURIComponent(selected.agentId)}/artifacts/${encodeURIComponent(selected.id)}?actorId=${encodeURIComponent(viewerId)}`)
      .then(value => { if (!cancelled) setArtifact(value); }).catch(cause => { if (!cancelled) setError(userFacingError(cause, '文件暂时打不开，请重试。')); });
    closeRef.current?.focus({ preventScroll: true });
    return () => { cancelled = true; };
  }, [selected, opened, viewerId, reload]);
  useLayoutEffect(() => {
    document.body.classList.toggle('artifact-present', presence.mounted);
    document.body.classList.toggle('artifact-open', presence.entered);
    document.body.classList.toggle('artifact-resizing', resizing);
    if (presence.mounted) document.body.style.setProperty('--artifact-width', `${full ? 100 : width}vw`);
    else document.body.style.removeProperty('--artifact-width');
  }, [presence.mounted, presence.entered, width, full, resizing]);
  useEffect(() => () => {
    document.body.classList.remove('artifact-present', 'artifact-open', 'artifact-resizing');
    document.body.style.removeProperty('--artifact-width');
  }, []);
  useEffect(() => {
    if (!opened) {
      previousFocus.current?.focus({ preventScroll: true });
      return;
    }
    if (mobile || full) return;
    const hiddenPanels = [...document.querySelectorAll<HTMLElement>('.conversation-sidebar, .details-panel, .agent-details-panel')];
    const previous = hiddenPanels.map(element => element.inert);
    hiddenPanels.forEach(element => { element.inert = true; });
    return () => hiddenPanels.forEach((element, index) => { element.inert = previous[index]; });
  }, [opened, mobile, full]);
  function download() {
    if (!artifact) return;
    const url = `/api/agents/${encodeURIComponent(artifact.agentId)}/artifacts/${encodeURIComponent(artifact.id)}/download?actorId=${encodeURIComponent(viewerId)}`;
    const a = document.createElement('a'); a.href = url; a.download = artifact.name; a.click();
  }
  return <OpenArtifact.Provider value={open}>{children}{selected && presence.mounted && createPortal(
    <div ref={panel} className="artifact-panel-frame" data-open={presence.entered} inert={!opened} aria-hidden={!opened || undefined}>
    <aside className={`artifact-panel t-panel-slide${full ? ' artifact-full' : ''}`} data-open={presence.entered} role="dialog" aria-modal={mobile || full || undefined} aria-label={selected.title} onKeyDown={e => {
      if (e.key === 'Escape') { e.stopPropagation(); close(); }
      if (e.key === 'Tab' && (mobile || full)) {
        const controls = [...e.currentTarget.querySelectorAll<HTMLElement>('button:not([disabled]):not([tabindex="-1"]), a[href], summary, [tabindex="0"]')].filter(el => el.getClientRects().length);
        const first = controls[0], last = controls.at(-1);
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
      }
    }}>
      {!full && <div className="artifact-resizer" role="separator" aria-label={t('调整面板大小')} aria-orientation="vertical" tabIndex={0} aria-valuemin={32} aria-valuemax={75} aria-valuenow={width} onKeyDown={e => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) { e.preventDefault(); setWidth(w => e.key === 'Home' ? 32 : e.key === 'End' ? 75 : Math.max(32, Math.min(75, w + (e.key === 'ArrowLeft' ? 2 : -2)))); } }} onPointerDown={e => { e.preventDefault(); setResizing(true); e.currentTarget.setPointerCapture(e.pointerId); }} onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) setWidth(Math.max(32, Math.min(75, (1 - e.clientX / window.innerWidth) * 100))); }} onPointerUp={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId); setResizing(false); }} onLostPointerCapture={() => setResizing(false)} />}
      <header><FileText size={18} /><span title={selected.name}>{selected.name}</span><div className="artifact-toolbar">
        <button aria-label={source ? t('阅读预览') : t('查看源码')} title={source ? t('阅读预览') : t('查看源码')} aria-pressed={source} onClick={() => setSource(!source)}><Code size={18} /></button>
        <button aria-label={t('下载文件')} title={t('下载文件')} disabled={!artifact} onClick={download}><DownloadSimple size={18} /></button>
        <button className="artifact-expand" aria-label={full ? t('退出全屏') : t('全屏')} title={full ? t('退出全屏') : t('全屏')} onClick={() => setFull(!full)}>{full ? <ArrowsIn size={18} /> : <ArrowsOut size={18} />}</button>
        <button ref={closeRef} aria-label={t('关闭文件')} title={t('关闭文件')} onClick={close}><X size={18} /></button>
      </div></header>
      <div className="artifact-scroll">{error ? <RequestError className="artifact-state" message={error}><button onClick={() => setReload(n => n + 1)}>{t('重试')}</button></RequestError> : <Skeleton active={!artifact}><article>{source ? <pre className="artifact-source"><code>{artifact?.content ?? selected.preview}</code></pre> : <DeliverableContent key={selected.id} file={artifact ?? selected} content={artifact?.content ?? selected.preview} fallback={<ArtifactDocument content={artifact?.content ?? selected.preview} name={artifact?.name ?? selected.name} />} />}</article></Skeleton>}</div>
    </aside></div>, document.body)}</OpenArtifact.Provider>;
}
