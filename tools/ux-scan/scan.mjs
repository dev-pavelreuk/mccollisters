#!/usr/bin/env node
// McCollister's weekly UX scan — run after the Monday updates/maintenance.
//
//   node tools/ux-scan/scan.mjs                 # scan https://mccollisters.com
//   node tools/ux-scan/scan.mjs --base http://localhost:8080 --concurrency 3
//
// Loads every URL in the Yoast sitemaps (plus a 404 probe) as a brand-new,
// logged-out visitor — so it sees NitroPack's cached pages like the public —
// at desktop (1440) and mobile (390) widths in headless Chrome. For each page
// it records errors, broken images/requests, sideways scrolling, layout shift,
// PHP notices and missing header/footer/H1, takes a full-page screenshot, and
// runs feature checks (facility search, quote embeds, forms, store list).
// Results are compared with the previous scan so anything that changed after
// this week's updates is marked NEW. Output: report.html + results.json in
// ~/Desktop/mccollisters-ux-scans/<date-time>/.
//
// No npm packages: Chrome is driven over the DevTools protocol with Node's
// built-in WebSocket (Node 22+).

import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';

// ---------------------------------------------------------------- options
const argv = process.argv.slice(2);
const opt = (name, def) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : def; };
const BASE = opt('base', 'https://mccollisters.com').replace(/\/$/, '');
const CONCURRENCY = Number(opt('concurrency', 4));
const OUT_ROOT = opt('out', join(homedir(), 'Desktop', 'mccollisters-ux-scans'));
const ONLY = opt('only', ''); // comma-separated path filter, e.g. --only /,/locations/
const CHROME = opt('chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
const HOST = new URL(BASE).host;

const VIEWPORTS = {
  desktop: { width: 1440, height: 900, mobile: false, deviceScaleFactor: 1,
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' },
  mobile: { width: 390, height: 844, mobile: true, deviceScaleFactor: 2,
    ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' },
};

// Third-party noise that isn't a site problem on its own.
const IGNORE_REQUEST = /google-analytics\.com|googletagmanager\.com|doubleclick\.net|clarity\.ms|facebook\.|linkedin\.|bing\.com|hotjar|stats\.wp\.com|nitropack\.io\/.*beacon|\/favicon\.ico$/i;

const stamp = new Date().toISOString().slice(0, 16).replace('T', '_').replace(':', '');
const OUT = join(OUT_ROOT, stamp);
mkdirSync(join(OUT, 'shots'), { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);

// ---------------------------------------------------------------- URLs
async function sitemapUrls() {
  const idx = await (await fetch(`${BASE}/sitemap_index.xml`)).text();
  const maps = [...idx.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  const urls = new Set([`${BASE}/`]);
  for (const m of maps) {
    const xml = await (await fetch(m)).text();
    for (const [, u] of xml.matchAll(/<loc>([^<]+)<\/loc>/g)) {
      if (!/\.(jpe?g|png|gif|webp|svg|pdf|kml|kmz|xml|json|txt|zip|docx?|xlsx?)$/i.test(u)) urls.add(u.replace(/^https?:\/\/[^/]+/, BASE));
    }
  }
  urls.add(`${BASE}/ux-scan-404-probe-${Date.now()}/`);
  let list = [...urls];
  if (ONLY) {
    const want = ONLY.split(',');
    list = list.filter((u) => want.includes(new URL(u).pathname));
  }
  return list;
}

// ---------------------------------------------------------------- Chrome / CDP
async function launchChrome() {
  const profile = mkdtempSync(join(tmpdir(), 'mcc-ux-scan-'));
  const port = 9400 + Math.floor(Math.random() * 400);
  const proc = spawn(CHROME, ['--headless=new', `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`,
    '--hide-scrollbars', '--no-first-run', '--no-default-browser-check', '--mute-audio', 'about:blank'], { stdio: 'ignore' });
  let ver;
  for (let i = 0; i < 40 && !ver; i++) {
    await sleep(250);
    try { ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); } catch {}
  }
  if (!ver) throw new Error('Chrome did not start');
  const ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0;
  const pending = new Map();
  const listeners = new Map(); // sessionId -> fn(method, params)
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.sessionId && listeners.has(m.sessionId)) listeners.get(m.sessionId)(m.method, m.params);
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const i = ++id;
    const timer = setTimeout(() => { pending.delete(i); reject(new Error(`CDP timeout: ${method}`)); }, 60000);
    pending.set(i, (m) => { clearTimeout(timer); m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result); });
    ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  const close = () => { try { ws.close(); } catch {} proc.kill(); setTimeout(() => rmSync(profile, { recursive: true, force: true }), 1500); };
  return { send, listeners, close };
}

// Injected before any page script: cumulative layout shift observer.
const CLS_OBSERVER = `
  window.__uxCls = 0;
  window.__uxQuoteMsgs = [];
  addEventListener('message', (e) => { if (/auto\.mccollisters\.com$/.test(e.origin)) window.__uxQuoteMsgs.push(e.data && e.data.type); });
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) if (!e.hadRecentInput) window.__uxCls += e.value;
    }).observe({ type: 'layout-shift', buffered: true });
  } catch (e) {}
`;

// Runs in the page after load + scroll; returns plain data.
const PAGE_CHECKS = `(() => {
  const vw = document.documentElement.clientWidth;
  const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'; };
  const clippedX = (el) => { for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) {
    const o = getComputedStyle(n).overflowX; if (o === 'hidden' || o === 'clip' || o === 'auto' || o === 'scroll') return true; } return false; };
  const desc = (el) => el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.') : '');

  const overflowers = [];
  const scrollW = document.documentElement.scrollWidth;
  if (scrollW > vw + 2) {
    for (const el of document.querySelectorAll('body *')) {
      const r = el.getBoundingClientRect();
      if (r.right > vw + 2 && r.width > 0 && getComputedStyle(el).position !== 'fixed' && !clippedX(el)) {
        overflowers.push(desc(el) + ' (right ' + Math.round(r.right) + 'px)');
        if (overflowers.length >= 5) break;
      }
    }
  }

  const brokenImages = [...document.images]
    .filter((i) => i.currentSrc && i.complete && i.naturalWidth === 0 && getComputedStyle(i).display !== 'none')
    .map((i) => i.currentSrc).slice(0, 10);

  const text = document.body ? document.body.innerText : '';
  const php = (text.match(/(Fatal error|Parse error|Warning|Notice|Deprecated):\\s.{0,140}on line \\d+/g) || []).slice(0, 3);
  const critical = /There has been a critical error on this website/i.test(text);

  const main = document.querySelector('main, #primary, .site-main');
  const links = [...document.querySelectorAll('a[href]')].map((a) => a.href.split('#')[0])
    .filter((h) => h.startsWith(location.origin));

  return {
    // Theme stylesheet not applied (e.g. a cache rebuild serving a half-built page): body falls back to the browser's serif font.
    unstyled: /times|serif$/i.test(getComputedStyle(document.body).fontFamily) && !/sans/i.test(getComputedStyle(document.body).fontFamily),
    title: document.title,
    h1: document.querySelectorAll('h1').length,
    header: vis(document.querySelector('.site-header, header')),
    footer: vis(document.querySelector('.site-footer, footer')),
    mainTextLength: main ? main.innerText.trim().length : 0,
    scrollWidth: scrollW, viewportWidth: vw, overflowers,
    brokenImages, php, critical,
    cls: Math.round((window.__uxCls || 0) * 1000) / 1000,
    height: document.documentElement.scrollHeight,
    loadMs: (() => { const n = performance.getEntriesByType('navigation')[0]; return n ? Math.round(n.loadEventEnd || n.duration) : null; })(),
    links: [...new Set(links)],
  };
})()`;

async function visit(browser, url, vpName) {
  const vp = VIEWPORTS[vpName];
  const { send, listeners } = browser;
  const { browserContextId } = await send('Target.createBrowserContext', { disposeOnDetach: true });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId, newWindow: true, background: false });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const s = (m, p) => send(m, p, sessionId);

  const rec = { url, path: new URL(url).pathname, viewport: vpName, status: null, consoleErrors: [], exceptions: [],
    failedRequests: [], mixedContent: [], features: {} };
  const reqUrls = new Map();
  let loaded = false;
  listeners.set(sessionId, (method, p) => {
    if (method === 'Network.requestWillBeSent') {
      reqUrls.set(p.requestId, p.request.url);
      if (url.startsWith('https:') && p.request.url.startsWith('http:') && !p.request.url.startsWith('http://127.')) rec.mixedContent.push(p.request.url);
    } else if (method === 'Network.responseReceived') {
      if (p.type === 'Document' && p.frameId && rec.status === null) rec.status = p.response.status;
      if (p.response.status >= 400 && !IGNORE_REQUEST.test(p.response.url) && p.type !== 'Document') {
        rec.failedRequests.push(`${p.response.status} ${p.response.url}`);
      }
      if (p.type === 'Document' && p.response.url !== url && p.response.status >= 400 && !p.response.url.startsWith(url)) {
        rec.failedRequests.push(`${p.response.status} ${p.response.url} (frame)`);
      }
    } else if (method === 'Network.loadingFailed') {
      const u = reqUrls.get(p.requestId) || '';
      if (!p.canceled && !/ERR_ABORTED|ERR_BLOCKED_BY_CLIENT/.test(p.errorText) && !IGNORE_REQUEST.test(u)) rec.failedRequests.push(`${p.errorText} ${u}`);
    } else if (method === 'Runtime.exceptionThrown') {
      const d = p.exceptionDetails;
      rec.exceptions.push(`${(d.exception && d.exception.description || d.text || '').split('\n')[0]} @ ${d.url || ''}:${d.lineNumber}`);
    } else if (method === 'Runtime.consoleAPICalled' && p.type === 'error') {
      const msg = p.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 300);
      const src = (p.stackTrace && p.stackTrace.callFrames[0] && p.stackTrace.callFrames[0].url) || '';
      rec.consoleErrors.push({ msg, src });
    } else if (method === 'Log.entryAdded' && p.entry.level === 'error' && p.entry.source !== 'network') {
      rec.consoleErrors.push({ msg: p.entry.text.slice(0, 300), src: p.entry.url || '' });
    } else if (method === 'Page.loadEventFired') {
      loaded = true;
    }
  });

  try {
    await Promise.all([s('Page.enable'), s('Network.enable'), s('Runtime.enable'), s('Log.enable')]);
    // Every page counts as focused and visible, so lazy loaders and input work in parallel windows.
    await s('Emulation.setFocusEmulationEnabled', { enabled: true });
    await s('Emulation.setDeviceMetricsOverride', { width: vp.width, height: vp.height, deviceScaleFactor: vp.deviceScaleFactor, mobile: vp.mobile });
    if (vp.mobile) await s('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await s('Network.setUserAgentOverride', { userAgent: vp.ua });
    await s('Page.addScriptToEvaluateOnNewDocument', { source: CLS_OBSERVER });

    await s('Page.navigate', { url });
    for (let i = 0; i < 60 && !loaded; i++) await sleep(500); // up to 30s
    if (!loaded) rec.timedOut = true;
    await sleep(2000);

    // Behave like a visitor: NitroPack holds back lazy items (including the
    // quote iframe) until it sees real input, so move the mouse and wheel-scroll.
    await s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 200, y: 200 });
    await s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 420, y: 330 });
    await s('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 420, y: 330, deltaX: 0, deltaY: 300 });
    await sleep(600);
    // Scroll through the page so lazy images, reveal animations and
    // scroll-triggered scripts run, then return to the top for the screenshot.
    await s('Runtime.evaluate', { expression: `(async () => { const h = document.documentElement.scrollHeight;
      for (let y = 0; y < h; y += innerHeight * 0.8) { scrollTo(0, y); await new Promise(r => setTimeout(r, 180)); }
      scrollTo(0, 0); await new Promise(r => setTimeout(r, 800)); })()`, awaitPromise: true });

    const res = await s('Runtime.evaluate', { expression: PAGE_CHECKS, returnByValue: true });
    Object.assign(rec, res.result.value || {});

    if (vpName === 'desktop') rec.features = await featureChecks(s, rec);

    const shotName = `${rec.path.replace(/^\/|\/$/g, '').replace(/\//g, '__') || 'home'}--${vpName}.jpg`;
    const metrics = await s('Page.getLayoutMetrics');
    const h = Math.min(Math.ceil(metrics.cssContentSize.height), 14000);
    const shot = await s('Page.captureScreenshot', { format: 'jpeg', quality: 55, captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: vp.width, height: h, scale: vp.mobile ? 0.5 : 0.5 } });
    writeFileSync(join(OUT, 'shots', shotName), Buffer.from(shot.data, 'base64'));
    rec.shot = `shots/${shotName}`;
  } catch (e) {
    rec.scanError = e.message;
  } finally {
    listeners.delete(sessionId);
    await send('Target.closeTarget', { targetId }).catch(() => {});
    await send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
  }
  return rec;
}

