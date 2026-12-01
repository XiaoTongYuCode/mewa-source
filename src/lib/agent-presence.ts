import { t } from './i18n';
import type { AgentStatusActivity, AgentPhase } from '../agent-status-types';
import { isActivePhase, isTerminalPhase } from '../agent-status-types';

// Presence describes a person. This is a closed vocabulary: tool names, model
// output, arguments and task instructions never become presence copy.
const actions: Record<string, string> = {};
const group = (phrase: string, names: string[]) => names.forEach(name => { actions[name] = phrase; });
group('在查资料', ['web_search', 'search_chat', 'search_context', 'search_document', 'discover_tools', 'list_skills']);
group('在读东西', ['web_fetch', 'read_attachment', 'read_document', 'parse_document', 'read_chat_message', 'read_context_summary', 'read_file', 'read_tool_result', 'read_task_context', 'read_background_result', 'read_work_result']);
group('在整理东西', ['list_attachments', 'list_files', 'write_file', 'delete_file']);
group('在回想', ['get_memory', 'read_identity']);
group('在记事情', ['update_memory']);
group('在做打算', ['get_plan', 'update_plan', 'load_skill', 'list_work', 'get_work', 'create_work', 'update_work']);
group('在看时间', ['get_current_time', 'list_schedules']);
group('在安排事情', ['create_schedule', 'start_background_task', 'delegate_tasks', 'cancel_background_task']);
group('在算东西', ['calculate', 'run_code', 'read_spreadsheet']);
group('在看网页', ['browser_open', 'browser_snapshot', 'browser_scroll', 'browser_screenshot', 'browser_close']);
group('在处理事情', ['browser_click', 'browser_fill', 'browser_download', 'google_action_status']);
group('在看邮件', ['google_mail_search', 'google_mail_read', 'google_mail_attachment']);
group('在写邮件', ['google_mail_prepare']);
group('在看日程', ['google_calendar_events', 'google_calendar_freebusy']);
group('在安排日程', ['google_calendar_prepare']);
group('在留意近况', ['watch_connector_events', 'list_connector_watches', 'stop_connector_watch', 'get_proactivity', 'set_proactivity', 'get_background_task', 'list_background_tasks']);
group('等你确认', ['google_request_authorization']);
group('在回应你', ['react_to_message', 'send_sticker', 'display_expression']);
group('快忙完了', ['finish_without_reply']);

const phases: Record<AgentPhase, string> = {
  queued: '等会儿就来', thinking: '在想事情', tool: '在忙事情', responding: '在回你', running: '在忙事情',
  waiting: '在等消息', waiting_approval: '等你确认', waiting_input: '等你帮忙', paused: '暂时放下了', blocked: '遇到点困难',
  completed: '刚忙完', failed: '没能办好', cancelled: '已经停下了',
};
export const personActivityLabel = (activity: AgentStatusActivity) => activity.phase === 'tool' && activity.toolName
  ? t(actions[activity.toolName] ?? phases.tool)
  : activity.phase === 'responding' && activity.source !== 'chat' ? t("在整理想法") : t(phases[activity.phase]);

const priority = (activity: AgentStatusActivity) => activity.source === 'chat' && isActivePhase(activity.phase) ? 100
  : ['waiting_approval', 'waiting_input'].includes(activity.phase) ? 90 : isActivePhase(activity.phase) ? 80
  : activity.phase === 'blocked' ? 70 : activity.phase === 'failed' ? 65 : activity.phase === 'completed' ? 64 : activity.phase === 'waiting' ? 60 : activity.phase === 'paused' ? 50 : 10;
export function personPresence(activities: AgentStatusActivity[], connected: boolean | 'connecting', online: boolean, now = Date.now()) {
  if (connected === "connecting") return { label: t("正在连接…"), tone: "resting", activities: [] as AgentStatusActivity[], activeCount: 0, hasCurrentActivity: false };
  if (!connected) return { label: t("暂时联系不上"), tone: 'offline', activities: [] as AgentStatusActivity[], activeCount: 0, hasCurrentActivity: false };
  const current = activities.filter(item => !isTerminalPhase(item.phase) || now - Date.parse(item.updatedAt) < (item.phase === 'failed' ? 60_000 : 10_000))
    .sort((a, b) => priority(b) - priority(a) || b.updatedAt.localeCompare(a.updatedAt));
  // A blocked work record is durable task history, not a permanent health signal.
  // Keep it in activity details, but expire its headline just like a failed run.
  const headline = current.filter(item => !(item.source === 'work' && item.phase === 'blocked') || now - Date.parse(item.updatedAt) < 60_000);
  const first = headline[0];
  const activeCount = current.filter(item => isActivePhase(item.phase)).length;
  return { label: first ? personActivityLabel(first) : online ? t("在这里") : t("暂时不在"),
    tone: first ? ['failed', 'blocked'].includes(first.phase) ? 'attention' : isActivePhase(first.phase) ? 'busy' : ['waiting_approval', 'waiting_input'].includes(first.phase) ? 'waiting' : 'resting' : online ? 'available' : 'offline',
    activities: current, activeCount, hasCurrentActivity: !!first };
}
