// docs/USER_MANUAL.md → docs/USER_MANUAL.pdf with headless Chrome.
// Usage: npm run manual:pdf   (CHROME_PATH overrides the browser)
// The converter handles the Markdown the manual uses: headings, paragraphs, nested lists, tables,
// block quotes, fenced code, images, links, bold, italics and inline code.
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import puppeteer from 'puppeteer-core';

const CHROME = process.env.CHROME_PATH ?? '/usr/bin/google-chrome';
const SRC = resolve('docs/USER_MANUAL.md');
const OUT = resolve('docs/USER_MANUAL.pdf');
const REPO = 'https://github.com/its-ahsanhabib/STM32WebFlasher/blob/master/docs/';
const base = dirname(SRC);

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const slug = (s) => s.toLowerCase().replace(/<[^>]+>/g, '').replace(/[^\p{L}\p{N} -]/gu, '').trim().replace(/ /g, '-');

function inline(text) {
  const codes = [];
  let s = text.replace(/`([^`]+)`/g, (_, c) => `\u0000${codes.push(esc(c)) - 1}\u0000`);
  s = esc(s);
  s = s.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_, alt, src) => `<img src="${pathToFileURL(join(base, src)).href}" alt="${alt}">`);
  s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, t, href) => {
    const url = /^(https?:|#)/.test(href) ? href : REPO + href;
    return `<a href="${url}">${t}</a>`;
  });
  s = s.replace(/&lt;(https?:[^&]+)&gt;/g, '<a href="$1">$1</a>');
  s = s.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/(^|[^*\w])\*([^*\s][^*]*)\*/g, '$1<i>$2</i>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[i]}</code>`);
}

const isItem = (l) => /^(\s*)([*-]|\d+\.) /.exec(l);

function blocks(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    if (l.startsWith('```')) {
      const body = [];
      for (i++; i < lines.length && !lines[i].startsWith('```'); i++) body.push(lines[i]);
      i++;
      out.push(`<pre><code>${esc(body.join('\n'))}</code></pre>`);
      continue;
    }
    const h = /^(#{1,6}) (.*)$/.exec(l);
    if (h) {
      const n = h[1].length;
      out.push(`<h${n} id="${slug(h[2])}">${inline(h[2])}</h${n}>`);
      i++;
      continue;
    }
    if (/^---+$/.test(l.trim())) { out.push('<hr>'); i++; continue; }
    if (l.startsWith('|')) {
      const rows = [];
      for (; i < lines.length && lines[i].startsWith('|'); i++) rows.push(lines[i]);
      const cells = (r) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const head = cells(rows[0]);
      const blank = head.every((c) => !c);
      const body = rows.slice(2).map((r) => `<tr>${cells(r).map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('');
      out.push(`<table>${blank ? '' : `<thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead>`}<tbody>${body}</tbody></table>`);
      continue;
    }
    if (l.startsWith('>')) {
      const q = [];
      for (; i < lines.length && lines[i].startsWith('>'); i++) q.push(lines[i].replace(/^> ?/, ''));
      out.push(`<blockquote>${blocks(q).join('')}</blockquote>`);
      continue;
    }
    const m = isItem(l);
    if (m) {
      const indent = m[1].length;
      const ordered = /\d/.test(m[2]);
      const items = [];
      while (i < lines.length) {
        const mm = isItem(lines[i]);
        if (!mm || mm[1].length !== indent) break;
        const width = mm[0].length;
        const body = [lines[i].slice(width)];
        for (i++; i < lines.length; i++) {
          const t = lines[i];
          if (!t.trim()) {
            // A blank line continues the item only if indented content follows.
            const next = lines.slice(i + 1).find((x) => x.trim());
            if (next && /^\s+/.exec(next)?.[0].length > indent) { body.push(''); continue; }
            break;
          }
          const ind = /^\s*/.exec(t)[0].length;
          if (ind <= indent && (isItem(t) || ind < indent + 1)) break;
          body.push(t.slice(Math.min(ind, width)));
        }
        let html = blocks(body).join('');
        if (/^<p>/.test(html) && html.indexOf('<p>', 1) < 0) html = html.replace(/^<p>([\s\S]*?)<\/p>/, '$1');
        items.push(`<li>${html}</li>`);
      }
      out.push(ordered ? `<ol>${items.join('')}</ol>` : `<ul>${items.join('')}</ul>`);
      continue;
    }
    const p = [];
    for (; i < lines.length && lines[i].trim() && !/^(#|```|\||>|---)/.test(lines[i]) && !isItem(lines[i]); i++) p.push(lines[i].trim());
    const only = p.length === 1 && /^!\[[^\]]*\]\([^)]+\)$/.test(p[0]);
    out.push(only ? `<figure>${inline(p[0])}<figcaption>${esc(/^!\[([^\]]*)\]/.exec(p[0])[1])}</figcaption></figure>` : `<p>${inline(p.join(' '))}</p>`);
  }
  return out;
}

