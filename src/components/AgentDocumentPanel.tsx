import { RequestError } from "./ConnectionBanner";
import { Skeleton } from "./Skeleton";
import { FilledSelect } from './FilledSelect';
import { t, getLocale } from '../lib/i18n';
import { useLocale, tr } from '../lib/use-locale';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ArrowClockwise, FileText } from '@phosphor-icons/react';
import { request, userFacingError } from '../lib/client';
import './agent-document-panel.css';

interface DocumentSummary {
  documentId: string;
  filename: string;
  format: string;
  status: 'pending' | 'processing' | 'ready' | 'failed';
  conversationId: string;
  chunkCount?: number;
  pageCount?: number | null;
  ocrEnabled?: boolean;
  error?: string;
  sheets?: { name: string; rows: number; columns: number }[];
}
interface DocumentChunk {
  index: number;
  text: string;
  label: string;
  locator: { ref?: string; offset?: number; provenance?: { page: number }[] };
}
interface DocumentContent extends DocumentSummary { chunks?: DocumentChunk[]; nextChunk?: number | null }
interface Cell { address: string; value: unknown; formula: string | null; cachedValue: unknown }
interface Cells { cells: Cell[]; range: string; sheet: string }
const statuses = { pending: '等待解析', processing: '正在解析', ready: '已解析', failed: '解析失败' };
function displayValue(value: unknown) { return value === null || value === undefined ? '—' : typeof value === 'string' ? value : JSON.stringify(value); }
function location(chunk: DocumentChunk, format: string) {
  const pages = [...new Set(chunk.locator.provenance?.map(item => item.page) ?? [])];
  return pages.length ? `${format === 'pptx' ? t("幻灯片") : t("页")} ${pages.join(getLocale() === 'en' ? ', ' : '、')}` : t("元素 {0}", { 0: chunk.locator.ref || chunk.index + 1 });
}

