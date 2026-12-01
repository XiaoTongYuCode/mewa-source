import { RequestError } from "./ConnectionBanner";
import { Skeleton } from "./Skeleton";
import { t } from '../lib/i18n';
import { useLocale } from '../lib/use-locale';
import { useEffect, useId, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpRight, Browser, Hand, Play, X } from '@phosphor-icons/react';
import { request, userFacingError } from '../lib/client';
import './agent-browser-panel.css';

interface BrowserSession { id: string; agentId: string; status: string; url: string; paused: boolean; persist: boolean; activeHere: boolean; humanControl?: boolean }
interface BrowserList { enabled: boolean; sessions: BrowserSession[]; humanControl?: boolean }
interface PanelState extends BrowserList { scope: string; error: string; loaded: boolean }
interface Screenshot { scope: string; sessionId: string; url: string }
export interface AgentBrowserPanelProps { agentId: string; viewerId: string; readOnly?: boolean; hideWhenEmpty?: boolean }
const ROOT = '/agent-platform/browser';

export function AgentBrowserPanel({ agentId, viewerId, readOnly = false, hideWhenEmpty = false }: AgentBrowserPanelProps) {
  useLocale();
  const headingId = useId(); const scope = `${viewerId}:${agentId}`;
  const currentScope = useRef(scope); currentScope.current = scope;
  const live = useRef(false); const pending = useRef(false); const refreshRef = useRef<() => Promise<void>>(async () => {});
  const mutationVersion = useRef(0);
  const [state, setState] = useState<PanelState>({ scope, enabled: false, sessions: [], error: '', loaded: false });
  const [screenshot, setScreenshot] = useState<Screenshot | null>(null);
  const [visible, setVisible] = useState(() => !document.hidden);
  const [busyScope, setBusyScope] = useState<string | null>(null);
  const [text, setText] = useState(''); const [hideText, setHideText] = useState(true); const [url, setUrl] = useState('');
  const [imageRevision, setImageRevision] = useState(0);
  const data = state.scope === scope ? state : null;
  const session = data?.sessions.find(item => item.status === 'active' && item.activeHere);
  const image = screenshot?.scope === scope && screenshot.sessionId === session?.id ? screenshot.url : null;
  const busy = busyScope === scope; const supportsControl = session?.humanControl !== false; const canControl = !!session && supportsControl && session.paused && !readOnly && !busy;
  const ownerQuery = `actorId=${encodeURIComponent(viewerId)}`;
  const screenshotPath = session ? `/api${ROOT}/${encodeURIComponent(session.id)}/screenshot?${ownerQuery}` : '';

  useEffect(() => {
    live.current = true;
    const visibility = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', visibility);
    return () => { live.current = false; document.removeEventListener('visibilitychange', visibility); };
  }, []);

  useEffect(() => {
    let disposed = false; let timer: ReturnType<typeof setTimeout> | undefined; let refreshing = false;
    setState({ scope, enabled: false, sessions: [], error: '', loaded: false }); setText(''); setUrl(''); setBusyScope(null); pending.current = false;
    async function refresh() {
      if (disposed || refreshing || document.hidden) return; refreshing = true;
      const version = mutationVersion.current;
      try {
        const platform = await request<{ enabled: boolean }>(`/agent-platform/status?${ownerQuery}`);
        if (disposed || currentScope.current !== scope) return;
        const result: BrowserList = platform.enabled ? await request<BrowserList>(`${ROOT}?${ownerQuery}`) : { enabled: false, sessions: [] };
        if (!disposed && currentScope.current === scope && version === mutationVersion.current) setState(previous => ({ scope, enabled: result.enabled, humanControl: result.humanControl, sessions: result.sessions.filter(item => item.agentId === agentId), error: previous.scope === scope ? previous.error : '', loaded: true }));
      } catch (cause) {
        if (!disposed && currentScope.current === scope) setState(previous => ({ ...(previous.scope === scope ? previous : { scope, enabled: false, sessions: [] }), loaded: true, error: userFacingError(cause, t("浏览器状态暂时无法读取。")) }));
      } finally { refreshing = false; }
    }
    refreshRef.current = refresh;
    async function poll() { await refresh(); if (!disposed) timer = setTimeout(() => void poll(), 5000); }
    void poll();
    return () => { disposed = true; clearTimeout(timer); };
  }, [scope, agentId, ownerQuery]);

  useEffect(() => { if (visible) void refreshRef.current(); }, [visible]);

  useEffect(() => {
    if (!session || !visible) return;
    let disposed = false; let timer: ReturnType<typeof setTimeout> | undefined; let objectUrl: string | undefined;
    const controller = new AbortController(); const sessionId = session.id;
    async function poll() {
      try {
        const response = await fetch(screenshotPath, { credentials: 'same-origin', signal: controller.signal, cache: 'no-store' });
        if (response.ok && response.headers.get('content-type')?.startsWith('image/png')) {
          const blob = await response.blob();
          if (!disposed && currentScope.current === scope) {
            const next = URL.createObjectURL(blob); const previous = objectUrl; objectUrl = next;
            setScreenshot({ scope, sessionId, url: next }); if (previous) URL.revokeObjectURL(previous);
          }
        }
      } catch { /* A busy, closed, or cancelled browser keeps the last preview until the next state refresh. */ }
      if (!disposed && !document.hidden) timer = setTimeout(() => void poll(), 2000);
    }
    void poll();
    return () => { disposed = true; controller.abort(); clearTimeout(timer); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [scope, session?.id, visible, screenshotPath, imageRevision]);

  async function act(action: string, fields: Record<string, unknown> = {}) {
    if (!session || readOnly || pending.current) return;
    const sessionId = session.id; pending.current = true; setBusyScope(scope);
    setState(previous => previous.scope === scope ? { ...previous, error: '' } : previous);
    try {
      const result = await request<{ paused?: boolean; persist?: boolean; closed?: boolean; url?: string }>(`${ROOT}/${encodeURIComponent(sessionId)}/actions?${ownerQuery}`, { action, ...fields });
      if (!live.current || currentScope.current !== scope) return;
      mutationVersion.current++;
      setState(previous => previous.scope === scope ? { ...previous, sessions: previous.sessions.map(item => item.id !== sessionId ? item : { ...item,
        ...(typeof result.paused === 'boolean' ? { paused: result.paused } : {}), ...(typeof result.persist === 'boolean' ? { persist: result.persist } : {}),
        ...(result.closed ? { status: 'closed', activeHere: false } : {}), ...(result.url ? { url: result.url } : {}),
      }) } : previous);
      if (action === 'type') setText('');
      await refreshRef.current(); if (currentScope.current === scope) setImageRevision(revision => revision + 1);
    } catch (cause) {
      if (live.current && currentScope.current === scope) setState(previous => previous.scope === scope ? { ...previous, error: userFacingError(cause, t("浏览器操作未完成。")) } : previous);
    } finally {
      if (live.current && currentScope.current === scope) { pending.current = false; setBusyScope(null); }
    }
  }

  if (hideWhenEmpty && !data?.sessions.some(item => item.status === 'active') && !data?.error) return null;
  const initialLoading = !data?.loaded;
  const displaySession = session ?? (initialLoading ? { url: 'https://example.com', paused: false, persist: false } : null);
  return <section className="agent-browser-panel" aria-labelledby={headingId}>
    <div className="agent-detail-section-heading"><h3 id={headingId}>{t("浏览器")}</h3>{session && <span className="agent-detail-count">{session.paused ? t("你正在接管") : t("伙伴正在使用")}</span>}</div>
    {data?.error && <RequestError as="p" className="agent-detail-error" message={data.error} />}
    {data?.loaded && !data.enabled ? <div className="agent-tools-empty"><Browser size={22} aria-hidden="true" /><p>{t("交互浏览器尚未启用")}</p><span>{t("配置完成后，伙伴可以按需打开网页。")}</span></div>
      : !displaySession ? <div className="agent-tools-empty"><Browser size={22} aria-hidden="true" /><p>{t("目前没有打开的浏览器")}</p><span>{data?.sessions.some(item => item.status === 'active') ? t("此会话在另一个执行服务中，请返回打开它的页面。") : data?.humanControl === false ? t("在私聊中请伙伴打开网页，操作后的画面会显示在这里。") : t("在私聊中请伙伴打开网页，预览与接管操作会显示在这里。")}</span></div>
      : <Skeleton active={initialLoading}><div className="agent-browser-session">
        <p className="agent-browser-address" title={displaySession.url}>{displaySession.url}</p>
        <div className="agent-browser-preview">
          {image ? <img src={image} alt={!supportsControl ? t("伙伴浏览器最近一次操作后的画面") : displaySession.paused ? t("浏览器当前画面，可在接管时点击页面元素") : t("伙伴浏览器的实时只读预览")} width={1280} height={800}
            className={canControl ? 'is-controllable' : ''} onClick={event => {
              if (!canControl) return; const rect = event.currentTarget.getBoundingClientRect();
              void act('click', { x: Math.round((event.clientX - rect.left) / rect.width * 1280), y: Math.round((event.clientY - rect.top) / rect.height * 800) });
            }} /> : <Skeleton><div className="agent-browser-image-skeleton" data-skeleton-line /></Skeleton>}
        </div>
        <div className="agent-browser-actions">
          <a className="agent-detail-button" href={screenshotPath} target="_blank" rel="noreferrer"><ArrowUpRight size={14} aria-hidden="true" />{t("查看原图")}</a>
          {!readOnly && supportsControl && <><button className="agent-detail-button" type="button" disabled={busy} onClick={() => void act(displaySession.paused ? 'resume' : 'takeover')}>{displaySession.paused ? <Play size={14} aria-hidden="true" /> : <Hand size={14} aria-hidden="true" />}{displaySession.paused ? t("交还伙伴") : t("人工接管")}</button>
            <button className="agent-detail-button" type="button" disabled={busy} onClick={() => void act('close')}><X size={14} aria-hidden="true" />{t("关闭")}</button></>}
        </div>
        {!supportsControl && <p className="agent-browser-hint">{t("画面在任务执行时更新。任务结束后自动关闭浏览器，下次任务将打开新页面。")}</p>}
        {!readOnly && supportsControl && <label className="agent-browser-consent"><input type="checkbox" checked={displaySession.persist} disabled={busy} onChange={event => void act('persist', { enabled: event.currentTarget.checked })} /><span>{t("加密保存此伙伴的网站登录状态")}</span></label>}
        {displaySession.paused && !readOnly && supportsControl && <div className="agent-browser-controls">
          <p className="agent-browser-hint">{t("点击画面中的输入框后输入内容。伙伴会等你交还浏览器后继续。")}</p>
          <form onSubmit={event => { event.preventDefault(); if (text) void act('type', { text }); }}>
            <label htmlFor={`${headingId}-text`}>{t("输入内容")}</label>
            {hideText ? <input id={`${headingId}-text`} type="password" autoComplete="off" value={text} disabled={!canControl} onChange={event => setText(event.target.value)} maxLength={10000} />
              : <textarea id={`${headingId}-text`} autoComplete="off" value={text} disabled={!canControl} onChange={event => setText(event.target.value)} maxLength={10000} rows={2} />}
            <div className="agent-browser-actions"><label className="agent-browser-consent"><input type="checkbox" checked={hideText} onChange={event => setHideText(event.target.checked)} /><span>{t("隐藏输入")}</span></label><button className="agent-detail-button" type="submit" disabled={!canControl || !text}>{t("输入到网页")}</button></div>
          </form>
          <div className="agent-browser-actions" aria-label={t("浏览器按键")}>
            {['Tab', 'Enter', 'Backspace', 'ControlOrMeta+A'].map(key => <button className="agent-detail-button" type="button" key={key} disabled={!canControl} onClick={() => void act('key', { key })}>{key === 'ControlOrMeta+A' ? t("全选") : key === 'Backspace' ? t("退格") : key === 'Tab' ? t("下一项") : t("回车")}</button>)}
            <button className="agent-detail-button" type="button" disabled={!canControl} onClick={() => void act('scroll', { deltaY: -500 })}><ArrowUp size={14} aria-hidden="true" />{t("上滚")}</button>
            <button className="agent-detail-button" type="button" disabled={!canControl} onClick={() => void act('scroll', { deltaY: 500 })}><ArrowDown size={14} aria-hidden="true" />{t("下滚")}</button>
          </div>
          <form onSubmit={event => { event.preventDefault(); if (url) void act('navigate', { url }); }}><label htmlFor={`${headingId}-url`}>{t("打开网址")}</label><div className="agent-browser-url-input"><input id={`${headingId}-url`} type="url" placeholder="https://example.com" value={url} onChange={event => setUrl(event.target.value)} disabled={!canControl} maxLength={2048} /><button className="agent-detail-button" type="submit" disabled={!canControl || !url}>{t("打开")}</button></div></form>
        </div>}
      </div></Skeleton>}
  </section>;
}
