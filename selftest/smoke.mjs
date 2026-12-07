import { chromium } from '/tmp/pwtools/node_modules/playwright/index.mjs';
import fs from 'node:fs';

fs.mkdirSync('/tmp/fakehome', { recursive: true });
fs.mkdirSync('/tmp/xdg-cache', { recursive: true });

const libDirs = [
  '/tmp/pwlibs/usr/lib/x86_64-linux-gnu',
  '/tmp/pwlibs/lib/x86_64-linux-gnu',
  '/tmp/pwlibs/usr/lib',
  '/tmp/pwlibs/lib',
].filter((p) => fs.existsSync(p));

const browser = await chromium.launch({
  executablePath: '/tmp/pw-browsers/chromium_headless_shell-1148/chrome-linux/headless_shell',
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--disable-breakpad'],
  env: {
    ...process.env,
    LD_LIBRARY_PATH: libDirs.join(':'),
    HOME: '/tmp/fakehome',
    XDG_CACHE_HOME: '/tmp/xdg-cache',
  },
});
const page = await browser.newPage();
await page.setContent('<title>ok</title><h1 id=x>hello</h1>');
const text = await page.textContent('#x');
const ua = await page.evaluate(() => navigator.userAgent);
console.log('SMOKE_OK', JSON.stringify({ text, ua: ua.slice(0, 100) }));
await browser.close();
