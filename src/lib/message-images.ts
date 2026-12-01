import { fromMarkdown } from 'mdast-util-from-markdown';

const screenshotPath = /^\/api\/agent-platform\/browser\/[A-Fa-f0-9]{8}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{12}\/screenshot$/;
export const isMessageScreenshot = (url: string) => screenshotPath.test(url);

/** Explicit Markdown images are media, not duplicate website preview cards. */
export function markdownImageUrls(text: string): Set<string> {
  const urls = new Set<string>();
  if (!text.includes('![')) return urls;
  const tree = fromMarkdown(text);
  const definitions = new Map(tree.children.filter(node => node.type === 'definition').map(node => [node.identifier, node.url]));
  type Node = { type: string; url?: string; identifier?: string; children?: Node[] };
  const visit = (node: Node) => {
    const url = node.type === 'image' ? node.url : node.type === 'imageReference' ? definitions.get(node.identifier ?? '') : undefined;
    if (url) urls.add(url);
    node.children?.forEach(visit);
  };
  visit(tree);
  return urls;
}
