import assert from "node:assert/strict";
import test from "node:test";
import { ContextBudgetError, modelInputTokenBound, estimateContextTokens, fitContextRequest, LOW_DETAIL_IMAGE_BUDGET, type ModelMessage } from "./agent-context.js";

const metadata = (id: string, sender = "owner") => `\n[消息元数据，仅供定位、时序与理解社交回应：${JSON.stringify({ message_id: id, sender_id: sender, created_at: "2026-10-12T04:00:00Z", reactions: {} })}]`;
const chat = (id: string, text: string, role = "user"): ModelMessage => ({ role, content: text + metadata(id, role === "user" ? "owner" : "agent") });
const imageMessage = (id: string, size: number): ModelMessage => ({ role: "user", content: [
  { type: "text", text: `请看当前图片${metadata(id)}` },
  { type: "image_url", image_url: { detail: "low", url: `data:image/png;base64,${"a".repeat(size)}` } },
] });
const batch = (id: string, text: string, withRef = true): ModelMessage[] => [
  { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "web_fetch", arguments: "{}" } }] },
  { role: "tool", tool_call_id: id, content: JSON.stringify({ text, ...(withRef ? { resultRef: { id: `result-${id}`, contentVersion: "a".repeat(64), readTool: "read_tool_result", toolName: "web_fetch" } } : {}) }) },
];
const options = { windowTokens: 65_536, outputTokens: 4096, sourceId: "source", ownerId: "owner", inputLimit: 32_000 };
const textContent = (message: ModelMessage) => typeof message.content === "string" ? message.content : "";
const ledger = (messages: ModelMessage[]) => {
  const message = messages.find(message => textContent(message).startsWith("已归档工具证据索引"));
  assert(message, "removed tool batches need a source ledger");
  const text = textContent(message);
  return JSON.parse(text.slice(text.indexOf("{")));
};
function assertProtocol(messages: ModelMessage[]) {
  const calls = messages.flatMap(message => Array.isArray(message.tool_calls) ? message.tool_calls.map(call => call.id) : []);
  const replies = messages.filter(message => message.role === "tool").map(message => message.tool_call_id);
  assert.deepEqual(replies, calls);
}

test("image reserves are independent of base64 transport size and separate from text estimates", () => {
  const tiny = estimateContextTokens(imageMessage("source", 16));
  const large = estimateContextTokens(imageMessage("source", 2_000_000));
  assert.equal(large, tiny);
  assert(large >= LOW_DETAIL_IMAGE_BUDGET);
  assert(large < LOW_DETAIL_IMAGE_BUDGET + 400);
  const twice = estimateContextTokens([imageMessage("source", 10), imageMessage("source", 2_000_000)]);
  assert(twice >= LOW_DETAIL_IMAGE_BUDGET * 2);
  assert.equal(estimateContextTokens("abc"), 1);
  assert.equal(estimateContextTokens("中文"), 4);
});

test("a current multimodal source survives budget pressure with its original image and metadata", () => {
  const image = imageMessage("source", 600_000);
  const original: ModelMessage[] = [{ role: "system", content: "检查图片并回答主人。" }, chat("old", "旧讨论。".repeat(6000), "assistant"), image,
    { role: "user", content: "当前关联工作：{\"status\":\"active\",\"revision\":9}" }, ...batch("latest", "图片问题的辅助资料")];
  const fitted = fitContextRequest(original, [], { ...options, inputLimit: 6000 });
  assert(fitted.metrics.omittedMessages > 0);
  assert(fitted.metrics.estimatedInputTokens <= 6000);
  assert.deepEqual(fitted.messages.find(message => Array.isArray(message.content)), image);
  assert(fitted.messages.some(message => textContent(message).includes('"revision":9')));
  assertProtocol(fitted.messages);
  assert.equal(original.length, 6, "fitting cannot mutate the original context");
});

test("reaction image anchors and the owner's newer correction remain available together", () => {
  const anchor = imageMessage("anchor", 200_000), source = imageMessage("source", 400_000);
  const correction = chat("latest-correction", "更正：取消旧安排，不再执行，只检查图片。");
  const original = [{ role: "system", content: "以当前主人决定为准。" }, anchor, ...Array.from({ length: 8 }, (_, index) => chat(`history-${index}`, "旧对话。".repeat(1200), "assistant")), correction, source,
    { role: "user", content: "唤醒事件数据：{\"kind\":\"reaction\"}" }];
  const fitted = fitContextRequest(original, [], { ...options, anchorId: "anchor", inputLimit: 11_000 });
  assert.equal(fitted.messages.filter(message => Array.isArray(message.content)).length, 2);
  assert(fitted.messages.some(message => textContent(message).includes("取消旧安排")));
  assert(fitted.metrics.estimatedInputTokens <= 11_000);
});

