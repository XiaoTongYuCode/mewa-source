/** Split conversational paragraphs without cutting fenced code or loose lists in half. */
export function messageParagraphs(text: string): string[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const paragraphs: string[] = [];
  let current: string[] = [];
  let fence: { marker: string; length: number } | undefined;
  let list = false;
  const isList = (line: string) => /^\s*(?:[-*+•]|\d+[.)])\s+\S/.test(line);
  const flush = () => {
    const paragraph = current.join("\n");
    if (paragraph.trim()) paragraphs.push(paragraph);
    current = [];
    list = false;
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      if (!fence) fence = { marker: marker[1][0], length: marker[1].length };
      else if (marker[1][0] === fence.marker && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      current.push(line);
      continue;
    }
    if (!line.trim() && !fence) {
      let next = index + 1;
      while (next < lines.length && !lines[next].trim()) next++;
      const following = lines[next] ?? "";
      const previous = current.at(-1) ?? "";
      const continuesBlock = (list && (isList(following) || /^(?: {2,}|\t)\S/.test(following)))
        || (/^ {0,3}>/.test(previous) && /^ {0,3}>/.test(following))
        || (/^(?: {4}|\t)/.test(previous) && /^(?: {4}|\t)/.test(following));
      if (continuesBlock) current.push(...lines.slice(index, next));
      else flush();
      index = next - 1;
      continue;
    }
    if (!fence && isList(line)) list = true;
    current.push(line);
  }
  flush();
  return paragraphs;
}
