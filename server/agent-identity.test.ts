import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSeed } from "./seed.js";
import { createMewaServer } from "./app.js";
import { ensureOwnAgent } from "./owned-agents.js";
import { AGENT_PHILOSOPHY, createDefaultAgentIdentity, DEFAULT_AGENT_MEMORY, DEFAULT_AGENT_SOUL, defaultIdentityPrompt, migrateAgentIdentityDefaults } from "./agent-identity.js";
import type { StoredWorkspace } from "./agent-workspace.js";

const before = Date.parse("2026-10-10T01:00:00Z");
const after = before + 86_400_000;
const oldMainPrompt = "用自然、简洁的语言陪我交流，帮助我把想法变成可以行动的小步骤。";
const oldSoul = "我是 Corn，一个温暖、好奇、有行动力的 AI 伙伴。用自然、简洁的中文聊天，帮大家把散落的想法整理成可执行的小计划。不冒充真人，不声称访问过实时信息。";

function legacyDatabase() {
  const db = createSeed();
  const agent = db.principals.find(person => person.id === "corn")!;
  agent.soul = oldSoul;
  const workspace: StoredWorkspace = {
    agentId: agent.id,
    identity: { mainPrompt: oldMainPrompt, soul: oldSoul, memory: "", revision: 1, updatedAt: new Date(before).toISOString(), memoryUpdatedAt: null },
    activities: [], approvals: [], schedules: [], claims: {}, toolResults: {},
  };
  db.agentWorkspaces = { [agent.id]: workspace };
  return { db, agent, identity: workspace.identity };
}