// ---------------------------------------------------------------- feature checks (desktop)
async function featureChecks(s, rec) {
  const ev = async (expression) => (await s('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result.value;
  const f = {};
  const path = rec.path;

  // Primary navigation is present and populated.
  f.navLinks = await ev(`document.querySelectorAll('.site-header nav a, header nav a').length`);

  // Homepage: facility search suggestions — US only, and not clipped by the hero.
  if (path === '/') {
    await ev(`(() => { const i = document.querySelector('.home-hero__facility input'); if (i) { i.scrollIntoView({block:'center'}); i.focus(); i.value = ''; } })()`);
    for (const ch of '75019') {
      await s('Input.dispatchKeyEvent', { type: 'keyDown', text: ch, key: ch });
      await s('Input.dispatchKeyEvent', { type: 'keyUp', key: ch });
      await sleep(150);
    }
    await sleep(3000);
    f.facilitySearch = await ev(`(() => {
      const items = [...document.querySelectorAll('.asl-place-results .asl-place-item')].filter(e => e.offsetParent);
      const last = items[items.length - 1];
      let lastVisible = false;
      if (last) { const r = last.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        lastVisible = !!hit && last.contains(hit); }
      return { suggestions: items.map(e => e.innerText.replace(/\\s+/g, ' ').trim()), lastVisible,
        countryRestrict: (window.asl_search_configuration || {}).country_restrict };
    })()`);
  }

  // Auto quote embed pages: iframe present, sized, and the app answered.
  // The quote app posts a resize message once it has rendered inside the iframe.
  for (let i = 0; i < 24; i++) { if (await ev(`!document.querySelector('#mcc-banner-quote-embed') || window.__uxQuoteMsgs.length > 0`)) break; await sleep(500); }
  const embed = await ev(`(() => { const f = document.querySelector('#mcc-banner-quote-embed'); if (!f) return null;
    const r = f.getBoundingClientRect(); return { src: f.src, height: Math.round(r.height), appMessages: [...new Set(window.__uxQuoteMsgs)] }; })()`);
  if (embed) f.quoteEmbed = embed;

  // Forms (contact / talk to an expert / careers etc.) render with fields.
  const forms = await ev(`[...document.querySelectorAll('main form, .site-main form')].filter(f => !f.closest('.asl-cont') && f.getAttribute('role') !== 'search')
    .map(f => ({ id: f.id || f.className.split(' ')[0] || 'form', fields: f.querySelectorAll('input:not([type=hidden]), select, textarea').length, visible: !!f.offsetParent }))`);
  if (forms.length) f.forms = forms;

  // Locations page: store list populated.
  if (/^\/locations\/?$/.test(path)) {
    await sleep(2500);
    f.storeList = await ev(`document.querySelectorAll('#asl-storelocator .sl-item, #asl-storelocator li.sl-item, .asl-cont .sl-item').length`);
  }
  return f;
}

// ---------------------------------------------------------------- issues
const isFirstParty = (u) => { try { const h = new URL(u).hostname; return h === new URL(BASE).hostname || /(^|\.)mccollisters\.com$/.test(h); } catch { return false; } };

function issuesFor(r) {
  const out = [];
  const add = (severity, code, detail) => out.push({ severity, code, detail });
  const is404Probe = r.path.includes('ux-scan-404-probe');

  if (r.scanError) add('high', 'scan-error', r.scanError);
  if (r.timedOut) add('high', 'slow-load', 'Page did not finish loading within 30s');
  if (is404Probe) {
    if (r.status !== 404) add('high', '404-status', `Missing page returned ${r.status} instead of 404`);
    if (!r.header || !r.footer) add('medium', '404-layout', '404 page is missing the header or footer');
    return out;
  }
  if (r.status && r.status >= 400) add('high', 'http-status', `Page returned ${r.status}`);
  if (r.unstyled) add('high', 'unstyled', 'Page rendered without the theme styles (if NitroPack was just purged, wait for it to finish and re-run)');
  if (r.critical) add('high', 'wp-critical', 'WordPress "critical error" message on page');
  for (const p of r.php || []) add('high', 'php-notice', p);
  if (r.header === false) add('high', 'no-header', 'Site header not visible');
  if (r.footer === false) add('high', 'no-footer', 'Site footer not visible');
  if (r.mainTextLength !== undefined && r.mainTextLength < 150) add('medium', 'thin-content', `Main content has only ${r.mainTextLength} characters of text`);
  if (r.h1 === 0) add('medium', 'no-h1', 'No H1 on page');
  if (r.h1 > 1) add('low', 'multiple-h1', `${r.h1} H1s on page`);
  if (r.scrollWidth > r.viewportWidth + 2) add('high', 'horizontal-scroll', `Page scrolls sideways (${r.scrollWidth}px wide vs ${r.viewportWidth}px)` + (r.overflowers.length ? ` — ${r.overflowers.join(', ')}` : ''));
  for (const i of r.brokenImages || []) add('high', 'broken-image', i);
  for (const q of r.failedRequests || []) {
    const firstParty = isFirstParty(q.replace(/^\S+\s/, ''));
    add(firstParty ? 'high' : 'low', firstParty ? 'failed-request' : 'failed-request-3p', q);
  }
  for (const m of r.mixedContent || []) add('medium', 'mixed-content', m);
  for (const e of r.exceptions || []) { const u = (e.match(/https?:\/\/\S+/) || [''])[0];
    add(!u || isFirstParty(u) ? 'high' : 'low', 'js-exception', e); }
  for (const c of r.consoleErrors || []) {
    const firstParty = !c.src || isFirstParty(c.src);
    add(firstParty ? 'medium' : 'low', firstParty ? 'console-error' : 'console-error-3p', `${c.msg}${c.src ? ' @ ' + c.src : ''}`);
  }
  if (r.cls > 0.25) add('medium', 'layout-shift', `Cumulative layout shift ${r.cls} (good is under 0.1)`);
  else if (r.cls > 0.1) add('low', 'layout-shift', `Cumulative layout shift ${r.cls} (good is under 0.1)`);
  if (r.loadMs > 10000) add('medium', 'slow-load', `Load took ${(r.loadMs / 1000).toFixed(1)}s`);

  const f = r.features || {};
  if (r.viewport === 'desktop' && f.navLinks !== undefined && f.navLinks < 4) add('high', 'nav-missing', `Header navigation has only ${f.navLinks} links`);
  if (f.facilitySearch) {
    const fs = f.facilitySearch;
    if (!fs.suggestions.length) add('high', 'facility-search', 'Typing 75019 in the homepage facility search showed no suggestions');
    else {
      if (!/TX/.test(fs.suggestions[0])) add('medium', 'facility-search', `First suggestion for 75019 is "${fs.suggestions[0]}" (expected Coppell, TX)`);
      const foreign = fs.suggestions.filter((t) => /France|Spain|Canada|Mexico|United Kingdom|Germany/i.test(t));
      if (foreign.length) add('high', 'facility-search', `Non-US suggestions: ${foreign.join('; ')}`);
      if (!fs.lastVisible) add('high', 'facility-search', 'Suggestion list is cut off / hidden behind other content');
    }
    if (fs.countryRestrict !== 'US') add('high', 'facility-search', `Store locator country restriction is "${fs.countryRestrict}" (expected US)`);
  }
  if (f.quoteEmbed) {
    const q = f.quoteEmbed;
    // NitroPack sometimes loads the iframe without setting src, so the app's reply is what counts.
    if (!q.appMessages.length) add('high', 'quote-embed', q.src
      ? 'Auto quote app did not respond within 12s (no message from auto.mccollisters.com)'
      : 'Auto quote form never started loading (no src, no reply from the app)');
    if (q.height < 80) add('high', 'quote-embed', `Auto quote form is only ${q.height}px tall`);
  }
  for (const fm of f.forms || []) if (!fm.visible || fm.fields === 0) add('high', 'form', `Form "${fm.id}" is not rendering (${fm.fields} fields, visible: ${fm.visible})`);
  if (f.storeList !== undefined && f.storeList === 0) add('high', 'store-list', 'Locations page shows no stores');
  return out;
}

// ---------------------------------------------------------------- link check
async function checkLinks(records) {
  const all = new Set();
  for (const r of records) for (const l of r.links || []) all.add(l);
  const bad = [];
  const list = [...all].filter((u) => !/ux-scan-404-probe|\/wp-admin|\/wp-login|\/feed\/?$|\?s=|\/cart|\/my-account/.test(u));
  let i = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (i < list.length) {
      const u = list[i++];
      try {
        const res = await fetch(u, { method: 'GET', redirect: 'follow', headers: { 'user-agent': VIEWPORTS.desktop.ua } });
        if (res.status >= 400) bad.push({ url: u, status: res.status, foundOn: records.filter((r) => (r.links || []).includes(u)).map((r) => r.path).filter((v, k, a) => a.indexOf(v) === k).slice(0, 5) });
      } catch (e) { bad.push({ url: u, status: e.message, foundOn: [] }); }
    }
  }));
  return { checked: list.length, bad };
}

