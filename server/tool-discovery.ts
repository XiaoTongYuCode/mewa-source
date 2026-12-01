import type { AgentToolDefinition } from './agent-tool-types.js';

export function discoverTools(definitions: AgentToolDefinition[], query: string) {
  const terms = query.toLowerCase().split(/[\s,，、;；]+/u).filter(Boolean);
  const all = terms.length === 0 || terms.some(term => /^(?:all|tools|全部|所有|工具|所有工具|全部工具)$/.test(term));
  const score = (tool: AgentToolDefinition) => {
    const name = tool.function.name.toLowerCase(), description = tool.function.description.toLowerCase();
    return terms.reduce((rank, term) => Math.max(rank, name === term ? 3 : name.includes(term) ? 2 : description.includes(term) ? 1 : 0), 0);
  };
  return definitions.map((tool, index) => ({ tool, index, rank: score(tool) }))
    .filter(item => all || item.rank > 0).sort((a, b) => b.rank - a.rank || a.index - b.index)
    .slice(0, 8).map(item => item.tool);
}
