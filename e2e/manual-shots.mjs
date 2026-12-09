// Screenshots for docs/USER_MANUAL.md: the built app in headless Chrome, driven against the simulators.
// Usage: npm run build && npm run manual:shots   (CHROME_PATH overrides the browser)
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { preview } from 'vite';
import puppeteer from 'puppeteer-core';

const CHROME = process.env.CHROME_PATH ?? '/usr/bin/google-chrome';
const OUT = resolve('docs/manual/img');
const ELF = resolve('docs/manual/demo-firmware.elf');
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = await preview({ preview: { port: 0, host: '127.0.0.1' }, logLevel: 'warn' });
const url = server.resolvedUrls.local[0];
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
const page = await browser.newPage();
const W = 1366;
const H = 860;
await page.setViewport({ width: W, height: H, deviceScaleFactor: 1 });
await page.evaluateOnNewDocument(() => localStorage.clear());
// Answer prompts (the saved-command label) and confirmations.
page.on('dialog', (d) => void (d.type() === 'prompt' ? d.accept('Status') : d.accept()));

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
/** Choose an option of the visible <select> whose label text contains `label`. */
const choose = (label, value) =>
  page.evaluate((l, v) => {
    const sel = [...document.querySelectorAll('label')].find((x) => x.offsetParent && x.textContent.includes(l))?.querySelector('select');
    const opt = [...sel.options].find((o) => o.textContent.includes(v) || o.value === v);
    sel.value = opt.value;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  }, label, value);
const connectButton = async () => {
  for (const b of await page.$$('aside button')) {
    if (await b.evaluate((x) => x.offsetParent !== null && /^(Connect|Disconnect)$/.test(x.textContent.trim()))) return b;
  }
  throw new Error('no connect button');
};
const shot = async (name, el) => {
  if (el) {
    const h = typeof el === 'string' ? await page.$(el) : el;
    await h.screenshot({ path: join(OUT, `${name}.png`) });
  } else await page.screenshot({ path: join(OUT, `${name}.png`) });
  console.log('saved', name);
};
const scrollTop = () => page.evaluate(() => { document.querySelector('main').scrollTop = 0; });

try {
  await page.goto(url, { waitUntil: 'networkidle0' });
  await page.waitForSelector('.logo');
  await shot('01-start');
  await shot('02-connection-stlink', 'aside .card');
  await click('UART');
  await checkbox('Auto-enter bootloader');
  await shot('03-connection-uart', 'aside .card');
  await click('USB DFU');
  await shot('04-connection-dfu', 'aside .card');

  // Simulator: connect, load the demo ELF, program.
  await click('Simulator');
  await (await connectButton()).click();
  await waitLog(/Connected: STM32/);
  await shot('05-connected', 'aside');
  const input = await page.$('.view input[type=file]');
  await input.uploadFile(ELF);
  await page.waitForFunction(() => document.body.textContent.includes('demo-firmware.elf'));
  await shot('06-program-loaded');
  await click('Start Programming');
  await waitLog(/Verify OK/, 30000);
  await sleep(300);
  await shot('07-program-done');
  await shot('08-log', 'footer');

  // Memory
  await click('Memory', 'nav');
  await click('Read', '.view');
  await waitLog(/Read .*done|Read done|bytes/i).catch(() => sleep(1500));
  await sleep(500);
  await shot('09-memory');

  // Erase
  await click('Erase', 'nav');
  for (const i of [2, 3, 4]) await page.evaluate((n) => document.querySelectorAll('.sector input')[n].click(), i);
  await shot('10-erase');

  // Option bytes
  await click('Option Bytes', 'nav');
  await click('Read option bytes');
  await page.waitForSelector('table.obtable');
  await page.evaluate(() => {
    const row = [...document.querySelectorAll('table.obtable tr')].find((r) => r.querySelector('input[type=checkbox]'));
    row.querySelector('input[type=checkbox]').click();
  });
  await sleep(200);
  await shot('11-option-bytes');

  // SWO, with plot and profiler. Fold the log away for room.
  await click('▾ Hide');
  await click('SWO', 'nav');
  await checkbox('PC sampling');
  await click('Start capture');
  await page.waitForFunction(() => document.querySelectorAll('.swobody > div').length > 20, { timeout: 10000 });
  await sleep(1500);
  await shot('12-swo');
  await click('📈 Plot');
  await page.select('.plotpanel select', '5'); // Window: All
  await sleep(2000);
  await shot('13-swo-plot');
  await click('📈 Plot');
  await click('⏱ Profile');
  await sleep(2500);
  await shot('14-swo-profile');
  await click('Stop');
  await click('⏱ Profile');

  // Serial monitor
  await click('Serial', 'nav');
  await page.select('.view.serial select', 'sim');
  await click('Connect', '.view.serial');
  await sleep(4000);
  await shot('15-serial');
  await click('📈 Plot');
  await page.select('.plotpanel select', '5');
  await sleep(3000);
  await shot('16-serial-plot');
  await click('📈 Plot');
  await click('Highlight');
  await page.type('.rules input', 'timeout|link down');
  await click('Add', '.rules');
  await page.type('.sendbar input', 'status');
  await click('+ Save command');
  await page.evaluate(() => { const i = document.querySelector('.sendbar input'); i.select(); });
  await page.keyboard.press('Backspace');
  await sleep(1500);
  await shot('17-serial-highlight');
  await click('Highlight');
  await click('Hex: off');
  await sleep(800);
  await shot('18-serial-hex');
  await click('Hex: on');
  await page.type('.sendbar input', 'fault');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => /HardFault|BusFault/.test(document.querySelector('.faultpanel')?.textContent ?? ''), { timeout: 10000 });
  await sleep(300);
  await shot('19-serial-fault');
  await click('Disconnect', '.view.serial');

  await click('▴ Show');
  // Setup
  await click('Setup', 'nav');
  await scrollTop();
  await shot('20-setup');

  // Readout-protected target: the danger zone.
  await (await connectButton()).click();
  await sleep(300);
  await choose('Virtual target', 'readout-protected');
  await (await connectButton()).click();
  await waitLog(/protect/i, 15000).catch(() => sleep(1500));
  await click('Erase', 'nav');
  await sleep(300);
  await page.evaluate(() => { const m = document.querySelector('main'); m.scrollTop = m.scrollHeight; });
  await sleep(200);
  await shot('21-erase-rdp');

  // Tablet and phone
  await page.setViewport({ width: 820, height: 1100, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  await click('Program', 'nav');
  await sleep(300);
  await shot('22-tablet');
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await page.waitForSelector('.logo'); // the switch to a mobile viewport reloads the page
  await click('Simulator');
  await (await connectButton()).click();
  await waitLog(/Connected: STM32/); // the connection panel folds away once connected
  await click('▾ Hide');
  await sleep(300);
  await shot('23-phone');
  await click('Serial', 'nav');
  await page.select('.view.serial select', 'sim');
  await click('Connect', '.view.serial');
  await sleep(2500);
  await page.evaluate(() => { const m = document.querySelector('main'); m.scrollTop = m.scrollHeight; });
  await sleep(300);
  await shot('24-phone-serial');
} catch (e) {
  console.error(e);
  await page.screenshot({ path: join(mkdtempSync(join(tmpdir(), 'shots-')), 'fail.png') });
  process.exitCode = 1;
} finally {
  await browser.close();
  server.httpServer.close();
}
