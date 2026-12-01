import { RequestError } from "./ConnectionBanner";
import { DeliverableContent } from './DeliverableContent';
import { t, getLocale } from '../lib/i18n';
import { tr, useLocale } from '../lib/use-locale';
import { useEffect, useId, useRef, useState } from 'react';
import { CaretRight, Check, Clock, DownloadSimple, FileText, ListChecks, Trash, WarningCircle } from '@phosphor-icons/react';
import type { AgentWorkspace, AgentWorkspaceFile } from '../agent-details-types';
import { userFacingError } from '../lib/client';
import './agent-tools-workspace.css';
import { AgentPlatformPanel } from './AgentPlatformPanel';
import { AgentBrowserPanel } from './AgentBrowserPanel';
import { AgentDocumentPanel } from './AgentDocumentPanel';

interface AgentToolsWorkspaceProps {
  workspace: AgentWorkspace;
  agentId: string;
  viewerId: string;
  busy: boolean;
  onDeleteFile: (id: string, revision: number) => Promise<boolean>;
}

const STEP_LABELS = { pending: '待开始', in_progress: '进行中', completed: '已完成' };

function updatedTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return t("更新时间未知");
  return new Intl.DateTimeFormat(getLocale(), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date);
}

export function AgentToolsWorkspace({ workspace, agentId, viewerId, busy, onDeleteFile }: AgentToolsWorkspaceProps) {
  useLocale();
  const headingId = useId();
  const scope = `${viewerId}:${agentId}`;
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const live = useRef(true);
  const pending = useRef(false);
  const returnFocus = useRef<HTMLButtonElement | null>(null);
  const cancelButton = useRef<HTMLButtonElement | null>(null);
  const filesHeading = useRef<HTMLHeadingElement | null>(null);
  const [deleteRequest, setDeleteRequest] = useState<{ scope: string; file: Pick<AgentWorkspaceFile, 'id' | 'name' | 'revision'> } | null>(null);
  const [deletingScope, setDeletingScope] = useState<string | null>(null);
  const [error, setError] = useState<{ scope: string; message: string } | null>(null);
  const files = [...(workspace.files ?? [])].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const request = deleteRequest?.scope === scope ? deleteRequest : null;
  const deleting = deletingScope === scope;
  const disabled = busy || deleting;
  const plan = workspace.plan;
  const completedCount = plan?.steps.filter(step => step.status === 'completed').length ?? 0;

  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  useEffect(() => { if (request) cancelButton.current?.focus(); }, [request]);

  function cancelDelete() {
    if (pending.current) return;
    setDeleteRequest(null);
    setError(null);
    returnFocus.current?.focus();
  }

  async function deleteFile() {
    if (!request || disabled || pending.current) return;
    const latest = files.find(file => file.id === request.file.id);
    if (!latest || latest.revision !== request.file.revision) return;
    pending.current = true;
    setDeletingScope(scope);
    setError(null);
    try {
      const deleted = await onDeleteFile(request.file.id, request.file.revision);
      if (!live.current || currentScope.current !== scope) return;
      if (deleted) {
        setDeleteRequest(null);
        filesHeading.current?.focus();
      } else {
        setError({ scope, message: t("文件未能删除，请稍后再试。") });
      }
    } catch (cause) {
      if (live.current && currentScope.current === scope) setError({ scope, message: userFacingError(cause, t("文件未能删除，请稍后再试。")) });
    } finally {
      pending.current = false;
      if (live.current && currentScope.current === scope) setDeletingScope(null);
    }
  }

  return <div className="agent-tools-workspace">
    <AgentPlatformPanel agentId={agentId} viewerId={viewerId} />
    <AgentBrowserPanel agentId={agentId} viewerId={viewerId} hideWhenEmpty />
    <AgentDocumentPanel agentId={agentId} viewerId={viewerId} hideWhenEmpty />
    <section aria-labelledby={`${headingId}-files`}>
      <div className="agent-detail-section-heading">
        <h3 id={`${headingId}-files`} ref={filesHeading} tabIndex={-1}>{t("保存的文件")}</h3>
        {files.length > 0 && <span className="agent-detail-count">{tr("{0} 个文件", { 0: files.length })}</span>}
      </div>

      {error?.scope === scope && <RequestError className="agent-detail-error" message={t(error.message)} icon={<WarningCircle size={17} aria-hidden="true" />}></RequestError>}
      {files.length ? <div className="agent-tools-files">{files.map(file => {
        const confirmation = request?.file.id === file.id ? request : null;
        const changed = confirmation !== null && confirmation.file.revision !== file.revision;
        const downloadUrl = `/api/agents/${encodeURIComponent(agentId)}/files/${encodeURIComponent(file.id)}/download?actorId=${encodeURIComponent(viewerId)}`;
        return <details className="agent-tools-file" key={file.id}>
          <summary>
            <span className="agent-record-icon" aria-hidden="true"><FileText size={18} /></span>
            <span className="agent-tools-file-label"><strong>{file.name}</strong><time dateTime={file.updatedAt}>{tr("更新于 {0}", { 0: updatedTime(file.updatedAt) })}</time></span>
            <CaretRight size={15} className="agent-tools-chevron" aria-hidden="true" />
          </summary>
          <div className="agent-tools-file-body">
            <DeliverableContent file={file} content={file.content} fallback={<pre className="agent-tools-file-preview" tabIndex={0} role="region" aria-label={t("{0} 的文本内容", { 0: file.name })}>{file.content || t("文件内容为空。")}</pre>} />
            <div className="agent-tools-file-actions">
              <a className="agent-detail-button" href={downloadUrl} download={file.name} aria-label={t("下载 {0}", { 0: file.name })}><DownloadSimple size={15} aria-hidden="true" />{t("下载")}</a>
              <button type="button" className="agent-detail-icon agent-tools-delete" aria-label={t("删除 {0}", { 0: file.name })} title={t("删除文件")} disabled={disabled} aria-expanded={confirmation !== null} onClick={event => {
                returnFocus.current = event.currentTarget;
                setError(null);
                setDeleteRequest({ scope, file: { id: file.id, name: file.name, revision: file.revision } });
              }}><Trash size={16} aria-hidden="true" /></button>
            </div>
            {confirmation && <div className="agent-schedule-delete agent-tools-delete-confirm" role="group" aria-label={t("确认删除 {0}", { 0: confirmation.file.name })} onKeyDown={event => {
              if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancelDelete(); }
            }}>
              <p>{changed ? t("文件已更新，请取消后重新选择删除。") : <>{tr("删除“{0}”？删除后无法恢复。", { 0: confirmation.file.name })}</>}</p>
              <div>
                <button ref={cancelButton} type="button" className="agent-detail-button" disabled={deleting} onClick={cancelDelete}>{t("取消")}</button>
                <button type="button" className="agent-detail-button danger" disabled={disabled || changed} onClick={() => void deleteFile()}>{deleting ? t("正在删除…") : t("确认删除")}</button>
              </div>
            </div>}
          </div>
        </details>;
      })}</div> : <p className="agent-platform-note">{t("在聊天中请伙伴保存清单或报告，就能在这里找到。")}</p>}
    </section>

    {!!plan?.steps.some(step => step.status !== 'completed') && <section aria-labelledby={`${headingId}-plan`}>
      <div className="agent-detail-section-heading">
        <h3 id={`${headingId}-plan`}>{t("当前计划")}</h3>
        {plan && plan.steps.length > 0 && <span className="agent-detail-count">{tr("{0}/{1} 已完成", { 0: completedCount, 1: plan.steps.length })}</span>}
      </div>
      {plan && plan.steps.length > 0 ? <div className="agent-tools-plan">
        <h4>{plan.title}</h4>
        <ol>{plan.steps.map((step, index) => <li key={`${index}-${step.title}`} className={`agent-tools-plan-step ${step.status}`}>
          <span className="agent-tools-step-icon" aria-hidden="true">{step.status === 'completed' ? <Check size={14} /> : step.status === 'in_progress' ? <Clock size={14} /> : index + 1}</span>
          <span className="agent-tools-step-copy"><span>{step.title}</span><small>{t(STEP_LABELS[step.status])}</small></span>
        </li>)}</ol>
        <time dateTime={plan.updatedAt}>{tr("更新于 {0}", { 0: updatedTime(plan.updatedAt) })}</time>
      </div> : <div className="agent-tools-empty"><ListChecks size={22} aria-hidden="true" /><p>{t("还没有进行中的计划")}</p><span>{t("把想做的事情告诉伙伴，一起拆成小步骤。")}</span></div>}
    </section>}
  </div>;
}