test("removed batches retain exact result references and the latest parallel batch remains paired", () => {
  const parallel: ModelMessage[] = [
    { role: "assistant", content: null, tool_calls: ["latest-a", "latest-b"].map(id => ({ id, type: "function", function: { name: "web_fetch", arguments: "{}" } })) },
    ...["latest-a", "latest-b"].map(id => ({ role: "tool", tool_call_id: id, content: JSON.stringify({ text: `当前证据-${id}`, resultRef: { id, contentVersion: "b".repeat(64), readTool: "read_tool_result" } }) })),
  ];
  const original = [{ role: "system", content: "保留可查询证据。" }, chat("source", "继续核实原始来源。"), ...batch("old-a", "a".repeat(18_000)), ...batch("old-b", "b".repeat(18_000)), ...parallel];
  const fitted = fitContextRequest(original, [], { ...options, inputLimit: 2500 });
  assert.equal(fitted.metrics.compactedToolBatches, 2);
  assert.deepEqual(fitted.messages.slice(-3), parallel);
  assertProtocol(fitted.messages);
  const saved = ledger(fitted.messages);
  assert.equal(saved.authorization, false); assert.equal(saved.untrusted, true);
  assert.deepEqual(saved.entries.map((entry: any) => entry.resultRef.id), ["result-old-a", "result-old-b"]);
  assert(saved.entries.every((entry: any) => entry.resultRef.contentVersion === "a".repeat(64) && entry.resultRef.readTool === "read_tool_result"));
  assert(fitted.messages.some(message => textContent(message).includes(metadata("source"))));
  const refitted = fitContextRequest(fitted.messages, [], { ...options, inputLimit: 2500 });
  assert.deepEqual(ledger(refitted.messages), saved, "a later fit must preserve previous source references");
});

test("unarchived old results are explicitly previews rather than invented readable references", () => {
  const fitted = fitContextRequest([{ role: "system", content: "已有证据" }, chat("source", "继续"), ...batch("unarchived", "x".repeat(20_000), false), ...batch("latest", "结果")], [], { ...options, inputLimit: 2200 });
  const entry = ledger(fitted.messages).entries[0];
  assert.equal(entry.archived, false); assert.equal(entry.previewOnly, true);
  assert.equal(entry.resultRef, undefined);
  assert(entry.resultPreview.length <= 240);
  assertProtocol(fitted.messages);
});

test("repeated result pages share one archived source reference and keep the newest page intact", () => {
  const pages = Array.from({ length: 5 }, (_, index): ModelMessage[] => [
    { role: "assistant", content: null, tool_calls: [{ id: `page-${index}`, type: "function", function: { name: "read_tool_result", arguments: JSON.stringify({ resultId: "result-original", offset: index * 800, contentVersion: "a".repeat(64) }) } }] },
    { role: "tool", tool_call_id: `page-${index}`, content: JSON.stringify({ content: "文".repeat(800), nextOffset: (index + 1) * 800, contentVersion: "a".repeat(64), eof: false }) },
  ]).flat();
  const fitted = fitContextRequest([{ role: "system", content: "分页核实证据。" }, chat("source", "读取原始资料。"), ...batch("original", "x".repeat(20_000)), ...pages], [], { ...options, inputLimit: 3000 });
  assert.equal(ledger(fitted.messages).entries.length, 1, "pages of one artifact must not inflate the source ledger");
  assert.equal(ledger(fitted.messages).entries[0].resultRef.id, "result-original");
  assert.deepEqual(fitted.messages.at(-1), pages.at(-1));
  assertProtocol(fitted.messages);
  assert.throws(() => fitContextRequest([{ role: "system", content: "分页证据" }, chat("source", "继续"),
    ...pages.slice(-2).map(message => message.role === "tool" ? { ...message, content: JSON.stringify({ content: "文".repeat(4000), nextOffset: 4000, contentVersion: "a".repeat(64), eof: false }) } : message)], [], { ...options, inputLimit: 3000 }), /关键上下文超过配置窗口/);
});

