import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { startSnapshot } from './serve';

const server = await startSnapshot(0);
try {
  const address = server.httpServer?.address();
  if (!address || typeof address === 'string') throw new Error('Snapshot server did not bind a port');
  const origin = `http://127.0.0.1:${address.port}`;
  const browser = await chromium.launch({ executablePath: process.env.MEWA_BROWSER_EXECUTABLE_PATH });
  try {
    for (const locale of ['en', 'zh-CN']) {
      for (const colorScheme of ['light', 'dark'] as const) {
        const context = await browser.newContext({
          viewport: { width: 1200, height: 970 }, deviceScaleFactor: 1.5,
          locale, colorScheme, timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce',
        });
        try {
          await context.route('**/*', route => {
            return new URL(route.request().url()).origin === origin ? route.continue() : route.abort();
          });
          const page = await context.newPage();
          await page.clock.setFixedTime(new Date('2026-10-19T13:40:00Z'));
          await page.goto(`${origin}/scripts/welcome-snapshot/index.html?lang=${locale}`);
          const finalMessage = locale === 'en' ? 'Don’t tell us yet. I think I’ve got it!' : '先别说答案，我好像懂了！';
          await page.getByText(finalMessage, { exact: true }).waitFor();
          await page.evaluate(async () => {
            await document.fonts.ready;
            await Promise.all(Array.from(document.images, image => image.decode()));
          });
          const name = `chat-${locale === 'en' ? 'en-' : ''}${colorScheme}.jpg`;
          await page.screenshot({
            path: fileURLToPath(new URL(`../../docs/screenshots/${name}`, import.meta.url)),
            type: 'jpeg', quality: 87, animations: 'disabled',
          });
        } finally {
          await context.close();
        }
      }
    }
  } finally {
    await browser.close();
  }
} finally {
  await server.close();
}
