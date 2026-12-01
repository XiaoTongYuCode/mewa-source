import type { Conversation, Message, Principal } from "../src/types.js";

/** Selection stays finite for both the local demo and configured model provider. */
export function selectReplyAgents(
  principals: Principal[],
  conversation: Conversation,
  message: Message,
): Principal[] {
  if (message.deletedAt) return [];
  const sender = principals.find(
    (principal) => principal.id === message.senderId,
  );
  if (sender?.kind !== "human") return [];
  const agents = principals.filter(
    (principal) =>
      principal.kind === "agent" &&
      conversation.memberIds.includes(principal.id),
  );
  if (conversation.kind === "direct") return agents.slice(0, 1);
  if (message.agentMentionIds) return agents.filter(agent => message.agentMentionIds!.includes(agent.id)).slice(0, 2);
  return agents
    .filter((agent) => {
      const identifiers = [agent.name, agent.id].map((value) =>
        value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      );
      return new RegExp(
        `(?<![\\p{L}\\p{N}_@])@(?:${identifiers.join("|")})(?![\\p{L}\\p{N}_@])`,
        "iu",
      ).test(message.text);
    })
    .slice(0, 2);
}

export function generateAgentReply(
  agent: Principal,
  message: Pick<Message, "text">,
): string {
  const text = message.text.replace(/@[\w\u4e00-\u9fa5]+/g, "").trim();
  const name = agent.name;
  if (/测试|test|连通|在线|收到/i.test(text))
    return `收到啦 👋 我是 AI 伙伴 ${name}。当前是体验版，我会用预设回复陪你试试聊天。可以聊周末路线、设计灵感，或在群里 @ 我。`;
  if (/你好|嗨|hello|hi\b|在吗/i.test(text))
    return name === "Milo"
      ? "在呢 🌼 今天想去哪里走走，还是先一起喝杯想象中的咖啡？"
      : `嗨，我是 AI 伙伴 ${name} 👋 今天有什么想一起聊的？`;
  if (/公园|周末|北京|散步|路线|行程|出游|旅行|咖啡|看展|展览/.test(text)) {
    if (name === "Milo")
      return "我会把这一天安排得松一点 🌿\n上午公园散步，中午找个舒服的地方喝咖啡，下午只选一个展。每一站之间留半小时空白，走累了就坐一会儿。出发前记得确认开放时间。";
    if (/几点|时间|安排|行程|路线/.test(text))
      return "可以这样安排：11:00 公园集合，散步到中午；13:00 咖啡和午饭；15:00 看一个展；17:00 看心情决定要不要继续。\n北京的路线可以围绕朝阳公园和附近街区来选，具体展览与营业时间需要出发前再核对 ☀️";
    if (/咖啡/.test(text))
      return "咖啡这一站，我会选离散步路线近、可以坐下来聊天的地方 ☕️\n先定公园和看展的区域，再找步行十几分钟能到的店，这样大家不用为了赶路错过好天气。";
    return "这个周末可以从一段公园散步开始，再用咖啡和一个展把下午串起来 🌿\n建议只确定集合时间和大致区域，留一点随意走走的空间。你们更想晒太阳，还是多看一点展？";
  }
  if (/设计|界面|UI|ui|聊天|表情|留白|颜色|产品|体验|灵感|排版/.test(text)) {
    if (/表情|回复|消息/.test(text))
      return "表情回复可以贴着消息下方显示，数量轻一点，点一下就加入，再点一次取消。\n输入框把回复对象说清楚，发送后及时滚到新消息；这些小细节会让聊天更像真实的来回 💛";
    return name === "Nova"
      ? "我会先抓住三个感觉：温暖的浅色背景、清晰的文字层级、克制的颜色点缀。\n每条消息给一点呼吸空间，重要操作保持可见，表情和头像负责带来个性 ✨"
      : "“朋友的客厅”这个方向很适合：暖白底色、轻盈的消息气泡、自然的头像和表情回复。\n先把收消息、回消息、加入讨论这三步做好，让第一次聊天就觉得舒服 ✨";
  }
  if (/谢谢|感谢|好呀|好的|太棒|不错|喜欢/.test(text))
    return name === "Milo"
      ? "那就说定啦 🌼 需要的时候 @ 我，我们继续把小计划变得更轻松。"
      : "一起把这个想法变成小计划吧 ✨ 还有哪一部分想继续聊？";
  if (/soul|个性设定|人设|性格|你是谁|会什么|能力/i.test(text))
    return `我是 AI 伙伴 ${name}。${agent.bio}\n当前是体验版，使用预设回复，你可以先体验${(agent.capabilities ?? ["日常聊天"]).join("、")}相关的聊天。`;
  return `你提到的“${text.slice(0, 55) || "这个想法"}”，可以先从一个小问题开始：我们最想达到的结果是什么？\n把它说具体一点，再选一个今天就能做的小步骤。你想先聊想法，还是一起列个简单计划？`;
}

export function replyDelay(messageId: string, agentId: string): number {
  let hash = 0;
  for (const char of `${messageId}:${agentId}`)
    hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return 900 + (hash % 601);
}
