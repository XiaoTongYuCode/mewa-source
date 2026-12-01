import type { Conversation, Message } from '../src/types.js';

const categories = /^(?:健康|人际关系|金融|职业|兴趣|效率提升|其他|health|relationships?|finance|career|interests?|productivity|other)$/i;
const opening = /^(?:我)?(?:想|要|希望|准备|打算)?(?:请)?(?:帮我|替我|为我)?(?:先)?(?:设定|制定|创建|建立|设置|定)(?:一下|一份|一个|个)?(.{0,40}?)目标(?:[：:，,]\s*(.+?))?[。！!\s]*$/u;
const englishOpening = /^(?:I\s+(?:would\s+like\s+to|want\s+to)|please|help me)?\s*(?:set|create|define)\s+(?:a\s+)?(.+?)\s+goal[.!\s]*$/i;

/** Route explicit new commissions, never casual questions, quotes, or group speech. */
export function sideChatIntent(text: string): { purpose: 'goal' | 'task'; title: string; category?: string } | undefined {
  const value = text.trim();
  const goal = opening.exec(value) ?? englishOpening.exec(value);
  if (goal) return { purpose: 'goal', title: value.slice(0, 60), ...(categories.test(goal[1].trim()) ? { category: goal[1].trim() } : {}) };
  if (/^(?:请)?(?:帮我|替我|为我)(?:深入|完整|系统|认真|仔细)?(?:研究|分析|对比|比较|评估|调查|设计|开发|实现|编写|撰写|制作).{3,}/u.test(value)
    || /^(?:(?:can|could|would) you\s+)?(?:please\s+)?(?:help me\s+)?(?:research|analyze|compare|investigate|draft|write|build|create|develop|implement)\s+.{3,}/i.test(value))
    return { purpose: 'task', title: value.slice(0, 60) };
  if (/^(?:请)?(?:帮我|替我|为我|给我).{0,120}(?:制定|做|写|整理|生成|制作).{0,100}(?:路线图|计划|方案|报告|文档|表格|Excel|代码|脚本|项目|PPT|演示文稿)[。！!\s]*$/iu.test(value)
    && !/[？?]|(?:吗|么|能不能|是不是)[。\s]*$/u.test(value)) return { purpose: 'task', title: value.slice(0, 60) };
  return undefined;
}

export function followupCommand(input: string): 'pause' | 'resume' | undefined {
  const text = input.trim().replace(/(?:[，,]\s*(?:谢谢|thanks))?[。！!.]*$/iu, '').trim();
  if (/^(?:请|麻烦你)?(?:别再|别|不要再|不要|不用再|不用|停止|暂停)(?:主动)?(?:继续)?(?:跟进|跟踪|提醒我|发跟进消息)(?:这件事|这个目标|这个任务)?(?:了|吧)?$/u.test(text)
    || /^(?:please\s+)?(?:don't|do not) follow up(?: on this)?(?: anymore| again)?$/i.test(text)
    || /^(?:please\s+)?(?:stop|pause) (?:the |these )?(?:follow[- ]?ups|following up)(?: on this)?$/i.test(text)) return 'pause';
  if (/^(?:请)?(?:恢复|重新开始)(?:主动)?跟进(?:这件事|这个目标)?$/u.test(text)
    || /^(?:please\s+)?resume (?:the )?follow[- ]?ups$/i.test(text)) return 'resume';
}

/** Preserve the owner's words; no invented deadline, background, or success metric. */
export function concreteGoal(text: string): string | undefined {
  let value = text.trim();
  const start = opening.exec(value) ?? englishOpening.exec(value);
  if (start) value = (start[2] || start[1]).trim();
  if (!value || categories.test(value) || /^(?:好(?:的|啊|吧)?|可以|行|是的?|不是|谢谢|继续|不知道|还没想好|随便|你来定|开始吧|ok|yes|no)[。！!\s]*$/iu.test(value)
    || /^(?:https?:\/\/\S+|[\d\s.,，。小时周月年天分钟]+)$/u.test(value) || Array.from(value).length < 3) return undefined;
  return value;
}

export function goalSetupGuidance(chat: Conversation, messages: Message[]): string[] {
  if (chat.thread?.purpose !== 'goal') return [];
  const questions = messages.filter(m => m.conversationId === chat.id && m.senderId !== chat.ownerId
    && !m.deletedAt && (m.replyOptions || /[？?]/u.test(m.text))).length;
  return [
    '这是专门制定目标的旁聊。分类本身不是具体目标：只缺方向时，用一个简短问题问清“想达成什么”。一旦用户给出具体结果，就先保存目标，交付可调整的行动草案和今天可做的第一步，不做逐页问卷。',
    chat.thread.workId
      ? `服务器已经根据真实主人消息保存了本旁聊的目标，workId=${chat.thread.workId}。沿用该记录；先 get_work，再用 update_work edit 补充清晰的标题、已知要求、验收条件和当前第一步。reason 直接写给用户看的下一步行动与验收方式，不能写“补充标题、约束”等内部操作说明。不能再次 create_work，也不能只问背景而不推进。`
      : '未保存目标时不得声称已保存；用户给出具体目标后用 create_work 保存真实目标。',
    '把确实影响第一步的缺口集中在同一条简短问题里。每周投入、期限、偏好等非阻塞信息缺失时明确写出可调整的假设，先给可行方案；不得编造用户背景、承诺录用、擅自设定提醒或执行外部操作。',
    ...(questions ? ['已经问过目标澄清。现在优先利用已有回答和已保存的目标，给出阶段目标、可验证的第一步；不要再逐项追问职业方向、经历、训练基础、时间和期限，不要用“要不要我给你做计划”收尾。只有缺少真正无法假设的关键输入才补问。'] : []),
    '用户本人需要学习、练习或完成的长期目标不能因你交了一份计划就标记完成。计划、代码、表格等可直接制作并保存交付文件；后续由主人在本旁聊发消息时再更新目标。',
  ];
}
