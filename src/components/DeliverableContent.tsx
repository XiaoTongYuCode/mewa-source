import { useId, useState } from 'react';
import type { DeliverableFileMetadata, SpreadsheetCell, SpreadsheetFile } from '../deliverable-file-types';
import { t } from '../lib/i18n';
import './deliverable-content.css';
const cellText = (cell: SpreadsheetCell) => cell === null ? '' : typeof cell === 'object' ? `=${cell.formula}` : String(cell);
function column(index: number) { let value = ''; for (let n = index + 1; n; n = Math.floor((n-1)/26)) value = String.fromCharCode(65+(n-1)%26)+value; return value; }
export function CodeContent({ content }: { content: string }) {
  return <pre className="deliverable-code"><code>{content.split('\n').map((line,i) => <span className="deliverable-code-line" key={i}><span className="deliverable-line-number" aria-hidden="true">{i+1}</span><span>{line || '\u200b'}</span></span>)}</code></pre>;
}
export function DeliverableContent({ file, content, compact = false, fallback }: { file: DeliverableFileMetadata & { name: string }; content: string; compact?: boolean; fallback: React.ReactNode }) {
  const [index, setIndex] = useState(0), id = useId();
  let workbook = file.filePreview?.sheets, files = file.filePreview?.files;
  if (!compact && ['spreadsheet','archive'].includes(file.kind ?? '')) {
    try { const data = JSON.parse(content) as SpreadsheetFile & { files: { name: string; content: string }[] }; workbook = data.sheets ?? workbook; files = data.files ?? files; } catch { /* Loading card may contain a partial preview; metadata stays usable. */ }
  }
  if (file.kind === 'spreadsheet' && workbook?.length) {
    const selected = workbook[Math.min(index, workbook.length-1)];
    const rows = compact ? selected.rows.slice(0,6) : selected.rows;
    const columns = Math.max(1, ...rows.map(row => row.length));
    const formula = rows.some(row=>row.some(cell=>cell && typeof cell === 'object'));
    return <div className={`deliverable-workbook${compact ? ' is-compact' : ''}`}>
      {!compact && <div className="deliverable-tabs" role="tablist" aria-label={t('工作表')}>{workbook.map((sheet,i)=><button key={sheet.name} role="tab" id={`${id}-tab-${i}`} aria-controls={`${id}-panel`} aria-selected={i === index} tabIndex={i === index ? 0 : -1} onKeyDown={event=>{
        const next = event.key === 'ArrowRight' ? (i+1)%workbook!.length : event.key === 'ArrowLeft' ? (i+workbook!.length-1)%workbook!.length : event.key === 'Home' ? 0 : event.key === 'End' ? workbook!.length-1 : undefined;
        if(next !== undefined){event.preventDefault();setIndex(next);(event.currentTarget.parentElement?.children[next] as HTMLButtonElement | undefined)?.focus();}
      }} onClick={()=>setIndex(i)}>{sheet.name}</button>)}</div>}
      <div className="deliverable-grid" id={`${id}-panel`} role={compact ? undefined : "tabpanel"} aria-labelledby={compact ? undefined : `${id}-tab-${Math.min(index, workbook.length-1)}`} aria-label={compact ? selected.name : undefined} tabIndex={compact ? undefined : 0}><table aria-label={selected.name}>
        <thead><tr><th aria-label={t('行号')} />{Array.from({length:columns},(_,c)=><th key={c} scope="col">{column(c)}</th>)}</tr></thead>
        <tbody>{rows.map((row,r)=><tr key={r} className={selected.header && r===0 ? 'deliverable-heading-row' : undefined}><th scope="row">{r+1}</th>{Array.from({length:columns},(_,c)=><td key={c} className={typeof row[c] === 'number' ? 'is-number' : undefined} title={cellText(row[c] ?? null)}>{cellText(row[c] ?? null)}</td>)}</tr>)}</tbody>
      </table></div>
      {!compact && <p className="deliverable-note">{selected.name} · {rows.length} {t('行')}{formula && <> · {t('公式在 Excel 打开时重算，预览显示公式。')}</>}</p>}
    </div>;
  }
  if (file.kind === 'archive' && files?.length) return <div className="deliverable-archive">{compact ? files.map(item=><div className="deliverable-package-name" key={item.name}>{item.name}</div>) : <><p className="deliverable-note">{t('下载 ZIP 后可获取全部文件。')}</p>{files.map(item=><details key={item.name} open={files.length===1}><summary>{item.name}</summary><CodeContent content={item.content} /></details>)}</>}</div>;
  if (file.kind === 'code' || /\.(?:py|[cm]?js|[cm]?ts|tsx|jsx|sh|bash|go|rs|java|c|cpp|h|sql|css|html|r)$/i.test(file.name)) return <CodeContent content={compact ? content.slice(0,1200) : content} />;
  return fallback;
}
