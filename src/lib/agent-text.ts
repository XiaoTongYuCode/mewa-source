import type { Principal } from "../types.js";

/** Remove echoed transport metadata outside code blocks before it reaches chat. */
export function stripAgentMessageMetadata(text: string): string {
  const marker = '[消息元数据，仅供定位、时序与理解社交回应：';
  const lines = text.split('\n');
  let fence: string | undefined;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trimStart();
    const delimiter = line.match(/^(`{3,}|~{3,})/)?.[1];
    if (delimiter) {
      if (!fence) fence = delimiter;
      else if (delimiter[0] === fence[0] && delimiter.length >= fence.length) fence = undefined;
    }
    if (!fence && line.startsWith(marker)) return lines.slice(0, index).join('\n').trimEnd();
  }
  return text;
}

/** Remove this speaker's legacy labels, preserving ordinary bracketed text and links. */
export function normalizeAgentText(
  text: string,
  agent: Pick<Principal, "id" | "name">,
): string {
  const labels = [...new Set([agent.name, agent.id])]
    .filter(Boolean)
    .flatMap((name) => [`[${name}]`, `【${name}】`])
    .sort((a, b) => b.length - a.length);
  let remaining = stripAgentMessageMetadata(text).trim();
  while (true) {
    const label = labels.find((candidate) => remaining.startsWith(candidate));
    if (!label) return remaining;
    const after = remaining.slice(label.length).trimStart();
    // An exact name can also be a Markdown link label or a reference definition.
    if (
      label.startsWith("[") &&
      (after.startsWith("(") || after.startsWith(":") ||
        (after.startsWith("[") && !labels.some((candidate) => after.startsWith(candidate))))
    ) return remaining;
    remaining = after;
  }
}