/** Owner-scoped views of real persisted parsing jobs. Existing chat upload remains the entry point. */
export function AgentDocumentPanel(props: { agentId: string; viewerId: string; hideWhenEmpty?: boolean }) {
  useLocale();
  return <AgentDocumentPanelContent key={`${props.viewerId}:${props.agentId}`} {...props} />;
}
function AgentDocumentPanelContent({ agentId, viewerId, hideWhenEmpty }: { agentId: string; viewerId: string; hideWhenEmpty?: boolean }) {
  useLocale();
  const headingId = useId();
  const scope = `${viewerId}:${agentId}`;
  const currentScope = useRef(scope); currentScope.current = scope;
  const alive = useRef(true);
  const requestId = useRef(0);
  const listRequestId = useRef(0);
  const [platform, setPlatform] = useState<{ enabled: boolean; reason?: string } | null>(null);
  const [listing, setListing] = useState<{ scope: string; documents: DocumentSummary[] } | null>(null);
  const [selection, setSelection] = useState<{ scope: string; document: DocumentSummary } | null>(null);
  const [content, setContent] = useState<{ key: string; result: DocumentContent } | null>(null);
  const [sheet, setSheet] = useState('');
  const [range, setRange] = useState('A1:J20');
  const [cells, setCells] = useState<{ key: string; result: Cells } | null>(null);
  const [error, setError] = useState<{ scope: string; message: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState<string | null>(null);
  const initialLoading = (!listing || listing.scope !== scope) && error?.scope !== scope;
  const documents: DocumentSummary[] = listing?.scope === scope ? listing.documents : initialLoading
    ? Array.from({ length: 3 }, (_, i) => ({ documentId: `skeleton-${i}`, filename: '文档名称.pdf', format: 'pdf', status: 'ready', conversationId: '', pageCount: 1 })) : [];
  const selected = selection?.scope === scope ? selection.document : null;
  const selectedKey = selected ? `${scope}:${selected.documentId}` : '';
  const contentData = content?.key === selectedKey ? content.result : null;
  const currentCells = cells?.key === selectedKey ? cells.result : null;
  const isBusy = busy === scope;
  const isRefreshing = refreshing === scope;
  const currentContent: DocumentContent | null = contentData ?? (isBusy && selected ? {
    ...selected, chunks: Array.from({ length: 3 }, (_, index) => ({ index, text: '文档正文内容\n文档正文内容\n文档正文内容', label: '', locator: {} })),
  } : null);
  const base = `/agents/${encodeURIComponent(agentId)}/documents`;
  const viewer = `actorId=${encodeURIComponent(viewerId)}`;
  const valid = useCallback(() => alive.current && currentScope.current === scope, [scope]);

  useEffect(() => { alive.current = true; return () => { alive.current = false; requestId.current++; }; }, []);
  const refresh = useCallback(async () => {
    const generation = ++listRequestId.current;
    setRefreshing(scope);
    try {
      const availability = await request<{ enabled: boolean; reason?: string }>(`/agent-platform/status?${viewer}`);
      if (!valid() || generation !== listRequestId.current) return;
      setPlatform(availability);
      if (!availability.enabled) {
        setListing({ scope, documents: [] }); setError(null); setSelection(null);
        return;
      }
      const result = await request<{ documents: DocumentSummary[] }>(`${base}?${viewer}`);
      if (!valid() || generation !== listRequestId.current) return;
      setListing({ scope, documents: result.documents });
      setError(null);
      setSelection(previous => previous?.scope === scope && !result.documents.some(item => item.documentId === previous.document.documentId) ? null : previous);
    } catch (cause) { if (valid() && generation === listRequestId.current) setError({ scope, message: userFacingError(cause, t("文档列表暂时打不开，请稍后重试。")) }); }
    finally { if (valid() && generation === listRequestId.current) setRefreshing(null); }
  }, [base, scope, valid, viewer]);
  useEffect(() => { void refresh(); }, [refresh]);
  const pending = documents.some(item => item.status === 'pending' || item.status === 'processing');
  useEffect(() => {
    if (!pending) return;
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') void refresh(); }, 5000);
    return () => window.clearInterval(timer);
  }, [pending, refresh]);

  async function openDocument(document: DocumentSummary, startChunk = 0) {
    const generation = ++requestId.current;
    const key = `${scope}:${document.documentId}`;
    setSelection({ scope, document }); setBusy(scope); setError(null);
    if (selected?.documentId !== document.documentId) { setCells(null); setContent(null); }
    if (selected?.documentId !== document.documentId) setSheet(document.sheets?.[0]?.name ?? '');
    try {
      const result = await request<DocumentContent>(`${base}/${encodeURIComponent(document.documentId)}?${viewer}&conversationId=${encodeURIComponent(document.conversationId)}&startChunk=${startChunk}&limit=3`);
      if (!valid() || generation !== requestId.current) return;
      setContent({ key, result });
      setSheet(previous => result.sheets?.some(item => item.name === previous) ? previous : (result.sheets?.[0]?.name ?? ''));
    } catch (cause) { if (valid() && generation === requestId.current) setError({ scope, message: userFacingError(cause, t("文档暂时打不开，请稍后重试。")) }); }
    finally { if (valid() && generation === requestId.current) setBusy(null); }
  }
  async function readCells() {
    if (!selected || !sheet || isBusy) return;
    const generation = ++requestId.current;
    setBusy(scope); setError(null);
    try {
      const result = await request<Cells>(`${base}/${encodeURIComponent(selected.documentId)}/spreadsheet?${viewer}&conversationId=${encodeURIComponent(selected.conversationId)}&sheet=${encodeURIComponent(sheet)}&range=${encodeURIComponent(range)}`);
      if (valid() && generation === requestId.current) setCells({ key: selectedKey, result });
    } catch (cause) { if (valid() && generation === requestId.current) setError({ scope, message: userFacingError(cause, t("单元格暂时无法读取，请检查范围后重试。")) }); }
    finally { if (valid() && generation === requestId.current) setBusy(null); }
  }
  const start = currentContent?.chunks?.[0]?.index ?? 0;

  if (hideWhenEmpty && !listing?.documents.length && !error) return null;
  return <section className="agent-document-panel" aria-labelledby={headingId}>
    <div className="agent-detail-section-heading">
      <h3 id={headingId}>{t("文档阅读")}</h3>
      <button type="button" className="agent-detail-icon" aria-label={t("刷新文档")} disabled={isRefreshing} onClick={() => void refresh()}><ArrowClockwise size={16} /></button>
    </div>
    {error?.scope === scope && <RequestError as="p" className="agent-detail-error" message={t(error.message)} />}
    <Skeleton active={initialLoading}>
    {platform?.enabled === false ? <div className="agent-tools-empty"><FileText size={22} aria-hidden="true" /><p>{t("文档阅读尚未启用")}</p><span>{t(platform.reason || "") || t("启用后，可在这里查看伙伴为你解析的文件。")}</span></div> : documents.length === 0 ?
      <div className="agent-tools-empty"><FileText size={22} aria-hidden="true" /><p>{t("还没有解析过的文档")}</p><span>{t("在私聊中上传 PDF 或 Office 文件，请伙伴帮你阅读。")}</span></div> :
      <ul className="agent-document-list">{documents.map(item => <li key={item.documentId}>
        <button type="button" className={selected?.documentId === item.documentId ? 'is-selected' : ''} onClick={() => void openDocument(item)} aria-pressed={selected?.documentId === item.documentId}>
          <FileText size={18} aria-hidden="true" /><span><strong>{item.filename}</strong><small>{t(statuses[item.status])}{item.pageCount ? ` · ${item.pageCount} ${item.format === 'pptx' ? t("页幻灯片") : t("页")}` : ''}</small></span>
        </button>
      </li>)}</ul>}
    </Skeleton>
    {selected && <div className="agent-document-reader" aria-busy={isBusy}>
      <div className="agent-document-reader-title"><strong>{selected.filename}</strong><button type="button" className="agent-detail-button" onClick={() => { requestId.current++; setSelection(null); setBusy(null); }}>{t("收起")}</button></div>
      {currentContent && <Skeleton active={isBusy && !contentData}>
        <p className="agent-document-meta">{t(statuses[currentContent.status])}{currentContent.status === 'ready' && currentContent.format === 'pdf' ? (currentContent.ocrEnabled ? t(" · 已启用文字识别") : t(" · 使用原文文字层")) : ''}</p>
        {currentContent.error && <RequestError as="p" className="agent-detail-error" message={currentContent.error} />}
        {(currentContent.status === 'pending' || currentContent.status === 'processing') && <button type="button" className="agent-detail-button" disabled={isBusy} onClick={() => void openDocument(selected)}>{t("查看解析进度")}</button>}
        {currentContent.chunks?.map(chunk => <article className="agent-document-chunk" key={chunk.index}><small>{tr("{0} · 段落 {1}", { 0: location(chunk, currentContent.format), 1: chunk.index + 1 })}</small><pre tabIndex={0}>{chunk.text}</pre></article>)}
        {currentContent.status === 'ready' && !currentContent.chunks?.length && <p className="agent-detail-description">{t("未提取到可读正文。扫描 PDF 可请伙伴启用文字识别重新解析。")}</p>}
        {(currentContent.chunkCount ?? 0) > 3 && <div className="agent-document-pagination">
          <button type="button" className="agent-detail-button" disabled={isBusy || start === 0} onClick={() => void openDocument(selected, Math.max(0, start - 3))}>{t("上一组")}</button>
          <span>{start + 1}–{Math.min(start + 3, currentContent.chunkCount ?? 0)} / {currentContent.chunkCount}</span>
          <button type="button" className="agent-detail-button" disabled={isBusy || currentContent.nextChunk == null} onClick={() => void openDocument(selected, currentContent.nextChunk ?? 0)}>{t("下一组")}</button>
        </div>}
        {!!currentContent.sheets?.length && <div className="agent-document-sheet">
          <form onSubmit={event => { event.preventDefault(); void readCells(); }}>
            <label>{t("工作表")}<FilledSelect aria-label={t("工作表")} value={sheet} onChange={setSheet} options={currentContent.sheets.map(item => ({ value: item.name, label: item.name }))} /></label>
            <label>{t("单元格范围")}<input value={range} maxLength={30} onChange={event => setRange(event.target.value)} placeholder="A1:D20" /></label>
            <button type="submit" className="agent-detail-button" disabled={isBusy || !sheet}>{t("读取单元格")}</button>
          </form>
          <p className="agent-detail-description">{t("每次最多 200 格。公式缓存可能缺失或过期，不会重新计算公式。")}</p>
          {currentCells && <div className="agent-document-table" tabIndex={0} role="region" aria-label={t("{0} {1} 单元格", { 0: currentCells.sheet, 1: currentCells.range })}><table>
            <caption>{tr("{0} · {1}（省略空白单元格）", { 0: currentCells.sheet, 1: currentCells.range })}</caption><thead><tr><th>{t("位置")}</th><th>{t("保存值")}</th><th>{t("公式")}</th><th>{t("缓存值")}</th></tr></thead>
            <tbody>{currentCells.cells.map(cell => <tr key={cell.address}><th scope="row">{cell.address}</th><td>{displayValue(cell.value)}</td><td><code>{cell.formula || '—'}</code></td><td>{displayValue(cell.cachedValue)}</td></tr>)}</tbody>
          </table>{currentCells.cells.length === 0 && <p>{t("这个范围没有已保存的值。")}</p>}</div>}
        </div>}
      </Skeleton>}
    </div>}
  </section>;
}