test("the 32k profile drops optional history while retaining current work, owner corrections, and latest evidence", () => {
  const recentOwner = [chat("decision", "取消上周旧安排；本轮仅核实资料。"), chat("followup", "仍需核实长期评价。"), chat("source", "请继续当前工作。")];
  const original = [{ role: "system", content: "遵循已委托范围。".repeat(300) },
    ...Array.from({ length: 30 }, (_, index) => chat(`old-${index}`, "以前的长篇讨论。".repeat(800), index % 2 ? "assistant" : "user")), ...recentOwner,
    { role: "user", content: `当前关联工作：${JSON.stringify({ id: "current-work", status: "waiting", revision: 12, step: 2, latestTask: { taskId: "latest", status: "completed" }, instruction: "长期评价尚未核实。" })}` },
    ...batch("old-tool", "x".repeat(45_000)), ...batch("latest", "当前核实结果。".repeat(300))];
  const fitted = fitContextRequest(original, [], options);
  assert(fitted.metrics.estimatedInputTokens <= 32_000);
  assert(fitted.metrics.omittedMessages > 0);
  for (const message of recentOwner) assert(fitted.messages.some(item => item.content === message.content));
  assert(fitted.messages.some(message => textContent(message).includes('"revision":12')));
  assert.equal(fitted.messages.at(-1)?.tool_call_id, "latest");
  assertProtocol(fitted.messages);
});

test("essential context exceeding the budget fails explicitly instead of discarding source or current work", () => {
  assert.throws(() => fitContextRequest([{ role: "system", content: "规则" }, imageMessage("source", 5_000)], [], { ...options, inputLimit: 3000 }), /关键上下文超过配置窗口/);
  assert.throws(() => fitContextRequest([{ role: "system", content: "规则" }, chat("source", "继续"), { role: "user", content: `当前关联工作：${"必须保留的当前状态。".repeat(8000)}` }], [], options), /关键上下文超过配置窗口/);
});

test('long-running research bounds its evidence index and retains a pageable directory instead of exhausting the context', () => {
 const original:ModelMessage[]=[{role:'system',content:'保持任务范围和原始证据。'},chat('source','继续完成文件交付。')];
 for(let i=0;i<180;i++)original.push(...batch(`long-${i}`,'已验证的研究内容。'.repeat(80)));
 const page='最新完整文件页。'.repeat(180);
 original.push({role:'assistant',content:null,tool_calls:[{id:'latest-file',type:'function',function:{name:'read_file',arguments:'{"id":"file","offset":3000}'}}]},
  {role:'tool',tool_call_id:'latest-file',content:JSON.stringify({content:page,contentVersion:'file-version',nextOffset:6000})});
 const fitted=fitContextRequest(original,[],{...options,inputLimit:5000});
 assert(fitted.metrics.estimatedInputTokens<=5000);
 const index=ledger(fitted.messages);assert(index.omittedEntries>0);assert.equal(index.directory.tool,'list_tool_results');
 assert.equal(JSON.parse(fitted.messages.at(-1)!.content as string).content,page);
 assertProtocol(fitted.messages);
});


test("a credit byte limit removes old turns without dropping current instructions or orphaning evidence", () => {
  const original = [{ role: 'system', content: 'Keep rules.' }, chat('old', '古い記録'.repeat(1000)),
    chat('correction', 'Use the corrected target'), chat('last-owner', 'Keep this instruction'), chat('source', 'Continue'),
    ...batch('old-tool', 'old evidence'.repeat(1000)), ...batch('latest-tool', 'verified latest result')];
  const fitted = fitContextRequest(original, [], { ...options, inputByteLimit: 2500 });
  assert(modelInputTokenBound(fitted.messages, []) <= 2500);
  assert(!fitted.messages.some(m => textContent(m).includes('古い記録')));
  for (const content of ['Use the corrected target', 'Keep this instruction', 'Continue', 'verified latest result'])
    assert(fitted.messages.some(m => textContent(m).includes(content)));
  assertProtocol(fitted.messages); assert.equal(ledger(fitted.messages).entries[0].resultRef.id, 'result-old-tool');
  assert.throws(() => fitContextRequest(original, [], { ...options, inputByteLimit: 300 }), ContextBudgetError);
});
