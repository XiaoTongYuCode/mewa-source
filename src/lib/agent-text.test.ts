import assert from "node:assert/strict";
import test from "node:test";
import { normalizeAgentText } from "./agent-text.js";

const corn = { id: "corn", name: "Corn" };

test("removes repeated leading labels for this agent's exact name or id", () => {
  for (const text of ["[Corn] 你好", " [Corn] [Corn] 你好  ", "[Corn][corn]你好", "【Corn】 [corn]\n你好"])
    assert.equal(normalizeAgentText(text, corn), "你好");
  assert.equal(normalizeAgentText("[Corn] [Corn]", corn), "");
  assert.equal(normalizeAgentText("[CORN] 你好", corn), "[CORN] 你好");
});

test("preserves unrelated bracket text, Markdown links, references and body mentions", () => {
  for (const text of [
    "[Milo] 你好", "[提醒] 别忘了", "[Cornish] 你好",
    "[Corn](https://example.com)", "[Corn] (https://example.com)",
    "[Corn][docs]", "[Corn] [docs]", "[Corn][]", "[Corn]: /docs",
    "你好，[Corn] 是名字", "`[Corn]` 是标签", "```text\n[Corn]\n```",
  ]) assert.equal(normalizeAgentText(text, corn), text);
  assert.equal(normalizeAgentText("[Corn] 你好，[Corn] 是名字", corn), "你好，[Corn] 是名字");
});

test("custom names are compared literally without regex interpretation", () => {
  const agent = { name: "小伙伴 [A]+(B).*?", id: "agent-9" };
  assert.equal(normalizeAgentText("[小伙伴 [A]+(B).*?] [agent-9] 你好", agent), "你好");
  assert.equal(normalizeAgentText("[小伙伴 ABBBB] 你好", agent), "[小伙伴 ABBBB] 你好");
  assert.equal(normalizeAgentText("[Corn](https://example.com)", { name: "", id: "" }), "[Corn](https://example.com)");
});

test("echoed message metadata never becomes reply text, including an unfinished streamed suffix", () => {
  const marker = '[消息元数据，仅供定位、时序与理解社交回应：';
  for (const suffix of [marker, `${marker}{"message_id":"internal","sender_id":"corn","reactions":{}}]`, `${marker}{"message_id":\n"internal"}]`])
    assert.equal(normalizeAgentText(`合计：40.00\n${suffix}`, corn), "合计：40.00");
  const quoted = `这是代码示例：\n\`\`\`text\n${marker}{}\n\`\`\`\n示例结束`;
  assert.equal(normalizeAgentText(quoted, corn), quoted);
  assert.equal(normalizeAgentText("普通正文里提到 [消息元数据] 不会被删。", corn), "普通正文里提到 [消息元数据] 不会被删。");
});