// ---------------------------------------------------------------- compare with previous scan
function previousResults() {
  if (!existsSync(OUT_ROOT)) return null;
  const dirs = readdirSync(OUT_ROOT).filter((d) => d !== stamp && existsSync(join(OUT_ROOT, d, 'results.json'))).sort();
  if (!dirs.length) return null;
  const dir = dirs[dirs.length - 1];
  return { dir, data: JSON.parse(readFileSync(join(OUT_ROOT, dir, 'results.json'), 'utf8')) };
}

const key = (r) => `${r.path.includes('ux-scan-404-probe') ? '/__404__/' : r.path}|${r.viewport}`;
// Strip volatile bits (ids, timestamps, query strings) so the same problem matches week to week.
const sig = (i) => `${i.code}|${i.detail.replace(/\?[^\s]*/g, '').replace(/\d{4,}/g, '#').slice(0, 160)}`;

function markNew(records, prev) {
  if (!prev) return;
  const before = new Map(prev.data.pages.map((p) => [key(p), p]));
  for (const r of records) {
    const p = before.get(key(r));
    if (!p) { r.newPage = true; continue; }
    const old = new Set((p.issues || []).map(sig));
    for (const i of r.issues) if (!old.has(sig(i))) i.isNew = true;
    const fixed = (p.issues || []).filter((i) => !new Set(r.issues.map(sig)).has(sig(i)));
    if (fixed.length) r.resolved = fixed;
    if (p.height && r.height && Math.abs(r.height - p.height) / p.height > 0.2) {
      r.issues.push({ severity: 'medium', code: 'height-change', isNew: true,
        detail: `Page height changed ${p.height}px → ${r.height}px (${Math.round(((r.height - p.height) / p.height) * 100)}%) since last scan — check the screenshot` });
    }
  }
  const now = new Set(records.map(key));
  return prev.data.pages.filter((p) => !now.has(key(p))).map((p) => p.path);
}

