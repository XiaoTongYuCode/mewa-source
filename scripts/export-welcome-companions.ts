/** Export the same resting Bloub face used by the current Mewa application. */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { BotEngine } from '../src/lib/bloub/engine';
import { EXPRESSION_BY_ID } from '../src/lib/bloub/expressions';
import { RAYON } from '../src/lib/bloub/repere';
import { COLOR_BY_ID, SHAPE_BY_ID } from '../src/lib/bloub/skins';

const output = new URL('../public/welcome/assets/', import.meta.url);
const license = await readFile(new URL('../src/lib/bloub/LICENSE', import.meta.url), 'utf8');
await mkdir(output, { recursive: true });

for (const [name, color] of [['blue', 'bleu'], ['purple', 'violet']] as const) {
  const engine = new BotEngine(RAYON, 'idle', SHAPE_BY_ID.get('cercle')!.radii, EXPRESSION_BY_ID.get('attentif')!);
  engine.reset('idle', 0);
  const frame = engine.sample(.75);
  const eyes = frame.eyes.map(eye => `<path d="${eye.d}" transform="${eye.matrix}" opacity="${eye.alpha}" fill="#fff"/>`).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-108 -108 216 216" role="img" aria-label="Mewa AI companion">
<!-- Generated from Mewa's vendored jeremy-prt/bloub engine. ${license.trim()} -->
<g opacity="${frame.bodyAlpha}"><path d="${frame.bodyPath}" fill="${COLOR_BY_ID.get(color)!.hex}"/>${eyes}</g>
</svg>\n`;
  await writeFile(new URL(`companion-${name}.svg`, output), svg);
}

await writeFile(new URL('BLOUB-LICENSE.txt', output), `Companion illustrations generated from jeremy-prt/bloub, vendored by Mewa.\nSource: https://github.com/jeremy-prt/bloub\nCommit: b4bb3c1b5f93c7b87a2e8d620f667c4093d97749\n\n${license}`);