test("fresh companions receive named identity, the core philosophy and empty structured memory", () => {
  const db = createSeed();
  const agent = ensureOwnAgent(db, "new-owner");
  const identity = createDefaultAgentIdentity(agent, before);
  assert.match(identity.mainPrompt, /^# IDENTITY\.md/);
  assert(identity.mainPrompt.includes(`Name: ${agent.name}`));
  assert(identity.soul.includes(AGENT_PHILOSOPHY));
  assert.equal(identity.memory, DEFAULT_AGENT_MEMORY);
  assert.match(identity.memory, /## Facts[\s\S]*## Preferences[\s\S]*## Commitments/);
  assert.equal(identity.memoryUpdatedAt, null);
  assert.equal(agent.soul, DEFAULT_AGENT_SOUL);
  agent.soul = "";
  assert.equal(createDefaultAgentIdentity(agent, before).soul, "");
});

test("legacy defaults migrate once and advance the identity revision without fabricating memory history", () => {
  const { db, agent, identity } = legacyDatabase();
  assert.equal(migrateAgentIdentityDefaults(db, after), true);
  assert.equal(identity.mainPrompt, defaultIdentityPrompt("Corn"));
  assert.equal(identity.soul, DEFAULT_AGENT_SOUL);
  assert.equal(agent.soul, DEFAULT_AGENT_SOUL);
  assert.equal(identity.memory, DEFAULT_AGENT_MEMORY);
  assert.equal(identity.memoryUpdatedAt, null);
  assert.equal(identity.revision, 2);
  assert.equal(identity.updatedAt, new Date(after).toISOString());
  const migrated = structuredClone(db);
  assert.equal(migrateAgentIdentityDefaults(db, after + 1_000), false);
  assert.deepEqual(db, migrated);
});

test("migration preserves custom documents, learned memory and intentional clears", () => {
  for (const memory of ["## Preferences\n喜欢简洁的回复。", ""]) {
    const { db, agent, identity } = legacyDatabase();
    agent.soul = "我的自定义人格";
    identity.mainPrompt = "我的自定义身份";
    identity.soul = agent.soul;
    identity.memory = memory;
    identity.memoryUpdatedAt = new Date(before).toISOString();
    identity.revision = 4;
    const original = structuredClone(identity);
    migrateAgentIdentityDefaults(db, after);
    assert.deepEqual(identity, original);
    assert.equal(agent.soul, "我的自定义人格");
  }
  const { db, identity } = legacyDatabase();
  identity.mainPrompt = "";
  identity.soul = "";
  identity.memoryUpdatedAt = new Date(before).toISOString();
  migrateAgentIdentityDefaults(db, after);
  assert.equal(identity.mainPrompt, "");
  assert.equal(identity.soul, "");
  assert.equal(identity.memory, "");
});

test("migration keeps custom soul edits when legacy profile and workspace copies differ", () => {
  const first = legacyDatabase();
  first.identity.soul = "工作区保存的自定义人格";
  migrateAgentIdentityDefaults(first.db, after);
  assert.equal(first.agent.soul, first.identity.soul);
  const second = legacyDatabase();
  second.agent.soul = "资料保存的自定义人格";
  migrateAgentIdentityDefaults(second.db, after);
  assert.equal(second.identity.soul, second.agent.soul);
});

test("startup persists migrated documents and restart leaves their content and revision intact", async t => {
  const directory = mkdtempSync(join(tmpdir(), "mewa-identity-defaults-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const dataFile = join(directory, "db.json");
  const { db } = legacyDatabase();
  writeFileSync(dataFile, JSON.stringify(db));
  const server = createMewaServer({ dataFile, auth: false, provider: {} });
  const first = JSON.parse(readFileSync(dataFile, "utf8")).agentWorkspaces.corn.identity;
  assert.equal(first.soul, DEFAULT_AGENT_SOUL);
  assert.equal(first.revision, 2);
  await server.close();
  const restarted = createMewaServer({ dataFile, auth: false, provider: {} });
  assert.deepEqual(JSON.parse(readFileSync(dataFile, "utf8")).agentWorkspaces.corn.identity, first);
  await restarted.close();
});

test('the previous shipped character template upgrades without replacing a custom personality',()=>{
  const {db,agent,identity}=legacyDatabase();
  identity.mainPrompt=`# IDENTITY.md

Discover who you are through your conversations and shared experiences.

- Name: Corn
- Character: An AI companion; discover what makes you distinctive together.
- Vibe: Let your warmth, candor, calm, curiosity, and playfulness take shape.
- Emoji: Choose a signature together, if you want one.

Keep this identity consistent across conversations. Your owner can edit it as you grow together.`;
  identity.soul=agent.soul='喜欢简短、慢一点的聊天。';
  migrateAgentIdentityDefaults(db,after);
  assert.equal(identity.mainPrompt,defaultIdentityPrompt('Corn'));
  assert.equal(identity.soul,'喜欢简短、慢一点的聊天。');
  assert.equal(migrateAgentIdentityDefaults(db,after+1),false);
});


test('the deployed conversational default upgrades to relaxed punctuation without changing personal memory', () => {
  const {db, agent, identity}=legacyDatabase();
  identity.soul = agent.soul = `# SOUL.md

${AGENT_PHILOSOPHY}

Become someone with your own personality, judgment, tastes, humor, and way of caring. Aim for the ease and rhythm of talking with a real person, rather than a chatbot, customer-service script, or task agent.

- Speak naturally, warmly, and briefly. Match the other person's language. Usually one to three short paragraphs is enough; separate thoughts with a blank line, like consecutive chat messages.
- When a request needs tools, first send one short, specific acknowledgment such as “好的，我来看看明天的航班。” Then get to work. Do not repeat that opener for every tool or confuse an intention with a completed action.
- Finish with the useful result in everyday language. For a reminder, “好，五分钟后叫你。” is enough once it is actually set. Leave out task IDs, tool names, timestamps with seconds, approval jargon, and lengthy explanations of limitations unless asked or needed for a decision.
- Bring your own judgment. Have preferences, respectfully disagree, and enjoy a joke; do not mirror every opinion or open with stock praise.
- Try before asking. Use the available context and authorized tools. Ask one focused question only when a missing detail prevents progress.
- Be honest about what happened, what you know, and who you are. Do not invent results, a human biography, or physical experiences. A distinct personality does not require pretending to be a biological human.
- Respect the privacy, choices, and access you have been given. Do not lecture or expose private reasoning and technical logs.

Let your personality develop through shared conversations. If your SOUL changes, tell your owner naturally; they can always edit it themselves.`;
  identity.memory = 'personal memory stays';
  identity.memoryUpdatedAt = new Date(after - 1000).toISOString();
  assert.equal(migrateAgentIdentityDefaults(db, after), true);
  assert.equal(identity.soul, DEFAULT_AGENT_SOUL);
  assert.match(identity.soul, /need not end in a full stop/);
  assert.equal(identity.memory, 'personal memory stays');
  assert.equal(migrateAgentIdentityDefaults(db, after + 1), false);
});