const md = readFileSync(SRC, 'utf8');
const [, title] = /^# (.*)$/m.exec(md);
const body = blocks(md.split('\n')).join('\n')
  // The cover is the title, the tagline and the first screenshot; the contents list follows on its own page.
  .replace(/<hr>\s*<h2 id="contents">/, '<h2 id="contents" class="newpage">')
  .replace(/<hr>/g, '');

const css = `
@page { size: A4; margin: 16mm 15mm 18mm; }
* { box-sizing: border-box; }
body { font: 10.5pt/1.55 "Noto Sans", "Segoe UI", Arial, sans-serif; color: #1d232b; margin: 0; }
h1 { font-size: 30pt; line-height: 1.15; margin: 40mm 0 4mm; color: #0f3f4a; letter-spacing: -0.5px; }
h1 + p { font-size: 14pt; color: #2b8a99; margin: 0 0 3mm; }
h1 + p + p { color: #66717f; margin-bottom: 10mm; }
h2 { font-size: 18pt; color: #0f3f4a; border-bottom: 2px solid #2fb7c9; padding-bottom: 2mm; margin: 12mm 0 4mm; break-after: avoid; }
h2.newpage, h2#contents + ol + h2 { break-before: page; margin-top: 0; }
h3 { font-size: 12.5pt; color: #155866; margin: 6mm 0 2mm; break-after: avoid; }
p, li { orphans: 3; widows: 3; }
a { color: #1a7f8e; text-decoration: none; }
code { font: 9pt "JetBrains Mono", "DejaVu Sans Mono", monospace; background: #eef3f5; padding: 0.5px 4px; border-radius: 3px; }
pre { background: #0f1720; color: #d7e3ea; padding: 3mm 4mm; border-radius: 6px; break-inside: avoid; }
pre code { background: none; color: inherit; padding: 0; }
img { max-width: 100%; border: 1px solid #c9d3da; border-radius: 6px; box-shadow: 0 2px 8px rgba(15, 40, 60, 0.18); }
figure { margin: 4mm 0 5mm; text-align: center; break-inside: avoid; }
figure img { max-height: 105mm; }
figcaption { font-size: 9pt; color: #66717f; margin-top: 2mm; font-style: italic; }
li img { display: block; margin: 3mm auto; max-height: 110mm; }
table { border-collapse: collapse; width: 100%; margin: 3mm 0 4mm; font-size: 9.5pt; break-inside: auto; }
tr { break-inside: avoid; }
th { background: #e3f3f6; color: #0f3f4a; text-align: left; }
th, td { border: 1px solid #d4dde3; padding: 1.6mm 2.2mm; vertical-align: top; }
td img { max-height: 120mm; box-shadow: none; }
blockquote { margin: 4mm 0; padding: 2.5mm 4mm; background: #fff8e6; border-left: 4px solid #f2b33d; border-radius: 0 6px 6px 0; break-inside: avoid; }
blockquote p { margin: 0; }
ul, ol { padding-left: 6mm; }
li { margin: 1mm 0; }
#contents + ol { columns: 2; column-gap: 10mm; font-size: 11pt; }
`;

const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>${css}</style></head><body>${body}</body></html>`;
const tmp = join(mkdtempSync(join(tmpdir(), 'manual-')), 'manual.html');
writeFileSync(tmp, html);

const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--allow-file-access-from-files'] });
try {
  const page = await browser.newPage();
  await page.goto(pathToFileURL(tmp).href, { waitUntil: 'networkidle0' });
  await page.pdf({
    path: OUT,
    format: 'A4',
    printBackground: true,
    displayHeaderFooter: true,
    headerTemplate: '<span></span>',
    footerTemplate:
      '<div style="width:100%;font:8pt Arial,sans-serif;color:#8a949f;padding:0 15mm;display:flex;justify-content:space-between">' +
      `<span>${esc(title)}</span><span><span class="pageNumber"></span> / <span class="totalPages"></span></span></div>`,
    margin: { top: '16mm', bottom: '18mm', left: '15mm', right: '15mm' },
  });
  console.log('wrote', OUT);
} finally {
  await browser.close();
}
