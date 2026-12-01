/** Narrow repair for an empty task handoff, never a general requirement to use tools. */
export function isUnexecutedTaskAcknowledgement(request: string, reply: string) {
  if (reply.length > 240 || /[?？]|(?:无法|不能|缺少|没有权限|未配置|需要你|已完成|已保存|已设置|已读取|结果是|cannot|unable|need you|completed|saved)/i.test(reply)) return false;
  const actionRequest = /(?:请|帮我|测试|验收|记住|提醒|设置|查询|搜索|读取|打开|保存|运行|计算|关闭|更新|删除|取消)|\b(?:please|test|check|search|save|run|open|remember|remind)\b/i.test(request);
  const intention = /(?:我(?:会|来|先|这就|按)|先(?:查|读|搜|保存|设置|运行|测试|核对|浏览|整理|计算|打开))|\bI(?:['’]ll| will| am going to)\b/i.test(reply);
  const action = /查|读|搜|保存|设置|运行|测试|核对|浏览|整理|计算|打开|记忆|偏好|\b(?:check|search|read|save|run|open|calculate|test)\b/i.test(reply);
  return actionRequest && intention && action;
}

/** Only an explicit owner reporting instruction creates this delivery obligation. */
export function requestsCompletionReply(request: string) {
  if (/(?:不要|不用|无需|不必)[^。；;\n]{0,20}(?:通知|报告|回复|告诉|返回|送回)|\b(?:do not|don't|no need to)\s+(?:notify|report|reply)\b/i.test(request)) return false;
  return /结果[^。；;\n]{0,12}(?:送回|发回|返回|告诉我|发给我|汇报)|(?:完成|结束|做好)后[^。；;\n]{0,12}(?:告诉我|通知我|汇报|报告)|\b(?:send|report|return)\b[^.\n]{0,25}\bresults?\b/i.test(request);
}
