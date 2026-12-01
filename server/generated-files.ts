import { checkWorkspaceCapacity, fileWriteScope, type FileWriter } from './workspace-file-policy.js';
import AdmZip from 'adm-zip';
import { createHash, randomUUID } from 'node:crypto';
import type { AgentWorkspaceFile } from '../src/agent-details-types.js';
import type { SpreadsheetCell, SpreadsheetFile, FileKind } from '../src/deliverable-file-types.js';
import type { AgentToolDefinition } from './agent-tool-types.js';
import { validateWorkingFileName, binaryExtension, textFileKind } from './working-file-format.js';
import { HttpError } from './http-error.js';
const bad = (message: string): never => { throw new HttpError(400, message, 'FILE_CREATE_INVALID'); };
const object = (value: unknown): Record<string, unknown> => !value || typeof value !== 'object' || Array.isArray(value) ? bad('文件参数必须是对象') : value as Record<string, unknown>;
const keys = (value: Record<string, unknown>, allowed: string[]) => { if (Object.keys(value).some(key => !allowed.includes(key))) bad('文件包含未支持的参数'); };
const cell = { anyOf: [{ type: 'string', maxLength: 4000 }, { type: 'number' }, { type: 'boolean' }, { type: 'null' }, { type: 'object', additionalProperties: false, properties: { formula: { type: 'string', maxLength: 300 } }, required: ['formula'] }] };
export const CREATE_FILE_TOOL: AgentToolDefinition = { type: 'function', function: { name: 'create_file', description: '创建可下载的真实交付文件。text 保存 Markdown、代码、CSV、JSON 等 UTF-8 文本；xlsx 从 sheets/rows 生成真实 Excel 工作簿；zip 打包多个文本/代码文件。不要把 CSV 或 Markdown 改扩展名冒充 Excel，不要生成 base64。Excel 最小参数示例：{"name":"计划.xlsx","revision":0,"format":"xlsx","workbook":{"sheets":[{"name":"计划","rows":[["阶段","状态"],["基础","待开始"]]}]}}。新文件 revision=0，覆盖时先 list_files/read_file 获取版本。xlsx 字符串始终是文本，只有 {formula:...} 是公式；支持当前工作表的常用公式，Excel 打开时重算，不能声称已验证公式数值。成功后按返回 fileId/revision 调用 publish_artifact 交付。', parameters: { type: 'object', additionalProperties: false, properties: {
  name: { type: 'string', maxLength: 120 }, revision: { type: 'integer', minimum: 0 }, format: { type: 'string', enum: ['text','xlsx','zip'] }, content: { type: 'string', maxLength: 24000 },
  workbook: { type: 'object', additionalProperties: false, properties: { sheets: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'object', additionalProperties: false, properties: { name: { type: 'string', maxLength: 31 }, rows: { type: 'array', maxItems: 500, items: { type: 'array', maxItems: 50, items: cell } }, header: { type: 'boolean' }, widths: { type: 'array', maxItems: 50, items: { type: 'number', minimum: 5, maximum: 80 } } }, required: ['name','rows'] } } }, required: ['sheets'] },
  files: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'object', additionalProperties: false, properties: { name: { type: 'string', maxLength: 120 }, content: { type: 'string', maxLength: 24000 } }, required: ['name','content'] } },
}, required: ['name','revision','format'] } } };
const xml = (value: string) => value.replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[char]!));
const validString = (value: unknown, max: number) => {
  if (typeof value !== 'string' || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/.test(value)) return bad('文本包含无效字符或超过文件大小限制');
  return value;
};
export function columnName(index: number) { let text = ''; for (let n = index + 1; n; n = Math.floor((n-1)/26)) text = String.fromCharCode(65+(n-1)%26)+text; return text; }
function formula(value: unknown) {
  const text = validString(value, 300).replace(/^=/, '').trim();
  if (!text || /[^A-Za-z0-9_+*/^().,: \-<>=]/.test(text)) return bad('公式只支持当前工作表的数字与单元格引用');
  const functions = [...text.matchAll(/([A-Za-z_][A-Za-z0-9_.]*)\s*\(/g)].map(match => match[1].toUpperCase());
  if (functions.some(name => !['SUM','AVERAGE','MIN','MAX','COUNT','COUNTA','ROUND','ABS','IF','AND','OR'].includes(name))) return bad('公式包含未支持的函数');
  return text;
}
export function normalizeWorkbook(input: unknown): SpreadsheetFile {
  const data = object(input); keys(data, ['sheets']);
  if (!Array.isArray(data.sheets) || data.sheets.length < 1 || data.sheets.length > 8) return bad('工作簿需包含 1–8 张工作表');
  const names = new Set<string>(); let cells = 0;
  const sheets = data.sheets.map(value => {
    const s = object(value); keys(s, ['name','rows','header','widths']);
    const name = validString(s.name, 31).trim();
    if (!name || /[\\/?*\[\]:]/.test(name) || /^'|'$/.test(name) || names.has(name.toLocaleLowerCase())) return bad('工作表名称无效或重复');
    names.add(name.toLocaleLowerCase());
    if (!Array.isArray(s.rows) || s.rows.length > 500) return bad('工作表最多 500 行');
    const rows: SpreadsheetCell[][] = s.rows.map(row => {
      if (!Array.isArray(row) || row.length > 50 || (cells += row.length) > 5000) return bad('工作簿单元格数量超过限制');
      return row.map(value => {
        if (value === null || typeof value === 'boolean') return value;
        if (typeof value === 'number') return Number.isFinite(value) ? value : bad('单元格数字必须有限');
        if (typeof value === 'string') return validString(value, 4000);
        const f = object(value); keys(f, ['formula']); return { formula: formula(f.formula) };
      });
    });
    if (s.header !== undefined && typeof s.header !== 'boolean') return bad('标题行设置无效');
    if (s.widths !== undefined && (!Array.isArray(s.widths) || s.widths.length > 50 || s.widths.some(v => typeof v !== 'number' || !Number.isFinite(v) || v < 5 || v > 80))) return bad('列宽需在 5–80 之间');
    return { name, rows, ...(s.header === undefined ? {} : { header: s.header as boolean }), ...(s.widths ? { widths: s.widths as number[] } : {}) };
  });
  return { sheets };
}
/** SpreadsheetML package, never HTML/CSV renamed as .xlsx. */
export function createXlsx(workbook: SpreadsheetFile): Buffer {
  const zip = new AdmZip(), ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const add = (name: string, body: string) => zip.addFile(name, Buffer.from('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'+body));
  add('[Content_Types].xml', `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${workbook.sheets.map((_,i)=>`<Override PartName="/xl/worksheets/sheet${i+1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`);
  add('_rels/.rels','<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>');
  add('xl/workbook.xml',`<workbook xmlns="${ns}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${workbook.sheets.map((s,i)=>`<sheet name="${xml(s.name)}" sheetId="${i+1}" r:id="rId${i+1}"/>`).join('')}</sheets><calcPr calcId="191029" fullCalcOnLoad="1" forceFullCalc="1"/></workbook>`);
  add('xl/_rels/workbook.xml.rels',`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${workbook.sheets.map((_,i)=>`<Relationship Id="rId${i+1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i+1}.xml"/>`).join('')}<Relationship Id="styles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`);
  add('xl/styles.xml',`<styleSheet xmlns="${ns}"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`);
  workbook.sheets.forEach((sheet,i) => {
    const width = Math.max(1, ...sheet.rows.map(row=>row.length));
    const rows = sheet.rows.map((row,r)=>`<row r="${r+1}">${row.map((value,c)=>{
      const attrs=`r="${columnName(c)}${r+1}"${sheet.header&&r===0?' s="1"':''}`;
      return value === null ? `<c ${attrs}/>` : typeof value === 'number' ? `<c ${attrs}><v>${value}</v></c>` : typeof value === 'boolean' ? `<c ${attrs} t="b"><v>${+value}</v></c>` : typeof value === 'object' ? `<c ${attrs}><f>${xml(value.formula)}</f></c>` : `<c ${attrs} t="inlineStr"><is><t xml:space="preserve">${xml(value)}</t></is></c>`;
    }).join('')}</row>`).join('');
    add(`xl/worksheets/sheet${i+1}.xml`,`<worksheet xmlns="${ns}"><dimension ref="A1:${columnName(width-1)}${Math.max(1,sheet.rows.length)}"/><sheetViews><sheetView workbookViewId="0">${sheet.header?'<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>':''}</sheetView></sheetViews><sheetFormatPr defaultRowHeight="15"/><cols>${Array.from({length:width},(_,c)=>`<col min="${c+1}" max="${c+1}" width="${sheet.widths?.[c]??20}" customWidth="1"/>`).join('')}</cols><sheetData>${rows}</sheetData>${sheet.header&&sheet.rows.length?`<autoFilter ref="A1:${columnName(width-1)}${sheet.rows.length}"/>`:''}</worksheet>`);
  });
  return zip.toBuffer();
}
export function prepareGeneratedFile(input: unknown, files: AgentWorkspaceFile[], now = new Date().toISOString(), writer?: FileWriter) {
  const a = object(input); keys(a,['name','revision','format','content','workbook','files']);
  const name = validateWorkingFileName(a.name), previous = files.find(f=>f.name.toLocaleLowerCase()===name.toLocaleLowerCase());
  if (a.revision !== (previous?.revision??0)) throw new HttpError(409,'文件版本已变化，请重新读取','REVISION_CONFLICT');
  const writerScope = fileWriteScope(previous, writer);
  let content: string, data: Buffer, kind: FileKind, mediaType: string, filePreview: AgentWorkspaceFile['filePreview'];
  if (a.format === 'text') {
    if (binaryExtension(name) || a.workbook !== undefined || a.files !== undefined) return bad('这个扩展名需要对应的文件生成器');
    content=validString(a.content,24000); data=Buffer.from(content); kind=textFileKind(name); mediaType='text/plain; charset=utf-8';
  } else if (a.format === 'xlsx') {
    if (!/\.xlsx$/i.test(name) || a.content !== undefined || a.files !== undefined) return bad('Excel 文件名必须使用 .xlsx');
    const workbook=normalizeWorkbook(a.workbook); content=JSON.stringify(workbook); data=createXlsx(workbook); kind='spreadsheet'; mediaType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    filePreview={sheets:workbook.sheets.slice(0,2).map(s=>({...s,rows:s.rows.slice(0,8).map(r=>r.slice(0,8))}))};
  } else if (a.format === 'zip') {
    if (!/\.zip$/i.test(name) || a.content !== undefined || a.workbook !== undefined || !Array.isArray(a.files) || !a.files.length || a.files.length>20) return bad('代码包需包含 1–20 个文件并使用 .zip');
    const names=new Set<string>(), zip=new AdmZip();
    const entries=a.files.map(value=>{const f=object(value);keys(f,['name','content']);const path=validString(f.name,120);
      if(path.startsWith('/')||path.includes('\\')||path.split('/').some(part=>!part||part==='.'||part==='..'||validateWorkingFileName(part)!==part)||names.has(path.toLowerCase())||binaryExtension(path))return bad('代码包文件路径无效、重复或不是文本文件');
      names.add(path.toLowerCase());const text=validString(f.content,24000);zip.addFile(path,Buffer.from(text));return {name:path,content:text};});
    content=JSON.stringify({files:entries}); data=zip.toBuffer(); kind='archive';mediaType='application/zip';filePreview={files:entries.slice(0,4).map(f=>({...f,content:f.content.slice(0,1200)}))};
  } else return bad('请选择 text、xlsx 或 zip 文件格式');
  if (!content.trim() || content.length>24000 || data.length>3*1024*1024) return bad('文件超过当前工作区大小限制');
  checkWorkspaceCapacity(files, previous, content);
  const file: AgentWorkspaceFile={...(writerScope ? {writerScope} : {}),id:previous?.id??randomUUID(),name,content,revision:(previous?.revision??0)+1,createdAt:previous?.createdAt??now,updatedAt:now,kind,mediaType,bytes:data.length,sha256:createHash('sha256').update(data).digest('hex'),...(filePreview?{filePreview}:{})};
  return {file,data,binary:a.format!=='text'};
}
