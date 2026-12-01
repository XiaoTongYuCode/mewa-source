// Check repository-relative links in tracked Markdown, including README pictures.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { fromMarkdown } from 'mdast-util-from-markdown';

const root = process.cwd();
const paths = new Set(execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' })
  .split('\0').filter(file => file && existsSync(file)).map(file => resolve(file)));
const files = Array.from(paths).filter(file => file.endsWith('.md'));
const problems = [];

function check(file, url, line) {
  if (!url || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(url)) return;
  const path = decodeURIComponent(url.split(/[?#]/, 1)[0]);
  if (!path) return;
  const target = path.startsWith('/') ? resolve(root, '.' + path) : resolve(dirname(file), path);
  if (paths.has(target)) return;
  if (existsSync(target) && Array.from(paths).some(path => path.startsWith(target + sep))) return;
  problems.push(`${relative(root, file)}:${line}  ${url}`);
}

function visit(file, node) {
  const line = node.position?.start.line ?? 1;
  if (node.type === 'link' || node.type === 'image' || node.type === 'definition') check(file, node.url, line);
  if (node.type === 'html') {
    for (const match of node.value.matchAll(/\b(?:href|src|srcset)=["']([^"']+)["']/gi)) check(file, match[1], line);
  }
  for (const child of node.children ?? []) visit(file, child);
}

for (const file of files) visit(file, fromMarkdown(readFileSync(file, 'utf8')));
if (problems.length) {
  console.error(problems.join('\n'));
  process.exitCode = 1;
} else {
  console.log(`Checked relative links in ${files.length} Markdown files.`);
}