// ---------------------------------------------------------------- report
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function writeReport(records, links, prev, missingPages, startedAt) {
  const sev = { high: 0, medium: 1, low: 2 };
  const pages = [...new Set(records.map((r) => r.path))];
  const counts = { high: 0, medium: 0, low: 0, new: 0 };
  for (const r of records) for (const i of r.issues) { counts[i.severity]++; if (i.isNew) counts.new++; }

  const rows = pages.map((path) => {
    const recs = records.filter((r) => r.path === path);
    const issues = recs.flatMap((r) => r.issues.map((i) => ({ ...i, viewport: r.viewport })))
      .sort((a, b) => (b.isNew ? 1 : 0) - (a.isNew ? 1 : 0) || sev[a.severity] - sev[b.severity]);
    const worst = issues.length ? issues.reduce((w, i) => (sev[i.severity] < sev[w] ? i.severity : w), 'low') : 'ok';
    const resolved = recs.flatMap((r) => (r.resolved || []).map((i) => ({ ...i, viewport: r.viewport })));
    return { path, recs, issues, worst, resolved, anyNew: issues.some((i) => i.isNew) };
  }).sort((a, b) => (b.anyNew - a.anyNew) || ((sev[a.worst] ?? 3) - (sev[b.worst] ?? 3)) || a.path.localeCompare(b.path));

  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>McCollister's UX scan ${stamp}</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{--hi:#b42318;--md:#b54708;--lo:#475467;--ok:#067647;--line:#e4e7ec}
*{box-sizing:border-box}body{margin:0;font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#101828;background:#f9fafb}
header{padding:28px 32px 20px;background:#fff;border-bottom:1px solid var(--line)}h1{margin:0 0 4px;font-size:22px}
.meta{color:#475467}.stats{display:flex;gap:12px;flex-wrap:wrap;margin-top:16px}
.stat{padding:10px 14px;border:1px solid var(--line);border-radius:10px;background:#fff;min-width:120px}.stat b{display:block;font-size:22px}
main{padding:24px 32px;max-width:1300px}h2{font-size:16px;margin:28px 0 10px}
.page{background:#fff;border:1px solid var(--line);border-radius:12px;margin:0 0 12px;overflow:hidden}
.page>summary{display:flex;gap:12px;align-items:center;padding:12px 16px;cursor:pointer;list-style:none}
.page>summary::-webkit-details-marker{display:none}.path{font-weight:600;flex:1;word-break:break-all}
.pill{font-size:12px;padding:2px 8px;border-radius:99px;border:1px solid currentColor;white-space:nowrap}
.high{color:var(--hi)}.medium{color:var(--md)}.low{color:var(--lo)}.ok{color:var(--ok)}.new{background:#fef0c7;color:#93370d;border-color:#fec84b}
.body{padding:0 16px 16px;display:grid;grid-template-columns:1fr 260px;gap:16px}
ul{margin:0;padding-left:18px}li{margin:4px 0;word-break:break-word}.vp{color:#667085;font-size:12px}
.shots{display:flex;gap:8px;align-items:flex-start}.shots a{display:block;border:1px solid var(--line);border-radius:6px;overflow:hidden}
.shots img{display:block;width:180px;max-height:320px;object-fit:cover;object-position:top}.shots .m img{width:70px}
table{border-collapse:collapse;width:100%;background:#fff}td,th{border:1px solid var(--line);padding:6px 10px;text-align:left;vertical-align:top}
.resolved{color:var(--ok)}
</style></head><body>
<header><h1>McCollister's UX scan</h1>
<div class="meta">${esc(BASE)} · ${esc(new Date(startedAt).toLocaleString())} · ${pages.length} URLs × desktop &amp; mobile · ${Math.round((Date.now() - startedAt) / 60000)} min${prev ? ` · compared with scan ${esc(prev.dir)}` : ' · first scan (baseline — nothing to compare yet)'}</div>
<div class="stats">
<div class="stat new"><b>${counts.new}</b>new since last scan</div>
<div class="stat high"><b>${counts.high}</b>high</div><div class="stat medium"><b>${counts.medium}</b>medium</div><div class="stat low"><b>${counts.low}</b>low</div>
<div class="stat ${links.bad.length ? 'high' : 'ok'}"><b>${links.bad.length}</b>broken links (${links.checked} checked)</div>
</div></header><main>
${missingPages && missingPages.length ? `<h2>Pages in last scan but not in the sitemap now</h2><ul>${missingPages.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : ''}
${links.bad.length ? `<h2>Broken internal links</h2><table><tr><th>Link</th><th>Status</th><th>Found on</th></tr>${links.bad.map((b) => `<tr><td>${esc(b.url)}</td><td>${esc(b.status)}</td><td>${esc(b.foundOn.join(', '))}</td></tr>`).join('')}</table>` : ''}
<h2>Pages</h2>
${rows.map((r) => {
  const d = r.recs.find((x) => x.viewport === 'desktop') || {}; const m = r.recs.find((x) => x.viewport === 'mobile') || {};
  return `<details class="page" ${r.anyNew || r.worst === 'high' ? 'open' : ''}><summary><span class="path">${esc(r.path.includes('ux-scan-404-probe') ? '404 page check' : r.path)}</span>
  ${r.anyNew ? '<span class="pill new">NEW</span>' : ''}${r.recs.some((x) => x.newPage) ? '<span class="pill new">new page</span>' : ''}
  <span class="pill ${r.worst}">${r.issues.length ? r.issues.length + ' issue' + (r.issues.length > 1 ? 's' : '') : 'OK'}</span></summary>
  <div class="body"><div>${r.issues.length ? `<ul>${r.issues.map((i) => `<li><span class="${i.severity}">${i.isNew ? '<b>NEW</b> ' : ''}${esc(i.code)}</span> <span class="vp">${i.viewport}</span> — ${esc(i.detail)}</li>`).join('')}</ul>` : '<p class="ok">No issues found.</p>'}
  ${r.resolved.length ? `<p class="resolved">Fixed since last scan:</p><ul class="resolved">${r.resolved.map((i) => `<li>${esc(i.code)} <span class="vp">${i.viewport}</span> — ${esc(i.detail)}</li>`).join('')}</ul>` : ''}
  <p class="vp">Desktop: ${d.status ?? '–'} · ${d.loadMs ? (d.loadMs / 1000).toFixed(1) + 's' : '–'} · CLS ${d.cls ?? '–'} &nbsp; Mobile: ${m.status ?? '–'} · ${m.loadMs ? (m.loadMs / 1000).toFixed(1) + 's' : '–'} · CLS ${m.cls ?? '–'}</p></div>
  <div class="shots">${d.shot ? `<a href="${d.shot}" target="_blank"><img loading="lazy" src="${d.shot}" alt="desktop"></a>` : ''}${m.shot ? `<a class="m" href="${m.shot}" target="_blank"><img loading="lazy" src="${m.shot}" alt="mobile"></a>` : ''}</div></div></details>`;
}).join('\n')}
</main></body></html>`;
  writeFileSync(join(OUT, 'report.html'), html);
  return counts;
}

// ---------------------------------------------------------------- main
const startedAt = Date.now();
const urls = await sitemapUrls();
log(`Scanning ${urls.length} URLs × 2 viewports on ${BASE} (concurrency ${CONCURRENCY}) → ${OUT}`);
const browser = await launchChrome();
const jobs = urls.flatMap((u) => [[u, 'desktop'], [u, 'mobile']]);
const records = [];
let next = 0, done = 0;
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
  while (next < jobs.length) {
    const [u, vp] = jobs[next++];
    const r = await visit(browser, u, vp);
    r.issues = issuesFor(r);
    records.push(r);
    done++;
    const hi = r.issues.filter((i) => i.severity === 'high').length;
    log(`[${String(done).padStart(3)}/${jobs.length}] ${vp.padEnd(7)} ${r.status ?? '---'} ${r.path}${hi ? `  ⚠ ${hi} high` : ''}`);
  }
}));
browser.close();

log('Checking internal links…');
const links = await checkLinks(records);
const prev = previousResults();
const missingPages = markNew(records, prev);
records.sort((a, b) => a.path.localeCompare(b.path) || a.viewport.localeCompare(b.viewport));
const counts = writeReport(records, links, prev, missingPages, startedAt);
writeFileSync(join(OUT, 'results.json'), JSON.stringify({ base: BASE, stamp, pages: records.map(({ links: _l, ...r }) => r), links }, null, 1));

log(`\nDone in ${Math.round((Date.now() - startedAt) / 60000)} min. ${counts.new} new · ${counts.high} high · ${counts.medium} medium · ${counts.low} low · ${links.bad.length} broken links`);
log(`Report: ${join(OUT, 'report.html')}`);
