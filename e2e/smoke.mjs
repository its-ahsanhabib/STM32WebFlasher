// End-to-end smoke test: the built app in headless Chrome, driven against the simulators.
// Usage: npm run build && npm run e2e   (CHROME_PATH overrides the browser, E2E_SHOTS=dir saves screenshots)
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { preview } from 'vite';
import puppeteer from 'puppeteer-core';

const CHROME = process.env.CHROME_PATH ?? '/usr/bin/google-chrome';
const SHOTS = process.env.E2E_SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = await preview({ preview: { port: 0, host: '127.0.0.1' }, logLevel: 'warn' });
const url = server.resolvedUrls.local[0];
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 1000 });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => m.type() === 'error' && errors.push(`${m.text()}${m.location()?.url ? ` (${m.location().url})` : ''}`));
page.on('requestfailed', (r) => errors.push(`request failed: ${r.url()} ${r.failure()?.errorText ?? ''}`));
await page.evaluateOnNewDocument(() => localStorage.clear());

let serverOpen = true;
async function stopServer() {
  if (!serverOpen) return;
  serverOpen = false;
  const closed = new Promise((r) => server.httpServer.close(r));
  server.httpServer.closeAllConnections();
  await closed;
}

const results = [];
async function step(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push(`ok   ${name} (${Date.now() - t0} ms)`);
  } catch (e) {
    results.push(`FAIL ${name}: ${e.message}`);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `fail-${name.replace(/\W+/g, '-')}.png`) });
    throw e;
  }
}
/** A visible button whose text is, starts with or ends with `text`. */
async function button(text, scope = '') {
  for (const e of await page.$$(`${scope} button`)) {
    const ok = await e.evaluate((x, t) => {
      const s = x.textContent.trim();
      return x.offsetParent !== null && (s === t || s.startsWith(t) || s.endsWith(t));
    }, text);
    if (ok) return e;
  }
  throw new Error(`no button "${text}"`);
}
const click = async (text, scope) => (await button(text, scope)).click();
const waitLog = (re, timeout = 15000) =>
  page.waitForFunction((src) => new RegExp(src).test(document.querySelector('.logbody')?.textContent ?? ''), { timeout }, re.source);
const checkbox = (label) =>
  page.evaluate((l) => [...document.querySelectorAll('label.check')].find((x) => x.offsetParent && x.textContent.includes(l)).querySelector('input').click(), label);

try {
  await step('page loads', async () => {
    await page.goto(url, { waitUntil: 'networkidle0' });
    await page.waitForSelector('.logo');
  });

  await step('connect to the simulated target', async () => {
    await click('Simulator');
    for (const b of await page.$$('button')) {
      if (await b.evaluate((x) => x.offsetParent !== null && x.textContent.trim() === 'Connect' && !x.closest('.view'))) {
        await b.click();
        break;
      }
    }
    await waitLog(/Connected: STM32/);
  });

  await step('program and verify a .bin', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stm32wf-e2e-'));
    const file = join(dir, 'blink.bin');
    writeFileSync(file, Uint8Array.from({ length: 6000 }, (_, i) => (i * 7) & 0xff));
    const input = await page.$('.view input[type=file]');
    await input.uploadFile(file);
    await page.waitForFunction(() => document.body.textContent.includes('blink.bin'));
    await click('Start Programming');
    await waitLog(/Verify OK/, 30000);
  });

  await step('SWO capture, plot and profiler', async () => {
    await click('SWO');
    await checkbox('PC sampling');
    await click('Start capture');
    await page.waitForFunction(() => document.querySelectorAll('.swobody > div').length > 5, { timeout: 10000 });
    await click('📈 Plot');
    await click('⏱ Profile');
    await page.waitForFunction(
      () => {
        const rows = [...document.querySelectorAll('.proftable tbody tr')].map((r) => r.textContent);
        return rows.some((r) => r.startsWith('SysTick')) && rows.some((r) => r.startsWith('0x08000400'));
      },
      { timeout: 10000 },
    );
    await page.waitForSelector('.plotpanel canvas');
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'swo.png') });
    await click('Stop');
  });

  await step('serial monitor with the simulated port, fault decoder', async () => {
    await click('Serial');
    await page.select('.view.serial select', 'sim');
    await click('Connect', '.view.serial');
    await page.waitForFunction(() => document.querySelectorAll('.view.serial .mline').length > 3, { timeout: 10000 });
    await page.type('.sendbar input', 'fault');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => /HardFault|BusFault/.test(document.querySelector('.faultpanel')?.textContent ?? ''), { timeout: 10000 });
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'serial.png') });
    await click('Disconnect', '.view.serial');
  });

  await step('phone width: tabs fit with no sideways scrolling', async () => {
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    for (const tab of ['Program', 'Memory', 'Erase', 'Option Bytes', 'SWO', 'Serial', 'Setup']) {
      await click(tab, 'nav');
      await sleep(100);
      const over = await page.evaluate(() => {
        const main = document.querySelector('main');
        return Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, main.scrollWidth - main.clientWidth);
      });
      if (over > 0) throw new Error(`${tab} is ${over}px wider than the screen`);
    }
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'phone.png') });
    await page.setViewport({ width: 1440, height: 1000 });
  });

  await step('installable, and works offline once loaded', async () => {
    const manifest = await page.evaluate(async () => (await fetch(document.querySelector('link[rel=manifest]').href)).json());
    if (!manifest.icons.some((i) => i.sizes === '512x512') || manifest.display !== 'standalone') throw new Error('manifest incomplete');
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.reload({ waitUntil: 'networkidle0' });
    // Wait until the worker controls the page and has cached the page and every asset it loaded:
    // on a slow runner the cache writes can still be running when the network goes idle.
    await page.waitForFunction(
      async () => {
        if (!navigator.serviceWorker.controller) return false;
        const urls = [new URL('./', location.href).href, ...[...document.querySelectorAll('script[src], link[rel=stylesheet], link[rel=modulepreload]')].map((e) => e.src || e.href)];
        for (const u of urls) if (!(await caches.match(u, { ignoreVary: true }))) return false;
        return true;
      },
      { polling: 100, timeout: 15000 },
    );
    await stopServer(); // the server is gone: everything has to come from the cache
    await page.setOfflineMode(true);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.logo', { timeout: 10000 }).catch(async (e) => {
      const seen = await page.evaluate(() => `${location.href} | ${document.title} | ${document.body?.innerText.slice(0, 200)}`).catch(() => '?');
      throw new Error(`${e.message} (page showed: ${seen})`);
    });
    await click('SWO'); // the app runs, not just the cached HTML
  });

  await step('no page errors', async () => {
    await sleep(200);
    if (errors.length) throw new Error(errors.join(' | '));
  });
} catch {
  process.exitCode = 1;
} finally {
  console.log(results.join('\n'));
  await browser.close();
  await stopServer();
}
