'use strict';
// Drives the real SkiffCode UI in Chromium against a real server.
// SKIFFCODE_VENDOR=test/stub-vendor uses stand-ins for Monaco/xterm; omit it to test the real libraries.
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert/strict');
// Playwright: `npm i -g playwright && npx playwright install chromium`, or point PLAYWRIGHT_PATH at it.
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');

const APP = path.resolve(__dirname, '..');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(process.platform === 'darwin' ? '/tmp' : os.tmpdir(), 'skiffcode-ui-')));
const HOME = path.join(tmp, 'home');
// SKIFFCODE_TEST_PORT pins the port so parallel copies (test/stress.js) don't collide; the usage stand-in uses PORT + 100.
const PORT = Number(process.env.SKIFFCODE_TEST_PORT) || 3950 + Math.floor(Math.random() * 40);
// SKIFFCODE_TEST_CPU=4 slows every page's CPU 4x, so timing races that a slow CI runner shows appear locally.
const CPU = Number(process.env.SKIFFCODE_TEST_CPU) || 1;
const SHOTS = process.env.SHOTS || path.join(tmp, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
const sh = (cmd, cwd) => execFileSync('bash', ['-c', cmd], { cwd, encoding: 'utf8' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
/** Polls fn(arg) in the page until it is truthy. waitForFunction can't do this: it doesn't await a Promise the predicate returns. */
async function inPageUntil(pg, fn, arg, { timeout = 30000, interval = 100, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  while (!(await pg.evaluate(fn, arg))) {
    if (Date.now() > end) throw new Error(`Timed out after ${timeout} ms waiting for ${what}`);
    await sleep(interval);
  }
}
let passed = 0;
const step = async (name, fn) => {
  try { await fn(); } catch (e) { console.error(`  ✗ ${name}`); throw e; }
  passed++;
  console.log(`  ✓ ${name}`);
};
const prefs = () => JSON.parse(fs.readFileSync(path.join(HOME, 'state.json'), 'utf8')).prefs.settings || {};
/** Saved settings, once ok(settings) holds (or after 2 s). */
const prefsWhen = async ok => { for (let i = 0; i < 40 && !ok(prefs()); i++) await sleep(50); return prefs(); };

process.env.FAKE_LOG = path.join(tmp, 'claude-calls.jsonl');
process.env.FAKE_SCRIPT_FILE = path.join(tmp, 'plan.txt');
const plan = s => fs.writeFileSync(process.env.FAKE_SCRIPT_FILE, s);

const repo = path.join(tmp, 'code', 'myapp');
fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
sh(`git init -q -b main && git config user.email t@t && git config user.name t && printf 'line1\\nline2\\n' > README.md && printf 'def greet(name):\\n    return name\\n' > src/app.py && printf 'body { color: red; }\\n' > src/site.css && git add . && git commit -qm init`, repo);
const other = path.join(tmp, 'code', 'other');
fs.mkdirSync(other);
sh('git init -q -b main && git -c user.email=t@t -c user.name=t commit -q --allow-empty -m x', other);

const server = spawn('node', [path.join(APP, 'server', 'main.js')], {
  env: { ...process.env, SKIFFCODE_HOME: HOME, SKIFFCODE_PORT: String(PORT), SHELL: '/bin/bash', CLAUDE_CONFIG_DIR: path.join(tmp, 'claude-home'), SKIFFCODE_USAGE_URL: `http://127.0.0.1:${PORT + 100}/usage`, SKIFFCODE_VENDOR: process.env.SKIFFCODE_VENDOR || path.join(APP, 'vendor') },
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stderr.on('data', d => process.stderr.write(`[server] ${d}`));

// A tiny local web app for the web-page viewer: /ok can be framed, /deny refuses (X-Frame-Options).
// /usage stands in for Anthropic's usage endpoint.
const webPort = PORT + 100;
const web = `http://127.0.0.1:${webPort}`;
require('http').createServer((req, res) => {
  if (req.url === '/usage') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ five_hour: { utilization: 37, resets_at: new Date(Date.now() + 3600e3).toISOString() }, seven_day: { utilization: 12, resets_at: new Date(Date.now() + 4 * 86400e3).toISOString() } }));
  }
  if (req.url === '/deny') res.writeHead(200, { 'Content-Type': 'text/html', 'X-Frame-Options': 'DENY' });
  else res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<h1>local app</h1>');
}).listen(webPort, '127.0.0.1').unref();

/** A w×h PNG, for the image viewer. */
function png(w, hgt) {
  const zlib = require('zlib');
  const crc = buf => { let c = ~0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(hgt, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * hgt);
  for (let y = 0; y < hgt; y++) for (let x = 0; x < w; x++) { const o = y * (w * 3 + 1) + 1 + x * 3; raw[o] = 217; raw[o + 1] = 119; raw[o + 2] = 87; }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** A page in ctx, slowed by SKIFFCODE_TEST_CPU. Every page the suite uses comes from here. */
async function newPage(ctx) {
  const pg = await ctx.newPage();
  if (CPU > 1) await (await ctx.newCDPSession(pg)).send('Emulation.setCPUThrottlingRate', { rate: CPU });
  return pg;
}

/** Runs in every page of the main context before the app: counts RPC calls still waiting for a reply and fingerprints the layout, for quiet(). */
function idleProbe() {
  const live = new Set(); // sockets with calls in flight
  const waiting = new Map(); // socket -> ids of calls without a reply yet
  const send = WebSocket.prototype.send;
  WebSocket.prototype.send = function (d) {
    if (typeof d === 'string') {
      let m;
      try { m = JSON.parse(d); } catch { m = null; }
      if (m && m.id !== undefined && m.method) {
        if (!waiting.has(this)) {
          waiting.set(this, new Set());
          live.add(this);
          this.addEventListener('message', ev => {
            if (typeof ev.data !== 'string' || !ev.data.startsWith('{"id":')) return;
            try { waiting.get(this).delete(JSON.parse(ev.data).id); } catch { /* not a reply */ }
          });
          this.addEventListener('close', () => { waiting.delete(this); live.delete(this); });
        }
        waiting.get(this).add(m.id);
      }
    }
    return send.call(this, d);
  };
  const box = el => { const r = el.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map(Math.round).join(','); };
  window.__pendingCalls = () => { let n = 0; for (const ids of waiting.values()) n += ids.size; return n; };
  // Rects and counts, not text: clocks in the UI tick without anything moving.
  window.__fingerprint = () => {
    const side = document.getElementById('sidebar');
    const rows = side ? [...side.querySelectorAll('.wt-row, .session-row')].map(box).join(';') : '';
    const modals = [...document.querySelectorAll('.modal')].map(m => `${box(m)}#${m.querySelectorAll('*').length}`).join(';');
    return `side ${side ? `${box(side)}#${side.querySelectorAll('*').length}` : '-'} rows ${rows} modals ${modals}`;
  };
}

const G = {};
(async () => {
  console.log(`SkiffCode UI e2e (tmp: ${tmp}, vendor: ${process.env.SKIFFCODE_VENDOR ? 'stubs' : 'real'})`);
  for (let i = 0; i < 100 && !fs.existsSync(path.join(HOME, 'server.pid')); i++) await sleep(50);
  const token = fs.readFileSync(path.join(HOME, 'token'), 'utf8').trim();

  const browser = (G.browser = await chromium.launch());
  const context = await browser.newContext({ viewport: { width: 1500, height: 900 } });
  // Fixed platform: labels, Ctrl presses and shortcuts behave the same on a Mac runner.
  await context.addInitScript(() => Object.defineProperty(navigator, 'platform', { get: () => 'Linux x86_64' }));
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: `http://localhost:${PORT}` });
  await context.addInitScript(idleProbe);
  const page = (G.page = await newPage(context));
  const errors = (G.errors = []);
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  const shot = name => page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  /** Shows or hides the Active panel. A session going idle empties it and moves the tree under the mouse, so drags hide it first. */
  const activePanel = async open => {
    if ((await page.locator('.active-panel .panel-body').count() > 0) === open) return;
    await page.click('.active-panel .panel-head');
    await page.waitForSelector('.active-panel .panel-body', { state: open ? 'attached' : 'detached' });
  };
  /** Records RPC calls in window.__sent; window.__drop(msg) holds one back, window.__rewrite(msg) replaces one. Lasts until a reload. */
  const spySend = () => page.evaluate(() => {
    if (window.__spy) return;
    window.__spy = true;
    window.__sent = [];
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (d) {
      window.__ws = this;
      if (typeof d === 'string') {
        let m;
        try { m = JSON.parse(d); } catch { return send.call(this, d); }
        if (window.__drop && window.__drop(m)) return;
        const r = window.__rewrite && window.__rewrite(m);
        if (r) d = JSON.stringify(r);
        window.__sent.push(m);
      }
      return send.call(this, d);
    };
  });

  /**
   * Waits until the app is idle: no RPC call waits for its reply, no session is 'starting', and the sidebar and open
   * dialogs look the same on two frames in a row. Call it before measuring or counting, so a late reply or redraw
   * can't land in between. Bounded by the page's default timeout.
   */
  const quiet = async () => {
    await page.evaluate(() => { window.__quietPrev = null; });
    await inPageUntil(page, async () => {
      const { store } = await import('/js/store.js');
      const fp = window.__fingerprint();
      const same = fp === window.__quietPrev;
      window.__quietPrev = fp;
      return same && window.__pendingCalls() === 0 && !store.sessions.some(s => s.state === 'starting');
    }, null, { what: 'the app to be quiet' });
  };

  await page.goto(`http://localhost:${PORT}/?tkn=${token}`);
  await page.waitForSelector('#sidebar .sidebar-title', { timeout: 15000 });

  await step('first run: welcome, add repo through the UI', async () => {
    await page.waitForSelector('.sidebar-empty');
    await page.evaluate(c => import('/js/rpc.js').then(r => r.call('settings.set', { values: { claudeCommand: c } })), `node ${path.join(__dirname, 'fake-claude.js')}`);
    await page.click('.sidebar-empty .btn');
    await page.waitForSelector('.browse-modal .browse-list > *');
    await page.fill('.browse-modal .input', path.join(tmp, 'code'));
    await page.keyboard.press('Enter');
    await page.waitForSelector('.browse-item.repo >> text=myapp');
    assert.equal(await page.locator('.browse-item.repo').count(), 2, 'git repos are marked');
    await shot('00-add-repo');
    await page.click('.browse-item.repo:has-text("myapp")');
    await page.waitForSelector('.browse-modal .btn.primary >> text=Add myapp');
    await page.click('.browse-modal .btn.primary');
    await page.waitForSelector('.repo-row >> text=myapp');
    await page.waitForSelector('.wt-row.active >> text=main');
    await page.waitForSelector('.workspace:not(.hidden) .file-row >> text=README.md');
  });

  await step('files panel opens a file in the editor; edit + Ctrl+S saves to disk', async () => {
    await page.click('.workspace:not(.hidden) .file-row >> text=src');
    await page.click('.workspace:not(.hidden) .file-row >> text=app.py');
    await page.waitForSelector('.workspace:not(.hidden) .tab.active >> text=app.py');
    await page.waitForFunction(() => window.skiffcode.active.activeTab && window.skiffcode.active.activeTab.entry && window.skiffcode.active.activeTab.editor);
    assert.match(await page.evaluate(() => window.skiffcode.active.activeTab.entry.model.getValue()), /def greet/);
    await page.evaluate(() => window.skiffcode.active.activeTab.entry.model.setValue('def greet(name):\n    return f"hi {name}"\n'));
    await page.waitForSelector('.workspace:not(.hidden) .tab.dirty');
    // save() is called directly: the stub editor can't route Monaco's Ctrl+S context keys. Check the real key in a real browser.
    await page.evaluate(() => window.skiffcode.active.activeTab.save());
    await page.waitForFunction(() => !document.querySelector('.workspace:not(.hidden) .tab.dirty'));
    assert.match(fs.readFileSync(path.join(repo, 'src/app.py'), 'utf8'), /hi \{name\}/);
    assert.ok(!(await page.locator('.workspace:not(.hidden) .tab.preview').count()), 'editing pins a preview tab');
  });

  await step('files panel: an expanded folder is watched once; collapsing unwatches it and stops listing it', async () => {
    const W = '.workspace:not(.hidden)';
    await page.evaluate(() => {
      window.__rpc = [];
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (d) {
        if (typeof d === 'string') { try { window.__rpc.push(JSON.parse(d)); } catch { /* not JSON */ } }
        return send.call(this, d);
      };
    });
    const sent = method => page.evaluate(m => window.__rpc.filter(r => r.method === m && (r.params.path === 'src' || r.params.dir === 'src')).length, method);
    const file = n => path.join(repo, 'src', n);
    fs.writeFileSync(file('touch1.txt'), '1');
    await page.waitForSelector(`${W} .file-row[data-path="src/touch1.txt"]`);
    assert.ok(await sent('fs.list'), 'a change reloads the folder');
    assert.equal(await sent('fs.watch'), 0, 'src was already watched: reloading does not watch it again');
    await page.click(`${W} .file-row[data-path="src"]`);
    await page.waitForFunction(() => window.__rpc.some(r => r.method === 'fs.unwatch' && r.params.path === 'src'));
    assert.equal(await page.evaluate(() => window.skiffcode.active.files.children.has('src')), false, 'a collapsed folder keeps no listing');
    const lists = await sent('fs.list');
    fs.writeFileSync(file('touch2.txt'), '2');
    await sleep(700);
    assert.equal(await sent('fs.list'), lists, 'a collapsed folder is not listed again');
    await page.click(`${W} .file-row[data-path="src"]`);
    await page.waitForSelector(`${W} .file-row[data-path="src/touch2.txt"]`);
    assert.equal(await sent('fs.watch'), 1, 'expanding it watches it again');
    fs.rmSync(file('touch1.txt'));
    fs.rmSync(file('touch2.txt'));
    await page.waitForFunction(() => !document.querySelector('.workspace:not(.hidden) .file-row[data-path="src/touch2.txt"]'));
  });


  await step('renaming an open file with unsaved edits moves its tab and keeps the edits', async () => {
    const W = '.workspace:not(.hidden)';
    fs.writeFileSync(path.join(repo, 'src/notes.txt'), 'first\n');
    await page.waitForSelector(`${W} .file-row[data-path="src/notes.txt"]`);
    await page.click(`${W} .file-row[data-path="src/notes.txt"]`);
    await page.waitForFunction(() => { const t = window.skiffcode.active.activeTab; return t && t.path === 'src/notes.txt' && t.editor; });
    await page.evaluate(() => window.skiffcode.active.activeTab.entry.model.setValue('first\nunsaved\n'));
    await page.click(`${W} .file-row[data-path="src/notes.txt"]`, { button: 'right' });
    await page.click('.menu-item >> text=Rename…');
    await page.fill('.modal .input', 'src/renamed.txt');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.skiffcode.active.activeTab.path === 'src/renamed.txt', null, { timeout: 5000 });
    await sleep(500); // the file watcher reports the rename
    const t = await page.evaluate(() => {
      const t = window.skiffcode.active.activeTab;
      return { text: t.entry.model.getValue(), uri: t.editor.getModel().uri.path, dirty: t.dirty(), banner: !t.banner.classList.contains('hidden'), title: t.pane.bar.querySelector('.tab.active .tab-title').textContent };
    });
    assert.equal(t.text, 'first\nunsaved\n');
    assert.match(t.uri, /\/src\/renamed\.txt$/);
    assert.equal(t.dirty, true, 'still unsaved');
    assert.equal(t.banner, false, 'no "deleted on disk" banner');
    assert.equal(t.title, 'renamed.txt');
    await page.evaluate(() => window.skiffcode.active.activeTab.save());
    assert.equal(fs.readFileSync(path.join(repo, 'src/renamed.txt'), 'utf8'), 'first\nunsaved\n');
    assert.equal(fs.existsSync(path.join(repo, 'src/notes.txt')), false, 'the old file is not recreated');
  });

  const fileRow = p => `.workspace:not(.hidden) .file-row[data-path="${p}"]`;
  const fileSelection = () => page.$$eval('.workspace:not(.hidden) .file-row.selected', rows => rows.map(r => r.dataset.path));
  const del = (...p) => path.join(repo, 'del', ...p);

  await step('files panel: Ctrl+click and Shift+click select files and folders; right-click deletes exactly the selection', async () => {
    fs.mkdirSync(del('sub'), { recursive: true });
    for (const f of ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'keep.txt', 'sub/x.txt', 'sub/y.txt']) fs.writeFileSync(del(f), f);
    await page.click(fileRow('del'));
    await page.click(fileRow('del/sub'));
    await page.waitForSelector(fileRow('del/sub/y.txt'));
    await page.waitForSelector(fileRow('del/keep.txt'));
    await quiet();
    const tabs = await page.locator('.workspace:not(.hidden) .tab').count();
    await page.click(fileRow('del/a.txt'), { modifiers: ['ControlOrMeta'] });
    await page.click(fileRow('del/b.txt'), { modifiers: ['Shift'] });
    for (const p of ['del/sub', 'del/sub/x.txt', 'del/d.txt']) await page.click(fileRow(p), { modifiers: ['ControlOrMeta'] });
    assert.deepEqual(await fileSelection(), ['del/sub', 'del/sub/x.txt', 'del/a.txt', 'del/b.txt', 'del/d.txt']);
    assert.equal(await page.locator('.workspace:not(.hidden) .tab').count(), tabs, 'Ctrl/Shift+click open nothing');
    assert.ok(await page.locator(fileRow('del/sub/x.txt')).count(), 'Ctrl+click on a folder does not collapse it');
    await page.click(fileRow('del/b.txt'), { button: 'right' });
    await page.waitForSelector('.menu-item >> text=Delete 4 items');
    assert.equal(await page.locator('.menu-item:has-text("Rename")').count(), 0, 'no Rename for several items');
    await page.click('.menu-item >> text=Delete 4 items');
    await page.waitForSelector('.modal-title >> text=Delete 4 items?');
    const detail = await page.textContent('.modal-detail');
    for (const p of ['del/sub and everything in it', 'del/a.txt', 'del/b.txt', 'del/d.txt', 'This can’t be undone.']) assert.ok(detail.includes(p), `the confirm lists ${p}`);
    assert.ok(!detail.includes('x.txt'), 'a file inside a selected folder is not listed on its own');
    await page.click('.modal .btn.danger >> text=Delete');
    await page.waitForSelector(fileRow('del/a.txt'), { state: 'detached' });
    await page.waitForSelector(fileRow('del/sub'), { state: 'detached' });
    for (const f of ['a.txt', 'b.txt', 'd.txt', 'sub']) assert.equal(fs.existsSync(del(f)), false, `${f} is deleted`);
    for (const f of ['c.txt', 'keep.txt']) assert.equal(fs.existsSync(del(f)), true, `${f} stays`);
    assert.equal(await page.locator('.toast.error').count(), 0);
  });

  await step('files panel: the Delete key deletes the selection after the same question', async () => {
    for (const f of ['k1.txt', 'k2.txt']) fs.writeFileSync(del(f), f);
    await page.waitForSelector(fileRow('del/k2.txt'));
    await quiet();
    await page.click(fileRow('del/k1.txt'), { modifiers: ['ControlOrMeta'] });
    await page.click(fileRow('del/k2.txt'), { modifiers: ['ControlOrMeta'] });
    await page.keyboard.press('Delete');
    await page.waitForSelector('.modal-title >> text=Delete 2 items?');
    await page.click('.modal .btn.danger >> text=Delete');
    await page.waitForSelector(fileRow('del/k2.txt'), { state: 'detached' });
    for (const f of ['k1.txt', 'k2.txt']) assert.equal(fs.existsSync(del(f)), false, `${f} is deleted`);
    for (const f of ['c.txt', 'keep.txt']) assert.equal(fs.existsSync(del(f)), true, `${f} stays`);
  });

  await step('files panel: the confirm for more than 10 items lists the folders first', async () => {
    const names = Array.from({ length: 11 }, (_, i) => `f${String(i + 1).padStart(2, '0')}.txt`);
    fs.mkdirSync(del('many'));
    fs.mkdirSync(del('zz'));
    for (const f of names) fs.writeFileSync(del('many', f), f);
    await page.waitForSelector(fileRow('del/zz'));
    await page.click(fileRow('del/many'));
    await page.waitForSelector(fileRow('del/many/f11.txt'));
    await quiet();
    await page.click(fileRow('del/many/f01.txt'), { modifiers: ['ControlOrMeta'] });
    await page.click(fileRow('del/many/f11.txt'), { modifiers: ['Shift'] });
    await page.click(fileRow('del/zz'), { modifiers: ['ControlOrMeta'] });
    await page.keyboard.press('Delete');
    await page.waitForSelector('.modal-title >> text=Delete 12 items?');
    const detail = await page.textContent('.modal-detail');
    assert.ok(detail.includes('del/zz and everything in it'), 'the folder, last in tree order, is listed');
    assert.ok(detail.includes('and 2 more'));
    await page.click('.modal .btn >> text=Cancel');
    await page.waitForSelector('.modal', { state: 'detached' });
    for (const f of ['many', 'zz']) fs.rmSync(del(f), { recursive: true });
    await page.waitForSelector(fileRow('del/many'), { state: 'detached' });
  });

  await step('files panel: deleting a linked folder and a file inside it deletes both and keeps the link’s target', async () => {
    fs.mkdirSync(del('target'));
    fs.writeFileSync(del('target', 't.txt'), 't');
    fs.symlinkSync('target', del('ln'));
    await page.waitForSelector(fileRow('del/ln'));
    await quiet();
    await page.click(fileRow('del/ln')); // selects only the link and opens it
    await page.waitForSelector(fileRow('del/ln/t.txt'));
    await page.click(fileRow('del/ln/t.txt'), { modifiers: ['ControlOrMeta'] });
    await page.click(fileRow('del/ln/t.txt'), { button: 'right' });
    await page.click('.menu-item >> text=Delete 2 items');
    await page.waitForSelector('.modal-title >> text=Delete 2 items?');
    const detail = await page.textContent('.modal-detail');
    assert.ok(detail.includes('del/ln (link only)') && !detail.includes('everything'), 'the link is not said to take its contents');
    await page.click('.modal .btn.danger >> text=Delete');
    await page.waitForSelector(fileRow('del/ln'), { state: 'detached' });
    assert.throws(() => fs.lstatSync(del('ln')), /ENOENT/, 'the link is deleted');
    assert.equal(fs.existsSync(del('target', 't.txt')), false, 'the file inside it is deleted');
    assert.equal(fs.existsSync(del('target')), true, 'the target folder stays');
    assert.equal(await page.locator('.toast.error').count(), 0);
  });

  await step('files panel: when one item of a selection can’t be deleted, the others still go and one toast names it', async () => {
    fs.mkdirSync(del('locked'));
    fs.writeFileSync(del('locked', 'f.txt'), 'f');
    fs.writeFileSync(del('k3.txt'), 'k3');
    await page.waitForSelector(fileRow('del/k3.txt'));
    await page.waitForSelector(fileRow('del/locked'));
    await quiet();
    await page.click(fileRow('del/k3.txt'), { modifiers: ['ControlOrMeta'] });
    await page.click(fileRow('del/locked')); // a plain click opens the folder and selects only it
    await page.waitForSelector(fileRow('del/locked/f.txt'));
    assert.deepEqual(await fileSelection(), ['del/locked']);
    await page.click(fileRow('del/locked'), { modifiers: ['ControlOrMeta'] });
    await page.click(fileRow('del/locked/f.txt'), { modifiers: ['ControlOrMeta'] });
    await page.click(fileRow('del/k3.txt'), { modifiers: ['ControlOrMeta'] });
    fs.chmodSync(del('locked'), 0o555);
    try {
      await page.click(fileRow('del/k3.txt'), { button: 'right' });
      await page.click('.menu-item >> text=Delete 2 items');
      await page.click('.modal .btn.danger >> text=Delete');
      await page.waitForSelector('.toast.error >> text=del/locked/f.txt');
      assert.equal(await page.locator('.toast.error').count(), 1, 'one toast for the failures');
      assert.ok(!(await page.textContent('.toast.error')).includes('k3.txt'), 'the toast names only the failure');
      await page.waitForSelector(fileRow('del/k3.txt'), { state: 'detached' });
      assert.equal(fs.existsSync(del('k3.txt')), false, 'the other item is deleted');
      assert.equal(fs.existsSync(del('locked', 'f.txt')), true);
    } finally {
      fs.chmodSync(del('locked'), 0o755);
    }
    await page.evaluate(() => document.querySelectorAll('.toast').forEach(t => t.remove()));
    fs.rmSync(del(), { recursive: true });
    await page.waitForSelector(fileRow('del'), { state: 'detached' });
  });

  await step('typing while a save is on its way leaves the file unsaved', async () => {
    const dirty = await page.evaluate(async () => {
      const t = window.skiffcode.active.activeTab;
      t.entry.model.setValue('saved\n');
      const saving = t.save();
      t.entry.model.setValue('saved\ntyped meanwhile\n');
      await saving;
      return t.dirty();
    });
    assert.equal(dirty, true);
    assert.equal(fs.readFileSync(path.join(repo, 'src/renamed.txt'), 'utf8'), 'saved\n');
  });

  await step('typing updates the tab in place (the tab bar is not rebuilt)', async () => {
    const r = await page.evaluate(async () => {
      const t = window.skiffcode.active.activeTab;
      await t.save();
      const el = t.pane.bar.querySelector('.tab.active');
      t.entry.model.setValue('saved\nagain\n');
      return { same: el.isConnected, dirty: el.classList.contains('dirty') };
    });
    assert.deepEqual(r, { same: true, dirty: true });
  });

  await step('pressing an inactive tab activates it without replacing it, so a drag can start', async () => {
    const r = await page.evaluate(() => {
      const bar = window.skiffcode.active.activeTab.pane.bar;
      const el = [...bar.querySelectorAll('.tab')].find(x => !x.classList.contains('active'));
      el.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true }));
      return { same: el.isConnected, active: el.classList.contains('active') };
    });
    assert.deepEqual(r, { same: true, active: true });
  });

  await step('closing an unsaved file with Don’t save drops the edits without reading the file again', async () => {
    const W = '.workspace:not(.hidden)';
    await spySend();
    await page.click(`${W} .tab:has-text("renamed.txt")`);
    await page.click(`${W} .tab.active:has-text("renamed.txt") .tab-close`);
    await page.waitForSelector('.modal-title >> text=Save changes to renamed.txt?');
    await quiet();
    // Clear and click in one script: a late watch event for the earlier writes reloads the file while its tab is
    // still open (macOS reports them late), so only reads after the choice count.
    await page.evaluate(() => { window.__sent.length = 0; document.querySelector('.modal-buttons .btn.danger').click(); });
    await page.waitForFunction(() => !window.skiffcode.active.allTabs().some(t => t.path === 'src/renamed.txt'));
    await sleep(300);
    assert.equal(await page.evaluate(() => window.__sent.filter(m => m.method === 'fs.read' && m.params.path === 'src/renamed.txt').length), 0);
    assert.equal(fs.readFileSync(path.join(repo, 'src/renamed.txt'), 'utf8'), 'saved\ntyped meanwhile\n', 'the last save stays on disk');
    fs.rmSync(path.join(repo, 'src/renamed.txt'));
  });

  const EXT = 'src/ext.txt';
  const extPath = path.join(repo, EXT);
  const extTab = `window.skiffcode.active.allTabs().find(t => t.path === 'src/ext.txt')`;
  const extState = () => page.evaluate(`(() => { const t = ${extTab}; return { text: t.entry.model.getValue(), dirty: t.dirty(), banner: !t.banner.classList.contains('hidden') }; })()`);
  const openExt = async text => {
    fs.writeFileSync(extPath, text);
    await page.evaluate(p => window.skiffcode.active.openFile(p), EXT);
    await page.waitForFunction(`(() => { const t = ${extTab}; return t && t.entry && t.entry.model && t.editor; })()`);
  };
  const editExt = text => page.evaluate(`${extTab}.entry.model.setValue(${JSON.stringify(text)})`);
  const closeExt = async () => { await page.evaluate(`window.skiffcode.active.closeTab(${extTab})`); fs.rmSync(extPath, { force: true }); };

  await step('a file changed on disk: a clean editor reloads it; an edited one shows the banner and keeps your text', async () => {
    const W = '.workspace:not(.hidden)';
    await openExt('one\n');
    fs.writeFileSync(extPath, 'two\n');
    await page.waitForFunction(`${extTab}.entry.model.getValue() === 'two\\n'`);
    assert.deepEqual(await extState(), { text: 'two\n', dirty: false, banner: false }, 'reloaded without a question');
    await editExt('mine\n');
    fs.writeFileSync(extPath, 'theirs\n');
    await page.waitForSelector(`${W} .editor-banner:not(.hidden) >> text=changed on disk`);
    assert.deepEqual(await extState(), { text: 'mine\n', dirty: true, banner: true }, 'your edits stay');
    await page.click(`${W} .editor-banner .btn >> text=Load their version`);
    await page.waitForFunction(`${extTab}.banner.classList.contains('hidden')`);
    assert.deepEqual(await extState(), { text: 'theirs\n', dirty: false, banner: false });
    await closeExt();
  });

  await step('a file changed on disk: overlapping reloads of a clean file show no banner', async () => {
    await spySend();
    await openExt('one\n');
    const hold = () => page.evaluate(() => { window.__drop = m => m.method === 'fs.read' && m.params.path === 'src/ext.txt' && !!window.__held.push(m); });
    const unhold = () => page.evaluate(() => { window.__drop = null; });
    try {
      await page.evaluate(() => { window.__held = []; });
      await hold();
      fs.writeFileSync(extPath, 'two\n');
      await page.waitForFunction(() => window.__held.length > 0);
      await sleep(300);
      await unhold();
      // Not awaited: with reloads one at a time it waits for the held read.
      await page.evaluate(`import('/js/models.js').then(m => { void m.reload(${extTab}.entry); })`);
      await sleep(300);
      await hold();
      const t = new Date(Date.now() - 3600e3);
      fs.utimesSync(extPath, t, t);
      await sleep(300);
      await unhold();
      await page.evaluate(() => { for (const m of window.__held) window.__ws.send(JSON.stringify(m)); });
      await page.waitForFunction(`${extTab}.entry.model.getValue() === 'two\\n'`);
      await sleep(300);
      assert.deepEqual(await extState(), { text: 'two\n', dirty: false, banner: false });
    } finally {
      await page.evaluate(() => { window.__drop = null; window.__held = []; });
      await closeExt();
    }
  });

  await step('saving a file that changed on disk asks: Overwrite with mine, or Load their version', async () => {
    const W = '.workspace:not(.hidden)';
    await openExt('base\n');
    const saveAfterChange = async (mine, theirs) => {
      await editExt(mine);
      // Two writes a few ms apart can get file times under 1 ms apart, which the server's save check takes for no change.
      await sleep(50);
      fs.writeFileSync(extPath, theirs);
      await page.waitForSelector(`${W} .editor-banner:not(.hidden)`); // the editor knows; its saved time is still the old one
      await page.evaluate(`void ${extTab}.save()`);
      await page.waitForSelector('.modal-title >> text=src/ext.txt changed on disk');
    };
    await saveAfterChange('mine\n', 'theirs\n');
    await page.click('.modal-buttons .btn >> text=Overwrite with mine');
    await page.waitForFunction(`!${extTab}.dirty()`);
    assert.equal(fs.readFileSync(extPath, 'utf8'), 'mine\n', 'their file is replaced');
    assert.equal((await extState()).banner, false);
    await saveAfterChange('mine two\n', 'theirs two\n');
    await page.click('.modal-buttons .btn >> text=Load their version');
    await page.waitForFunction(`${extTab}.entry.model.getValue() === 'theirs two\\n'`);
    assert.deepEqual(await extState(), { text: 'theirs two\n', dirty: false, banner: false });
    assert.equal(fs.readFileSync(extPath, 'utf8'), 'theirs two\n', 'their file is kept');
    await closeExt();
  });

  await step('closing a file with unsaved edits: Cancel keeps the tab, Save writes the file then closes', async () => {
    const W = '.workspace:not(.hidden)';
    await openExt('kept\n');
    await editExt('edited\n');
    const close = async () => {
      await page.click(`${W} .tab.active:has-text("ext.txt") .tab-close`);
      await page.waitForSelector('.modal-title >> text=Save changes to ext.txt?');
    };
    await close();
    await page.click('.modal-buttons .btn >> text=Cancel');
    await page.waitForSelector('.modal-back', { state: 'detached' });
    assert.deepEqual(await extState(), { text: 'edited\n', dirty: true, banner: false }, 'the tab and its edits stay');
    assert.equal(fs.readFileSync(extPath, 'utf8'), 'kept\n', 'nothing written');
    await close();
    await page.click('.modal-buttons .btn.primary');
    await page.waitForFunction(`!${extTab}`);
    assert.equal(fs.readFileSync(extPath, 'utf8'), 'edited\n', 'saved on close');
    fs.rmSync(extPath);
  });

  await step('source control: change shows up, stage, commit through the UI', async () => {
    await page.click('.workspace:not(.hidden) .right-tab >> text=Changes');
    await page.waitForSelector('.workspace:not(.hidden) .scm-item >> text=app.py');
    await page.hover('.workspace:not(.hidden) .scm-item:has-text("app.py")');
    await page.click('.workspace:not(.hidden) .scm-item:has-text("app.py") button[title=Stage]');
    await page.waitForSelector('.workspace:not(.hidden) .scm-section-title >> text=Staged changes');
    await page.fill('.workspace:not(.hidden) .commit-msg', 'Friendlier greeting');
    await page.click('.workspace:not(.hidden) .commit-btn');
    await page.waitForSelector('.toast >> text=Committed.');
    assert.equal(sh('git log -1 --format=%s', repo).trim(), 'Friendlier greeting');
    await shot('01-scm');
  });

  await step('commits expand to their files; a file opens its diff for that commit', async () => {
    const W = '.workspace:not(.hidden)';
    const tabs = await page.locator(`${W} .tab`).count();
    await page.click(`${W} .commit-item:has-text("Friendlier greeting")`);
    await page.waitForSelector(`${W} .commit-file >> text=app.py`);
    assert.equal(await page.locator(`${W} .tab`).count(), tabs, 'clicking a commit opens nothing in the center');
    await shot('01b-commit-files');
    await page.click(`${W} .commit-file:has-text("app.py")`);
    const short = sh('git log -1 --format=%h', repo).trim();
    await page.waitForSelector(`${W} .tab.active >> text=app.py (${short})`);
    await page.waitForFunction(() => { const t = window.skiffcode.active.activeTab; const m = t.view && t.view.editor.getModel(); return m && m.modified && /hi \{name\}/.test(m.modified.getValue()) && /return name/.test(m.original.getValue()); });
    await page.click(`${W} .commit-item:has-text("Friendlier greeting")`);
    await page.waitForSelector(`${W} .commit-file`, { state: 'detached' });
  });

  await step('history pane lists every commit of the branch; one expands to its files', async () => {
    const W = '.workspace:not(.hidden)';
    await page.waitForSelector(`${W} .scm-history .commit-item:has-text("Friendlier greeting")`);
    await page.click(`${W} .scm-history .commit-item:has-text("init")`);
    await page.waitForSelector(`${W} .scm-history .commit-file >> text=README.md`);
    await page.click(`${W} .scm-history .commit-item:has-text("init")`);
    await page.waitForSelector(`${W} .scm-history .commit-file`, { state: 'detached' });
  });

  await step('source control: Ctrl+click and Shift+click select files; one click stages them all', async () => {
    const W = '.workspace:not(.hidden)';
    const staged = `${W} .scm-section:has(.scm-section-title:text-is("Staged changes")) .scm-item`;
    for (const n of ['a', 'b', 'c']) fs.writeFileSync(path.join(repo, `multi-${n}.txt`), n);
    await page.waitForSelector(`${W} .scm-item:has-text("multi-c.txt")`);
    const tabs = await page.locator(`${W} .tab`).count();
    await page.click(`${W} .scm-item:has-text("multi-a.txt")`, { modifiers: ['ControlOrMeta'] });
    await page.click(`${W} .scm-item:has-text("multi-c.txt")`, { modifiers: ['Shift'] });
    assert.equal(await page.locator(`${W} .scm-item.selected`).count(), 3, 'range selects all three');
    assert.equal(await page.locator(`${W} .tab`).count(), tabs, 'Ctrl/Shift+click open no diff');
    await page.hover(`${W} .scm-item:has-text("multi-b.txt")`);
    await page.click(`${W} .scm-item:has-text("multi-b.txt") button[title=Stage]`);
    await page.locator(staged).nth(2).waitFor();
    assert.equal(await page.locator(staged).count(), 3);
    for (const n of ['a', 'b', 'c']) assert.ok(await page.locator(staged).filter({ hasText: `multi-${n}.txt` }).count());
    sh('git reset -q && rm multi-*.txt', repo);
    await page.waitForSelector(`${W} .scm-item:has-text("multi-a.txt")`, { state: 'detached' });
  });

  await step('source control: right-click outside the selection selects just that row', async () => {
    const W = '.workspace:not(.hidden)';
    for (const n of ['a', 'b', 'c', 'd']) fs.writeFileSync(path.join(repo, `multi-${n}.txt`), n);
    await page.waitForSelector(`${W} .scm-item:has-text("multi-d.txt")`);
    await page.click(`${W} .scm-item:has-text("multi-a.txt")`, { modifiers: ['ControlOrMeta'] });
    await page.click(`${W} .scm-item:has-text("multi-c.txt")`, { modifiers: ['Shift'] });
    assert.equal(await page.locator(`${W} .scm-item.selected`).count(), 3);
    await page.click(`${W} .scm-item:has-text("multi-b.txt")`, { button: 'right' });
    await page.waitForSelector('.menu-item >> text=Stage 3 files');
    assert.equal(await page.locator(`${W} .scm-item.selected`).count(), 3, 'right-click inside the selection keeps it');
    await page.evaluate(() => import('/js/dialogs.js').then(m => m.closeMenu()));
    await page.click(`${W} .scm-item:has-text("multi-d.txt")`, { button: 'right' });
    await page.waitForSelector('.menu-item span:text-is("Stage")');
    assert.equal(await page.locator(`${W} .scm-item.selected`).count(), 1);
    assert.equal(await page.locator(`${W} .scm-item.selected:has-text("multi-d.txt")`).count(), 1);
    await page.evaluate(() => import('/js/dialogs.js').then(m => m.closeMenu()));
    sh('rm multi-*.txt', repo);
    await page.waitForSelector(`${W} .scm-item:has-text("multi-a.txt")`, { state: 'detached' });
  });

  await step('source control: stash all with a message, view its files and diff, pop it, stash again and drop it', async () => {
    const W = '.workspace:not(.hidden)';
    const stashes = `${W} .scm-section:has(.scm-section-title:text-is("Stashes"))`;
    const appPath = path.join(repo, 'src/app.py');
    const orig = fs.readFileSync(appPath, 'utf8');
    fs.writeFileSync(appPath, orig + '# stashed edit\n');
    fs.writeFileSync(path.join(repo, 'stash-new.txt'), 'only in the stash\n');
    await page.waitForSelector(`${W} .scm-item:has-text("stash-new.txt")`);
    await page.click(`${W} .view-toolbar button[title=Stash]`);
    await page.click('.menu-item >> text=Stash all changes');
    await page.fill('.modal input', 'wip greeting');
    await page.click('.modal-buttons .btn.primary');
    await page.waitForSelector(`${stashes} .scm-item:has-text("wip greeting")`);
    await page.waitForSelector(`${W} .scm-item:has-text("stash-new.txt")`, { state: 'detached' });
    assert.equal(fs.readFileSync(appPath, 'utf8'), orig, 'the tree is clean');
    await page.click(`${stashes} .scm-item:has-text("wip greeting")`);
    await page.waitForSelector(`${stashes} .commit-file:has-text("stash-new.txt")`);
    await page.click(`${stashes} .commit-file:has-text("app.py")`);
    await page.waitForSelector(`${W} .tab.active >> text=/app\\.py \\(stash@\\{0\\} [0-9a-f]{7}\\)/`);
    await page.waitForFunction(() => { const t = window.skiffcode.active.activeTab; const m = t.view && t.view.editor.getModel(); return m && m.modified && /# stashed edit/.test(m.modified.getValue()) && !/# stashed edit/.test(m.original.getValue()); });
    await page.click(`${stashes} .commit-file:has-text("stash-new.txt")`);
    await page.waitForFunction(() => { const t = window.skiffcode.active.activeTab; const m = t.view && t.view.editor.getModel(); return t.spec.path === 'stash-new.txt' && m && m.modified && m.modified.getValue() === 'only in the stash\n' && m.original.getValue() === ''; });
    await page.click(`${stashes} .scm-item:has-text("wip greeting")`, { button: 'right' });
    await page.click('.menu-item >> text=Pop');
    await page.waitForSelector(`${W} .scm-section-title:text-is("Stashes")`, { state: 'detached' });
    await page.waitForSelector(`${W} .scm-item:has-text("stash-new.txt")`);
    assert.ok(fs.readFileSync(appPath, 'utf8').endsWith('# stashed edit\n'), 'pop restores the edit');
    assert.equal(sh('git stash list', repo).trim(), '');
    // stash again from the file menu, then drop it
    await page.click(`${W} .scm-item:has-text("stash-new.txt")`, { button: 'right' });
    await page.click('.menu-item >> text=Stash');
    await page.fill('.modal input', '');
    await page.click('.modal-buttons .btn.primary');
    await page.waitForSelector(`${stashes} .scm-item`);
    assert.ok(!fs.existsSync(path.join(repo, 'stash-new.txt')), 'only the chosen file was stashed');
    assert.ok(fs.readFileSync(appPath, 'utf8').endsWith('# stashed edit\n'));
    await page.click(`${stashes} .scm-item`, { button: 'right' });
    await page.click('.menu-item >> text=Drop');
    await page.click('.modal-buttons .btn.danger');
    await page.waitForSelector(`${W} .scm-section-title:text-is("Stashes")`, { state: 'detached' });
    assert.equal(sh('git stash list', repo).trim(), '');
    fs.writeFileSync(appPath, orig);
    await page.waitForSelector(`${W} .scm-item:has-text("app.py")`, { state: 'detached' });
  });

  await step('source control: merge conflicts can be staged but not discarded; staging several asks first', async () => {
    const W = '.workspace:not(.hidden)';
    const conf = `${W} .scm-section:has(.scm-section-title:text-is("Merge conflicts")) .scm-item`;
    sh(`printf base > c1.txt && printf base > c2.txt && git add c1.txt c2.txt && git commit -qm cbase && git checkout -qb ctmp && printf theirs > c1.txt && printf theirs > c2.txt && git commit -qam theirs && git checkout -q main && printf ours > c1.txt && printf ours > c2.txt && git commit -qam ours && (git merge -q ctmp >/dev/null 2>&1 || true)`, repo);
    await page.locator(conf).nth(1).waitFor();
    assert.equal(await page.locator(`${conf} button[title="Discard changes"]`).count(), 0, 'no Discard button');
    assert.equal(await page.locator(`${conf} button[title=Stage]`).count(), 2);
    // a conflicted file's diff has our version on the left, not an empty side
    await page.click(`${conf}:has-text("c1.txt")`);
    await page.waitForFunction(() => { const t = window.skiffcode.active.activeTab; return t && t.kind === 'diff' && t.spec.path === 'c1.txt' && t.view.entry; });
    assert.equal(await page.evaluate(() => window.skiffcode.active.activeTab.view.editor.getModel().original.getValue()), 'ours');
    await page.click(`${conf}:has-text("c1.txt")`, { button: 'right' });
    await page.waitForSelector('.menu-item span:text-is("Stage")');
    assert.equal(await page.locator('.menu-item:has-text("Discard")').count(), 0, 'no Discard in the menu');
    assert.equal(await page.locator('.menu-item:has-text("Stash")').count(), 0, 'no Stash in the menu');
    await page.evaluate(() => import('/js/dialogs.js').then(m => m.closeMenu()));
    await page.click(`${conf}:has-text("c2.txt")`, { modifiers: ['Shift'] });
    assert.equal(await page.locator(`${conf}.selected`).count(), 2);
    await page.hover(`${conf}:has-text("c2.txt")`);
    await page.click(`${conf}:has-text("c2.txt") button[title=Stage]`);
    await spySend();
    await page.evaluate(() => { window.__sent.length = 0; });
    await page.waitForSelector('.modal-title >> text=Mark 2 files as resolved?');
    await page.click('.modal .btn >> text=Cancel');
    await page.waitForSelector('.modal-back', { state: 'detached' }); // the answer is handled; a stage call would be sent by now
    assert.equal(await page.evaluate(() => window.__sent.filter(m => m.method === 'git.stage').length), 0, 'cancel sends no stage call');
    assert.equal(await page.locator(conf).count(), 2, 'cancel stages nothing');
    // one file: a single click, as before
    await page.click(`${conf}:has-text("c2.txt")`, { modifiers: ['ControlOrMeta'] });
    assert.equal(await page.locator(`${conf}.selected`).count(), 1);
    await page.hover(`${conf}:has-text("c1.txt")`);
    await page.click(`${conf}:has-text("c1.txt") button[title=Stage]`);
    await page.waitForSelector(`${W} .scm-section:has(.scm-section-title:text-is("Staged changes")) .scm-item:has-text("c1.txt")`);
    assert.equal(await page.locator(conf).count(), 1);
    assert.equal(await page.locator('.modal-back').count(), 0, 'no question for one file');
    assert.match(sh('git status --porcelain', repo), /^M  c1\.txt$/m);
    sh('git merge --abort && git reset -q --hard HEAD~2 && git branch -q -D ctmp', repo);
    await page.waitForSelector(`${W} .scm-section-title:text-is("Merge conflicts")`, { state: 'detached' });
  });

  await step('source control: Discard asks first; Cancel keeps the change, Discard restores one file, or several selected files', async () => {
    const W = '.workspace:not(.hidden)';
    const item = n => `${W} .scm-item:has-text("${n}")`;
    const discardBtn = n => `${item(n)} button[title="Discard changes"]`;
    await spySend();
    fs.writeFileSync(path.join(repo, 'README.md'), 'line1\nedited\n');
    await page.waitForSelector(item('README.md'));
    await page.hover(item('README.md'));
    await page.click(discardBtn('README.md'));
    await page.waitForSelector('.modal-title >> text=Discard changes to README.md?');
    await page.evaluate(() => { window.__sent.length = 0; });
    await page.click('.modal .btn >> text=Cancel');
    await page.waitForSelector('.modal-back', { state: 'detached' });
    assert.equal(await page.evaluate(() => window.__sent.filter(m => m.method === 'git.discard').length), 0, 'Cancel sends no discard');
    assert.equal(fs.readFileSync(path.join(repo, 'README.md'), 'utf8'), 'line1\nedited\n');
    await page.hover(item('README.md'));
    await page.click(discardBtn('README.md'));
    await page.waitForSelector('.modal-title >> text=Discard changes to README.md?');
    await page.click('.modal .btn.danger');
    await page.waitForSelector(item('README.md'), { state: 'detached' });
    assert.equal(fs.readFileSync(path.join(repo, 'README.md'), 'utf8'), 'line1\nline2\n', 'the file is back to its committed text');
    // several: a changed file, another changed file and an untracked one, selected together
    fs.writeFileSync(path.join(repo, 'README.md'), 'line1\nedited\n');
    fs.writeFileSync(path.join(repo, 'src/site.css'), 'body { color: blue; }\n');
    fs.writeFileSync(path.join(repo, 'discard-new.txt'), 'new');
    await page.waitForSelector(item('discard-new.txt'));
    await page.waitForSelector(item('site.css'));
    await page.click(item('README.md'), { modifiers: ['ControlOrMeta'] });
    await page.click(item('site.css'), { modifiers: ['ControlOrMeta'] });
    await page.click(item('discard-new.txt'), { modifiers: ['ControlOrMeta'] });
    assert.equal(await page.locator(`${W} .scm-item.selected`).count(), 3);
    await page.hover(item('site.css'));
    await page.click(discardBtn('site.css'));
    await page.waitForSelector('.modal-title >> text=Discard changes to 3 files?');
    await page.waitForSelector('.modal-detail >> text=1 untracked file will be deleted');
    await page.click('.modal .btn.danger');
    await page.waitForSelector(item('discard-new.txt'), { state: 'detached' });
    await page.waitForSelector(item('site.css'), { state: 'detached' });
    assert.equal(fs.readFileSync(path.join(repo, 'README.md'), 'utf8'), 'line1\nline2\n');
    assert.equal(fs.readFileSync(path.join(repo, 'src/site.css'), 'utf8'), 'body { color: red; }\n');
    assert.equal(fs.existsSync(path.join(repo, 'discard-new.txt')), false, 'the untracked file is deleted');
    assert.equal(sh('git status --porcelain', repo).trim(), '', 'nothing left to commit');
  });

  await step('settings open at the top, with Save focused', async () => {
    await page.setViewportSize({ width: 1500, height: 600 }); // short enough that the dialog must scroll
    await page.click('.sb-item[title="Settings"]');
    await page.waitForSelector('.modal-title:text-is("Settings")');
    await page.waitForFunction(() => document.activeElement && document.activeElement.textContent === 'Save');
    const m = await page.evaluate(() => { const el = document.querySelector('.modal'); return { top: el.scrollTop, scrolls: el.scrollHeight > el.clientHeight + 100 }; });
    assert.ok(m.scrolls, 'the dialog scrolls at this size');
    assert.equal(m.top, 0);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.modal-back', { state: 'detached' });
    await page.setViewportSize({ width: 1500, height: 900 });
  });

  const keyRow = id => `.keys-modal .keys-row[data-id="${id}"]`;
  const keyText = id => page.textContent(`${keyRow(id)} .keys-key`);
  const sidebarHidden = () => page.evaluate(() => document.body.classList.contains('no-sidebar'));
  const termKey = init => page.evaluate(i => window.skiffcode.terminalKey(new KeyboardEvent('keydown', i)), init);
  const jumpTitle = () => page.getAttribute('.sidebar-actions button[title^="Jump to"]', 'title');


  await step('settings: 0 minutes stays 0, quoted arguments keep their spaces, font and size apply to open editors', async () => {
    await page.click('.sb-item[title="Settings"]');
    await page.waitForSelector('.modal-title:text-is("Settings")');
    await page.fill('[data-key="unloadAfterMinutes"]', '0');
    await page.fill('[data-key="claudeArgs"]', '--append-system-prompt "a b"');
    await page.fill('[data-key="fontSize"]', '16');
    await page.fill('[data-key="fontFamily"]', `No "Such' Font`);
    await page.click('.modal-buttons .btn.primary');
    const s = await prefsWhen(p => p.fontSize === 16);
    assert.equal(s.unloadAfterMinutes, 0);
    assert.equal(s.fontFamily, 'No Such Font', 'no quotes that would break the font list');
    await page.waitForSelector('.toast.warn >> text=The font “No Such Font” isn’t installed');
    assert.deepEqual(s.claudeArgs, ['--append-system-prompt', 'a b']);
    await page.waitForFunction(() => window.skiffcode.active.allTabs().some(t => t.kind === 'file' && t.editor && t.editor._opts.fontSize === 16), null, { timeout: 3000 });
    const fonts = await page.evaluate(() => window.skiffcode.active.allTabs().map(t => t.editor || (t.view && t.view.editor)).filter(Boolean).map(ed => (ed._opts || ed.getModifiedEditor()._opts).fontFamily));
    assert.ok(fonts.length && fonts.every(f => /^'No Such Font', 'Cascadia Code', .*monospace$/.test(f)), fonts.join('\n'));
    await page.click('.sb-item[title="Settings"]');
    await page.waitForSelector('.modal-title:text-is("Settings")');
    assert.equal(await page.inputValue('[data-key="claudeArgs"]'), '--append-system-prompt "a b"');
    assert.equal(await page.inputValue('[data-key="unloadAfterMinutes"]'), '0');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.modal-back', { state: 'detached' });
    await page.evaluate(() => import('/js/rpc.js').then(r => r.call('settings.set', { values: { unloadAfterMinutes: 30, claudeArgs: [], fontSize: 13, fontFamily: '' } })).then(v => import('/js/store.js').then(m => { m.store.settings = v; })));
  });

  await step('keyboard shortcuts: record keys (plain and reserved keys refused), take one from another action, apply at once', async () => {
    await page.click('.sb-item[title="Settings"]');
    // Escape in a dialog opened from Settings closes only that dialog; Settings keeps its edits
    await page.fill('.modal [data-key=setupCommand]', 'echo unsaved');
    await page.click('.modal .btn >> text=Change keys…');
    await page.waitForSelector('.keys-modal');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.keys-modal', { state: 'detached' });
    assert.equal(await page.locator('.modal-title:text-is("Settings")').count(), 1, 'Settings stays open');
    assert.equal(await page.inputValue('.modal [data-key=setupCommand]'), 'echo unsaved');
    await page.click('.modal .btn >> text=Change keys…');
    await page.waitForSelector('.keys-modal');
    assert.equal(await keyText('toggleSidebar'), 'None');
    await page.click(`${keyRow('toggleSidebar')} .keys-key`);
    await page.keyboard.press('b');
    await page.waitForSelector('.keys-note.warn >> text=Use Ctrl or Alt');
    await page.keyboard.press('Control+v');
    await page.waitForSelector('.keys-note.warn >> text=Ctrl+V is reserved');
    await page.keyboard.press('Escape');
    await page.waitForSelector(`${keyRow('toggleSidebar')} .keys-key:not(.recording)`);
    assert.equal(await keyText('toggleSidebar'), 'None', 'refused keys and Escape leave it unbound');
    await page.click(`${keyRow('toggleSidebar')} .keys-key`);
    await page.keyboard.press('Control+Alt+j');
    await page.waitForSelector('.keys-note >> text=Removed from Jump to session or worktree');
    assert.equal(await keyText('jump'), 'None');
    assert.equal(await keyText('toggleSidebar'), 'Ctrl+Alt+J');
    await page.click(`${keyRow('toggleSidebar')} .keys-key`);
    await page.keyboard.press('Control+Alt+b');
    assert.equal(await keyText('toggleSidebar'), 'Ctrl+Alt+B');
    assert.equal(await jumpTitle(), 'Jump to… (Ctrl+Alt+J)');
    await page.click('.keys-modal .btn >> text=Save');
    await page.waitForSelector('.keys-modal', { state: 'detached' });
    await page.click('.modal .btn >> text=Cancel');
    await page.waitForSelector('.modal-back', { state: 'detached' });
    await page.waitForFunction(() => document.querySelector('.sidebar-actions button[title^="Jump to"]').title === 'Jump to…'); // hints follow the keys
    assert.equal(await sidebarHidden(), false);
    await page.keyboard.press('Control+Alt+b');
    assert.equal(await sidebarHidden(), true, 'the new key works without a reload');
    await page.keyboard.press('Control+Alt+b');
    assert.equal(await sidebarHidden(), false);
    await page.keyboard.press('Control+Alt+j');
    // keys are handled in order: once the sidebar key has toggled, the Jump key was handled too
    await page.keyboard.press('Control+Alt+b');
    assert.equal(await sidebarHidden(), true);
    assert.equal(await page.locator('.qp-input').count(), 0, 'Jump lost its key');
    await page.keyboard.press('Control+Alt+b');
    assert.equal(await sidebarHidden(), false);
    assert.deepEqual((await prefsWhen(p => p.keybindings?.toggleSidebar)).keybindings, { toggleSidebar: 'ctrl+alt+b', jump: '' });
  });

  await step('keyboard shortcuts: switched off, only the palette key works; the palette turns them back on', async () => {
    await page.keyboard.press('Control+Shift+p');
    await page.fill('.qp-input', 'Keyboard shortcuts');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.keys-modal');
    await page.uncheck('.keys-modal .keys-enabled input');
    await page.waitForSelector('.keys-modal .keys-rows.off');
    // Saving sets the value here at once; the server's snapshot for the save follows ~40 ms later and replaces it.
    // Turning shortcuts on before that snapshot lands would be overwritten by it (it still says off), so wait for it.
    await page.evaluate(() => import('/js/rpc.js').then(rpc => { window.__offPushed = false; rpc.on('state', s => { if (s.settings.shortcutsEnabled === false) window.__offPushed = true; }); }));
    await page.click('.keys-modal .btn >> text=Save');
    await page.waitForSelector('.keys-modal', { state: 'detached' });
    await page.waitForFunction(() => window.__offPushed);
    await page.keyboard.press('Control+Alt+b');
    assert.equal(await sidebarHidden(), false, 'shortcuts off: the sidebar key does nothing');
    assert.equal(await termKey({ key: 'p', code: 'KeyP', ctrlKey: true }), true, 'shortcuts off: terminals get Ctrl+P');
    assert.equal((await prefsWhen(p => p.shortcutsEnabled === false)).shortcutsEnabled, false);
    await page.keyboard.press('Control+Shift+p');
    await page.fill('.qp-input', 'Turn shortcuts on');
    await page.waitForSelector('.qp-item.selected >> text=Turn shortcuts on');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.qp-input', { state: 'detached' });
    assert.equal(await termKey({ key: 'p', code: 'KeyP', ctrlKey: true }), false);
    await page.keyboard.press('Control+Alt+b');
    assert.equal(await sidebarHidden(), true, 'shortcuts back on');
    await page.keyboard.press('Control+Alt+b');
    assert.equal(await sidebarHidden(), false);
    assert.equal((await prefsWhen(p => p.shortcutsEnabled === true)).shortcutsEnabled, true);
  });

  await step('keyboard shortcuts: the palette shows the keys; reset restores the defaults', async () => {
    await page.keyboard.press('Control+Shift+p');
    await page.fill('.qp-input', 'Toggle sidebar');
    await page.waitForSelector('.qp-item.selected .qp-desc >> text=Ctrl+Alt+B');
    await page.fill('.qp-input', 'Keyboard shortcuts');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.keys-modal');
    await page.click(`${keyRow('toggleSidebar')} button[title="Reset to default"]`);
    await page.click(`${keyRow('jump')} button[title="Reset to default"]`);
    assert.equal(await keyText('jump'), 'Ctrl+Alt+J');
    await page.click('.keys-modal .btn >> text=Save');
    await page.waitForSelector('.keys-modal', { state: 'detached' });
    const p = await prefsWhen(x => !Object.keys(x.keybindings || {}).length);
    assert.deepEqual([p.keybindings, p.shortcutsEnabled], [{}, true]);
    await page.keyboard.press('Control+Alt+j');
    await page.waitForSelector('.qp-input');
    await page.keyboard.press('Escape');
  });

  await step('panel colors: presets, live preview, saved; terminals follow', async () => {
    const bg = v => page.evaluate(n => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), v);
    await page.click('.sb-item[title="Panel colors"]');
    await page.waitForSelector('.colors-modal');
    await page.click('.colors-modal .btn >> text=Black center');
    assert.equal(await bg('--center-bg'), '#000000', 'live preview');
    await page.click('.colors-modal .btn >> text=Cancel');
    assert.equal(await bg('--center-bg'), '#1f1f1f', 'cancel restores');
    await page.click('.sb-item[title="Panel colors"]');
    await page.click('.colors-modal .btn >> text=Black center');
    await page.fill('.colors-modal .color-hex[data-panel="sidebar"]', '#101010');
    await page.click('.colors-modal .btn >> text=Save');
    await page.waitForSelector('.colors-modal', { state: 'detached' });
    assert.equal(await bg('--panel-sidebar'), '#101010');
    assert.equal(await page.evaluate(() => getComputedStyle(document.getElementById('sidebar')).backgroundColor), 'rgb(16, 16, 16)');
    for (let i = 0; i < 40 && !JSON.parse(fs.readFileSync(path.join(HOME, 'state.json'), 'utf8')).prefs.settings?.colors; i++) await sleep(50);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(HOME, 'state.json'), 'utf8')).prefs.settings.colors, { center: '#000000', bottom: '#000000', sidebar: '#101010' });
  });

  await step('new worktree from the sidebar: Claude starts there in its own workspace', async () => {
    plan('SessionStart,hang');
    await page.hover('.repo-row:has-text("myapp")');
    await page.click('.repo-row:has-text("myapp") .row-actions button');
    await page.waitForSelector('.worktree-form');
    assert.equal(await page.inputValue('.worktree-form .form-row:has-text("Base branch") input'), 'main', 'default base preselected');
    await page.fill('.worktree-form .form-row:has-text("New branch name") input', 'main');
    await page.waitForSelector('.worktree-form .modal-error:has-text("already exists")');
    await page.fill('.worktree-form .form-row:has-text("New branch name") input', 'feat/login');
    await page.waitForSelector('.worktree-form .form-hint:has-text("myapp.worktrees/feat-login")');
    await shot('02a-worktree-form');
    await page.click('.worktree-form .btn.primary');
    await page.waitForSelector('.wt-row.active >> text=feat/login', { timeout: 15000 });
    await page.waitForSelector('.workspace:not(.hidden) .tab.active >> text=feat/login', { timeout: 10000 });
    await page.waitForSelector('.session-row >> text=feat/login');
    await page.waitForFunction(() => document.querySelectorAll('.workspace').length === 2);
    await shot('02-worktree');
  });

  await step('terminals use the panel color', async () => {
    await page.waitForFunction(() => { const t = window.skiffcode.active.activeTab; return t && t.term && t.term.options.theme && t.term.options.theme.background === '#000000'; });
  });

  await step('Copy conversation ID is not offered before the first prompt (the id would change)', async () => {
    assert.equal(await page.evaluate(() => window.skiffcode.active.activeTab.session.prompted), false);
    await page.click('.workspace:not(.hidden) .row-top .tab.active', { button: 'right' });
    await page.waitForSelector('.menu-item >> text=Rename…');
    assert.equal(await page.locator('.menu-item >> text=Copy conversation ID').count(), 0);
    await page.evaluate(() => import('/js/dialogs.js').then(m => m.closeMenu()));
  });

  await step('drag and drop files: from Explorer into a folder, within the Files panel, onto an editor pane and onto sessions', async () => {
    const W = '.workspace:not(.hidden)';
    const wt = await page.evaluate(() => window.skiffcode.active.root);
    const drop = (sel, { files, internal, at } = {}) => page.evaluate(async ({ sel, files, internal, at }) => {
      const el = typeof sel === 'string' ? document.querySelector(sel) : sel;
      const dt = new DataTransfer();
      for (const f of files || []) dt.items.add(new File([f.text], f.name, { type: f.type || 'text/plain' }));
      if (internal) (await import('/js/dnd.js')).startInternal({ dataTransfer: dt }, internal.root, internal);
      const r = el.getBoundingClientRect();
      const p = { clientX: r.left + r.width * (at ? at[0] : 0.5), clientY: r.top + r.height * (at ? at[1] : 0.5) };
      for (const type of ['dragenter', 'dragover', 'drop']) el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt, ...p }));
    }, { sel, files, internal, at });
    await page.click(`${W} .right-tab >> text=Files`);
    await page.waitForSelector(`${W} .file-row >> text=src`);
    // from Explorer onto the "src" folder → copied in
    await drop(`${W} .file-row[data-path="src"]`, { files: [{ name: 'notes.txt', text: 'hello' }] });
    await page.waitForSelector('.toast >> text=Copied 1 file into src');
    assert.equal(fs.readFileSync(path.join(wt, 'src', 'notes.txt'), 'utf8'), 'hello');
    // again → asks before replacing
    await drop(`${W} .file-row[data-path="src"]`, { files: [{ name: 'notes.txt', text: 'hello v2' }] });
    await page.waitForSelector('.modal-title >> text=Replace src/notes.txt?');
    await page.click('.modal .btn >> text=Replace');
    for (let i = 0; i < 40 && fs.readFileSync(path.join(wt, 'src', 'notes.txt'), 'utf8') !== 'hello v2'; i++) await sleep(50);
    assert.equal(fs.readFileSync(path.join(wt, 'src', 'notes.txt'), 'utf8'), 'hello v2');
    // within the Files panel: drag src/notes.txt onto the empty area → moved to the top folder
    await page.waitForSelector(`${W} .file-row[data-path="src/notes.txt"]`);
    await drop(`${W} .file-tree`, { internal: { root: wt, path: 'src/notes.txt', type: 'file' }, at: [0.5, 0.97] });
    for (let i = 0; i < 40 && !fs.existsSync(path.join(wt, 'notes.txt')); i++) await sleep(50);
    assert.ok(fs.existsSync(path.join(wt, 'notes.txt')) && !fs.existsSync(path.join(wt, 'src', 'notes.txt')), 'moved');
    // onto the editor area (a pane showing Claude) → the file opens in that pane
    // a shell to see what gets typed
    // the Claude session in the top pane gets @path
    await drop(`${W} .row-top .term-body:not(.hidden)`, { internal: { root: wt, path: 'notes.txt', type: 'file' } });
    await page.waitForFunction(() => [...document.querySelectorAll('.workspace:not(.hidden) .row-top .stub-term')].some(p => p.textContent.includes('@notes.txt')));
    // a shell (bottom panel) gets the full path
    await page.evaluate(() => window.skiffcode.actions.newSession(null, 'shell')); // shells open in the bottom panel
    await page.waitForFunction(() => { const t = window.skiffcode.active.activeTab; return t && t.session && t.session.kind === 'shell' && t.attached; });
    await sleep(500);
    const shellSel = `${W} .row-bottom .term-body:not(.hidden)`;
    await drop(shellSel, { internal: { root: wt, path: 'notes.txt', type: 'file' } });
    await page.waitForFunction(p => (window.skiffcode.active.activeTab.term.text || '').includes(p), `${wt}/notes.txt`);
    // a Claude session gets @path (checked through the shell, which echoes what's typed)
    await page.evaluate(async () => {
      const { dropOnTerminal, startInternal } = await import('/js/dnd.js');
      const t = window.skiffcode.active.activeTab;
      const dt = new DataTransfer();
      startInternal({ dataTransfer: dt }, t.ws.root, { path: 'src/app.py', type: 'file' });
      const fake = { session: { id: t.sessionId, kind: 'claude' }, ws: t.ws, focus() {} };
      await dropOnTerminal(fake, new DragEvent('drop', { dataTransfer: dt }), null);
    });
    await page.waitForFunction(() => (window.skiffcode.active.activeTab.term.text || '').includes('@src/app.py'));
    // a name with control characters (Ctrl+U, Enter) is refused, and a drag that didn't start here (another page) types nothing
    await page.evaluate(async () => {
      const { dropOnTerminal, startInternal } = await import('/js/dnd.js');
      const t = window.skiffcode.active.activeTab;
      const dt = new DataTransfer();
      startInternal({ dataTransfer: dt }, t.ws.root, { path: 'x\x15echo ctl-pwned\r', type: 'file' });
      await dropOnTerminal(t, new DragEvent('drop', { dataTransfer: dt }), null);
      const foreign = new DataTransfer();
      foreign.setData('application/x-skiffcode-path', JSON.stringify({ root: t.ws.root, path: 'foreign-drag.txt', type: 'file' }));
      await dropOnTerminal(t, new DragEvent('drop', { dataTransfer: foreign }), null);
    });
    await page.waitForSelector('.toast >> text=control characters');
    await page.waitForSelector('.toast >> text=Drag files within one SkiffCode window');
    await sleep(300);
    assert.ok(!/ctl-pwned|foreign-drag/.test(await page.evaluate(() => window.skiffcode.active.activeTab.term.text || '')), 'nothing typed');
    // from Explorer onto a session → saved under SkiffCode's drops folder, path typed
    await drop(shellSel, { files: [{ name: 'screen shot.png', text: 'PNG', type: 'image/png' }] });
    await page.waitForFunction(() => /\/drops\/\d{4}-\d\d-\d\d\/screen-shot\.png/.test(window.skiffcode.active.activeTab.term.text || ''));
    const day = fs.readdirSync(path.join(HOME, 'drops'))[0];
    assert.equal(fs.readFileSync(path.join(HOME, 'drops', day, 'screen-shot.png'), 'utf8'), 'PNG');
    // right-click: copies the selection, or pastes when nothing is selected; Ctrl+C copies a selection
    const host = `${shellSel} .term-host`;
    await page.evaluate(() => window.skiffcode.active.activeTab.term.select('copied-by-right-click'));
    await page.click(host, { button: 'right' });
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'copied-by-right-click');
    assert.equal(await page.evaluate(() => window.skiffcode.active.activeTab.term.hasSelection()), false, 'selection cleared');
    await page.evaluate(() => navigator.clipboard.writeText('echo pasted-$((6*7))'));
    await page.click(host, { button: 'right' });
    await page.waitForFunction(() => (window.skiffcode.active.activeTab.term.text || '').includes('echo pasted-$((6*7))'));
    // a program that captures the mouse never gets the right button: it would paste a second time
    const sent = await page.evaluate(async sel => {
      const { term } = window.skiffcode.active.activeTab;
      const data = [];
      const send = term._d;
      term._d = d => data.push(d);
      term.modes.mouseTrackingMode = 'any';
      const target = document.querySelector(`${sel} .stub-term`);
      for (const button of [2, 0]) target.dispatchEvent(new MouseEvent('mousedown', { button, bubbles: true, cancelable: true }));
      delete term.modes.mouseTrackingMode;
      term._d = send;
      return data;
    }, shellSel);
    assert.deepEqual(sent, ['\x1b[<0;1;1M'], 'only the left button reaches the program');
    await page.evaluate(() => { const t = window.skiffcode.active.activeTab; t.term.select('via-ctrl-c'); t.term.focus(); });
    await page.keyboard.press('Control+c');
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'via-ctrl-c');
    // text dragged in (e.g. from the editor) is typed
    await page.evaluate(sel => {
      const el = document.querySelector(sel);
      const dt = new DataTransfer();
      dt.setData('text/plain', 'dragged-text');
      for (const type of ['dragenter', 'dragover', 'drop']) el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
    }, shellSel);
    await page.waitForFunction(() => (window.skiffcode.active.activeTab.term.text || '').includes('dragged-text'));
    const shellId = await page.evaluate(() => window.skiffcode.active.activeTab.sessionId);
    await page.evaluate(i => import('/js/rpc.js').then(r => r.call('sessions.forget', { id: i })), shellId);
    await page.waitForFunction(() => { const t = window.skiffcode.active.activeTab; return t && t.kind === 'session' && t.session && t.session.kind === 'claude'; });
    // a file from the Files panel onto a pane showing a file → opens there
    await page.click(`${W} .file-row >> text=README.md`);
    await page.waitForSelector(`${W} .row-top .tab.active >> text=README.md`);
    await drop(`${W} .row-top .pane-body`, { internal: { root: wt, path: 'notes.txt', type: 'file' }, at: [0.4, 0.4] });
    await page.waitForSelector(`${W} .row-top .tab.active >> text=notes.txt`);
    for (const name of ['notes.txt', 'README.md']) await page.click(`${W} .row-top .tab:has-text("${name}") .tab-close`);
    fs.rmSync(path.join(wt, 'notes.txt'));
  });

  await step('switching worktrees is instant and keeps each one’s tabs', async () => {
    const t0 = Date.now();
    await page.click('.wt-row >> text=main');
    await page.waitForSelector('.wt-row.active >> text=main');
    await page.waitForSelector('.workspace:not(.hidden) .tab >> text=app.py');
    const switchMs = Date.now() - t0;
    assert.equal(await page.locator('.workspace').count(), 2, 'both workspaces stay loaded');
    await page.click('.wt-row >> text=feat/login');
    await page.waitForSelector('.workspace:not(.hidden) .tab.active >> text=feat/login');
    assert.ok(!(await page.locator('.workspace:not(.hidden) .tab >> text=app.py').count()), 'tabs are per worktree');
    console.log(`      switch took ${switchMs} ms (incl. clicks)`);
  });


  await step('a command picked after switching worktrees acts on the worktree now shown', async () => {
    const feat = await page.evaluate(() => window.skiffcode.active.root);
    await page.evaluate(() => { for (const ws of window.skiffcode.workspaces.values()) ws.showRight('files'); });
    await page.keyboard.press('Control+Shift+P');
    await page.waitForSelector('.qp-input');
    await page.evaluate(p => window.skiffcode.openWorktree(p), repo);
    await page.waitForSelector('.wt-row.active >> text=main');
    await page.fill('.qp-input', 'Show source control');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.skiffcode.active.rightView === 'scm', null, { timeout: 3000 });
    assert.equal(await page.evaluate(p => window.skiffcode.workspaces.get(p).rightView, feat), 'files', 'the hidden worktree is left alone');
    await page.evaluate(p => window.skiffcode.openWorktree(p), feat);
    await page.waitForSelector('.wt-row.active >> text=feat/login');
  });

  await step('a new terminal gets the full width of its pane right away (not a default size)', async () => {
    await page.click('.workspace:not(.hidden) .row-top .tabbar-actions button[title^="New shell"]');
    await page.waitForFunction(() => { const t = window.skiffcode.active.activeTab; return t && t.kind === 'session' && t.attached && t.session && t.session.kind === 'shell'; });
    await sleep(700);
    const { id, cols } = await page.evaluate(() => { const t = window.skiffcode.active.activeTab; return { id: t.sessionId, cols: t.term.cols }; });
    // the terminal fills its pane (a style once shrank tabs to their content)
    const fill = await page.evaluate(() => { const t = window.skiffcode.active.activeTab; const pane = t.el.closest('.pane-body').getBoundingClientRect(); const r = t.el.getBoundingClientRect(); return { w: r.width / pane.width, h: r.height / pane.height }; });
    assert.ok(fill.w > 0.98 && fill.h > 0.98, `terminal fills its pane (${Math.round(fill.w * 100)}% × ${Math.round(fill.h * 100)}%)`);
    const expect = await page.evaluate(() => Math.floor(window.skiffcode.active.activeTab.host.clientWidth / 8));
    assert.equal(cols, expect, 'the tab fills its pane');
    assert.notEqual(cols, 120, 'not the default size');
    await page.evaluate(i => import('/js/rpc.js').then(r => r.sendInput(i, 'stty size\r')), id);
    await page.waitForFunction(c => new RegExp(`\\b\\d+ ${c}\\b`).test(window.skiffcode.active.activeTab.term.text || ''), cols, { timeout: 8000 });
    await page.evaluate(i => import('/js/rpc.js').then(r => r.call('sessions.forget', { id: i })), id);
  });

  await step('a shell in the worktree: type a command, see output', async () => {
    await page.evaluate(() => window.skiffcode.actions.newSession(null, 'shell')); // shells open in the bottom panel
    await page.waitForSelector('.workspace:not(.hidden) .row-bottom .tab.active >> text=shell');
    await sleep(500);
    const id = await page.evaluate(() => window.skiffcode.active.activeTab.sessionId);
    await page.evaluate(i => import('/js/rpc.js').then(r => r.sendInput(i, 'echo "answer=$((40+2))"\r')), id);
    await page.waitForFunction(() => /answer=42/.test(window.skiffcode.active.activeTab.term.text || window.skiffcode.active.activeTab.term.buffer?.active?.getLine?.(0)?.translateToString?.() || ''), null, { timeout: 8000 }).catch(async () => {
      const txt = await page.evaluate(() => { const t = window.skiffcode.active.activeTab.term; const b = t.buffer && t.buffer.active; let s = ''; if (b) for (let i = 0; i < b.length; i++) s += b.getLine(i).translateToString(true) + '\n'; return s || t.text; });
      assert.match(txt, /answer=42/);
    });
  });


  await step('a dropped connection: calls wait for the reconnect, terminals reattach without an "ended" banner, open files are watched again', async () => {
    await spySend();
    await page.evaluate(async () => {
      await window.skiffcode.active.openFile('src/site.css');
      window.__term = window.skiffcode.active.allTabs().find(t => t.kind === 'session' && t.attached && t.session && t.session.kind === 'shell');
    });
    const r = await page.evaluate(async () => {
      const rpc = await import('/js/rpc.js');
      const Real = window.WebSocket;
      let refused = 2; // the first attempts close before they open
      window.WebSocket = class extends Real { constructor(url) { super(refused-- > 0 ? 'ws://127.0.0.1:9/' : url); } };
      window.__drop = m => m.method === 'term.open';
      const t = window.__term;
      void t.attach(); // its term.open is held back, then fails with the connection
      await new Promise(res => { const off = rpc.on('close', () => { off(); res(); }); window.__ws.close(); });
      window.__drop = null;
      window.__sent.length = 0;
      const out = await Promise.race([rpc.call('hello').then(() => 'answered'), new Promise(res => setTimeout(() => res('hung'), 10000))]);
      window.WebSocket = Real;
      return { out, ended: !!t.ended, banner: !t.banner.classList.contains('hidden') };
    });
    assert.deepEqual(r, { out: 'answered', ended: false, banner: false });
    for (let i = errors.length - 1; i >= 0; i--) if (errors[i].includes('ws://127.0.0.1:9/')) errors.splice(i, 1); // the refused attempts above
    await page.waitForFunction(() => window.__term.attached && !window.__term.ended, null, { timeout: 5000 });
    await page.waitForFunction(() => window.__sent.some(m => m.method === 'fs.watch' && m.params.path === 'src/site.css'), null, { timeout: 5000 });
    await page.evaluate(() => { const ws = window.skiffcode.active; ws.closeTab(ws.find(t => t.kind === 'file' && t.path === 'src/site.css')); });
  });

  await step('in a terminal Ctrl+W goes to the program; Alt+W still closes the tab', async () => {
    assert.equal(await termKey({ key: 'w', code: 'KeyW', ctrlKey: true }), true, 'terminalKey passes Ctrl+W');
    await page.click('.workspace:not(.hidden) .tabbar-actions button[title^="New shell"]');
    await page.waitForFunction(() => { const t = window.skiffcode.active.activeTab; return t && t.session && t.session.kind === 'shell' && t.attached; });
    const id = await page.evaluate(() => { const t = window.skiffcode.active.activeTab; t.term.focus(); return t.sessionId; });
    const open = () => page.evaluate(i => window.skiffcode.active.allTabs().some(t => t.sessionId === i), id);
    // a bubbling listener runs after the app's own key handlers, so seeing the key means it was handled
    await page.evaluate(() => { window.__keyed = 0; window.addEventListener('keydown', () => window.__keyed++, { once: true }); });
    await page.keyboard.press('Control+w');
    await page.waitForFunction(() => window.__keyed === 1);
    assert.equal(await page.locator('.modal-back').count(), 0, 'no close question');
    assert.equal(await open(), true, 'Ctrl+W in a terminal keeps the tab');
    await page.keyboard.press('Alt+w');
    await page.waitForFunction(i => !window.skiffcode.active.allTabs().some(t => t.sessionId === i), id);
  });

  await step('comment keys: Ctrl+/ and Shift+Alt+A run the focused editor’s action once; a terminal keeps Ctrl+/; the palette and keys dialog list both', async () => {
    const triggered = () => page.evaluate(() => window.__cmt.editor._triggered.map(a => a.join(' ')));
    // files with a comment syntax get a language that has one
    const names = ['.env', '.env.local', 'prod.env', '.envrc', '.gitignore', 'CODEOWNERS', '.bashrc', 'GNUmakefile', 'rules.mk', '.editorconfig', 'app.conf', 'main.tf', 'prod.tfvars', 'Dockerfile.dev', 'Gemfile', 'notes.txt', 'src/app.py'];
    assert.deepEqual(await page.evaluate(async n => { const { languageOf } = await import('/js/util.js'); return n.map(languageOf); }, names),
      ['dotenv', 'dotenv', 'dotenv', 'shell', 'ignore', 'ignore', 'shell', 'shell', 'shell', 'ini', 'ini', 'hcl', 'hcl', 'dockerfile', 'ruby', 'plaintext', 'python']);
    await page.evaluate(async () => {
      const t = window.__cmt = await window.skiffcode.active.openFile('README.md');
      t.editor._triggered = [];
      t.editor.focus();
    });
    await page.keyboard.press('Control+Slash');
    assert.deepEqual(await triggered(), ['keyboard editor.action.commentLine'], 'one line comment, run by SkiffCode (Monaco’s own binding is stopped)');
    await page.keyboard.press('Shift+Alt+KeyA');
    assert.deepEqual(await triggered(), ['keyboard editor.action.commentLine', 'keyboard editor.action.blockComment']);
    // no editor with text focus: nothing runs
    await page.evaluate(() => document.activeElement.blur());
    await page.keyboard.press('Control+Slash');
    assert.equal((await triggered()).length, 2, 'nothing runs without a focused editor');
    // a focused terminal keeps Ctrl+/ (^_ is undo in shells and Claude Code)
    assert.equal(await termKey({ key: '/', code: 'Slash', ctrlKey: true }), true, 'terminalKey passes Ctrl+/');
    await page.click('.workspace:not(.hidden) .tabbar-actions button[title^="New shell"]');
    await page.waitForFunction(() => { const t = window.skiffcode.active.activeTab; return t && t.session && t.session.kind === 'shell' && t.attached; });
    const id = await page.evaluate(() => { const t = window.skiffcode.active.activeTab; t.term.focus(); return t.sessionId; });
    // SkiffCode stops a key it handles before it reaches the page; seeing it here means it was left alone
    await page.evaluate(() => { window.__keyed = 0; window.addEventListener('keydown', () => window.__keyed++, { once: true }); });
    await page.keyboard.press('Control+Slash');
    await page.waitForFunction(() => window.__keyed === 1, null, { timeout: 3000 });
    await page.keyboard.press('Alt+w');
    await page.waitForFunction(i => !window.skiffcode.active.allTabs().some(t => t.sessionId === i), id);
    // the palette runs the action on the active editor
    await page.evaluate(() => window.skiffcode.active.reveal(window.__cmt));
    await page.keyboard.press('Control+Shift+p');
    await page.fill('.qp-input', 'Toggle line comment');
    await page.waitForSelector('.qp-item.selected .qp-desc >> text=Ctrl+/');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__cmt.editor._triggered.length === 3);
    assert.equal((await triggered())[2], 'keyboard editor.action.commentLine');
    await page.keyboard.press('Control+Shift+p');
    await page.fill('.qp-input', 'Toggle block comment');
    await page.waitForSelector('.qp-item.selected .qp-desc >> text=Alt+Shift+A');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Control+Shift+p');
    await page.fill('.qp-input', 'Keyboard shortcuts');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.keys-modal');
    assert.equal(await keyText('toggleLineComment'), 'Ctrl+/');
    assert.equal(await keyText('toggleBlockComment'), 'Alt+Shift+A');
    await page.click('.keys-modal .btn >> text=Cancel');
    await page.waitForSelector('.keys-modal', { state: 'detached' });
    await page.evaluate(() => { const ws = window.skiffcode.active; ws.closeTab(window.__cmt); });
  });

  await step('bottom panel: move to panel, split right, hide/show, and the layout survives a reload', async () => {
    await page.keyboard.press('Control+p');
    await page.waitForSelector('.qp-input');
    await page.keyboard.type('README');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.workspace:not(.hidden) .row-top .tab.active >> text=README.md');
    await page.click('.workspace:not(.hidden) .row-top .tab:has-text("README.md")', { button: 'right' });
    await page.click('.menu-item >> text=Move to panel');
    await page.waitForSelector('.workspace:not(.hidden) .row-bottom .tab >> text=README.md');
    await page.click('.workspace:not(.hidden) .row-bottom .tab:has-text("README.md")', { button: 'right' });
    await page.click('.menu-item >> text=Split right');
    await page.waitForFunction(() => document.querySelectorAll('.workspace:not(.hidden) .row-bottom .pane').length === 2);
    await shot('02b-panels');
    await page.keyboard.press('Control+Shift+Backquote');
    await page.waitForSelector('.workspace:not(.hidden) .row-bottom.hidden', { state: 'attached' });
    await page.keyboard.press('Control+Shift+Backquote');
    await page.waitForSelector('.workspace:not(.hidden) .row-bottom:not(.hidden)');
    await sleep(700); // layout is saved shortly after changes
    await page.reload();
    await page.waitForSelector('.wt-row.active >> text=feat/login', { timeout: 15000 });
    await page.waitForSelector('.workspace:not(.hidden) .row-bottom .tab >> text=README.md');
    await page.waitForSelector('.workspace:not(.hidden) .row-bottom .tab >> text=shell');
    await page.waitForSelector('.workspace:not(.hidden) .row-top .tab >> text=feat/login');
    assert.equal(await page.locator('.workspace:not(.hidden) .row-bottom .pane').count(), 2, 'bottom split restored');
    // put README back on top for the next steps
    await page.click('.workspace:not(.hidden) .row-bottom .tab:has-text("README.md")', { button: 'right' });
    await page.click('.menu-item >> text=Move to main area');
    await page.waitForSelector('.workspace:not(.hidden) .row-top .tab >> text=README.md');
  });

  await step('Claude asks a question while you look elsewhere → icon, toast, unread badge', async () => {
    await page.click('.wt-row >> text=main');
    plan('SessionStart,sleep:300,UserPromptSubmit,sleep:300,PreToolUse:AskUserQuestion,hang');
    const s = await page.evaluate(() => import('/js/store.js').then(m => m.store.sessions.find(x => x.kind === 'claude')));
    await page.evaluate(id => import('/js/rpc.js').then(r => r.call('sessions.stop', { id }).then(() => r.call('sessions.resume', { id }))), s.id);
    await page.waitForSelector('.session-row .st-question', { timeout: 10000 });
    await page.waitForSelector('.toast >> text=is asking you a question');
    // a second alert for the same session replaces its toast (one per session)
    await page.evaluate(id => import('/js/alerts.js').then(m => m.handleAlert({ sessionId: id, kind: 'permission' }, { show: i => window.skiffcode.actions.focusSession(i), isViewing: () => false })), s.id);
    await page.waitForSelector('.toast >> text=needs permission');
    assert.equal(await page.locator('.toast:has-text("feat/login")').count(), 1, 'one toast per session');
    await page.waitForSelector('.session-row .need-pill.st-question'); // the session itself shows it (no repeated badges while expanded)
    assert.match(await page.title(), /^\(1\)/);
    await shot('03-question');
    await page.click('.toast button >> text=Show');
    await page.waitForSelector('.wt-row.active >> text=feat/login');
    await page.waitForFunction(() => !document.querySelector('.session-row.unread'));
    // answering (here Esc) clears "waiting for you": the toast goes away by itself
    await page.evaluate(id => import('/js/alerts.js').then(m => m.handleAlert({ sessionId: id, kind: 'question' }, { show() {}, isViewing: () => false })), s.id);
    await page.waitForSelector('.toast.warn >> text=is asking you a question');
    await page.evaluate(id => import('/js/rpc.js').then(async r => { await r.call('term.open', { id, cols: 100, rows: 30 }); r.sendInput(id, '\x1b'); }), s.id);
    await page.waitForSelector('.toast.warn', { state: 'detached', timeout: 5000 });
  });

  await step('Claude sessions: Copy conversation ID from the tab and the sidebar', async () => {
    const W = '.workspace:not(.hidden)';
    const s = await page.evaluate(() => import('/js/store.js').then(m => m.store.sessions.find(x => x.kind === 'claude' && x.name === 'feat/login')));
    assert.ok(s.prompted && /^[0-9a-f-]{36}$/.test(s.claudeId));
    await page.click(`${W} .row-top .tab:has-text("feat/login")`, { button: 'right' });
    await page.click('.menu-item >> text=Copy conversation ID');
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), s.claudeId);
    await page.click('.session-row:has-text("feat/login")', { button: 'right' });
    await page.waitForSelector('.menu-item >> text=Copy conversation ID');
    await page.evaluate(() => import('/js/dialogs.js').then(m => m.closeMenu()));
  });

  await step('sidebar lists Claude sessions only, with the Claude icon; rename and close stay in sync', async () => {
    const W = '.workspace:not(.hidden)';
    // the shell in the bottom panel is not in the sidebar
    assert.ok(await page.evaluate(() => import('/js/store.js').then(m => m.store.sessions.some(s => s.kind === 'shell'))));
    assert.equal(await page.locator('.session-row:has-text("shell")').count(), 0, 'no shells in the sidebar');
    assert.equal(await page.locator('.session-row').count(), 1);
    await page.waitForSelector('.session-row .row-icon'); // (answered above, so no longer asking)
    // rename from the tab → sidebar follows
    await page.dblclick(`${W} .row-top .tab:has-text("feat/login")`);
    await page.fill('.modal .input', 'login work');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.session-row >> text=login work');
    await page.waitForSelector(`${W} .row-top .tab >> text=login work`);
    // rename from the sidebar → tab follows
    await page.dblclick('.session-row:has-text("login work")');
    await page.fill('.modal .input', 'login flow');
    await page.keyboard.press('Enter');
    await page.waitForSelector(`${W} .row-top .tab >> text=login flow`);
    await page.waitForSelector('.session-row >> text=login flow');
    // closing the shell tab removes the shell
    await page.hover(`${W} .row-bottom .tab:has-text("shell")`);
    await page.click(`${W} .row-bottom .tab:has-text("shell") .tab-close`);
    await inPageUntil(page, () => import('/js/store.js').then(m => !m.store.sessions.some(s => s.kind === 'shell')), null, { what: 'the shell session to be gone from the store' });
    // a second Claude session shows up in the sidebar; closing its tab removes it there too
    plan('SessionStart,hang');
    await page.click(`${W} .row-top .tabbar-actions button[title^="New Claude session"]`);
    // it asks for a name, suggesting one; that name is passed to Claude too
    await page.waitForSelector('.modal-title >> text=New Claude session');
    assert.equal(await page.inputValue('.modal .input'), 'feat/login 2');
    await page.fill('.modal .input', 'api tests');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelectorAll('.session-row').length === 2, null, { timeout: 10000 });
    await page.waitForSelector('.session-row >> text=api tests');
    await page.waitForSelector(`${W} .row-top .tab.active >> text=api tests`);
    const second = await page.evaluate(() => window.skiffcode.active.activeTab.sessionId);
    const launch = () => fs.readFileSync(process.env.FAKE_LOG, 'utf8').trim().split('\n').map(JSON.parse).find(l => l.env === second);
    for (let i = 0; i < 40 && !launch(); i++) await sleep(50); // the stand-in Claude logs as it starts
    const launched = launch().args;
    assert.equal(launched[launched.indexOf('--name') + 1], 'api tests');
    await inPageUntil(page, id => import('/js/store.js').then(m => m.store.sessions.find(s => s.id === id)?.state === 'idle'), second, { what: 'the second Claude session to be idle' });
    await page.click(`${W} .row-top .tab.active .tab-close`);
    await page.click('.modal .btn >> text=Close session');
    await page.waitForFunction(() => document.querySelectorAll('.session-row').length === 1);
    await inPageUntil(page, id => import('/js/store.js').then(m => !m.store.sessions.some(s => s.id === id)), second, { timeout: 8000, what: 'the closed session to be gone from the store' });
    await shot('03b-sidebar-sync');
  });

  await step('usage in the status bar; account panel: add, use, refresh usage', async () => {
    plan('SessionStart,UserPromptSubmit,Status:63:91,Stop,hang');
    const s = await page.evaluate(() => import('/js/store.js').then(m => m.store.sessions.find(x => x.kind === 'claude')));
    await page.evaluate(id => import('/js/rpc.js').then(r => r.call('sessions.stop', { id }).then(() => r.call('sessions.resume', { id }))), s.id);
    await page.waitForSelector('.sb-item.usage .usage-meter.ok:has-text("63%")', { timeout: 10000 });
    await page.waitForSelector('.sb-item.usage .usage-meter.hot:has-text("91%")');
    assert.match(await page.textContent('.sb-item.usage .usage-reset'), /^↻ (1h 5\dm|2h 0m)$/);
    assert.match(await page.getAttribute('.sb-item.usage', 'title'), /5-hour: 63% used, resets in/);
    await shot('07-usage');
    // The real server on macOS refuses switching and sign-in; the panel's Mac view is checked in the next step
    if (process.platform === 'darwin') return console.log('  - skipped on macOS (no account switching or sign-in there): account panel add, use, refresh');
    // account panel: Add account signs in through a tab; the login is saved when it's done
    const claudeHome = path.join(tmp, 'claude-home');
    fs.mkdirSync(claudeHome, { recursive: true });
    fs.writeFileSync(path.join(claudeHome, '.claude.json'), JSON.stringify({ numStartups: 1 })); // Claude's global config, with no login yet
    const addAccount = async (name, who) => {
      fs.writeFileSync(`${process.env.FAKE_SCRIPT_FILE}.login`, who);
      await page.click('.sb-item.usage');
      await page.click('.accounts-modal .btn >> text=Add account…');
      await page.fill('.modal:not(.accounts-modal) .input', name);
      await page.keyboard.press('Enter');
      // sign-in runs in a shell tab in the bottom panel
      await page.waitForSelector(`.workspace:not(.hidden) .row-bottom .tab >> text=sign in · ${name}`, { timeout: 10000 });
      await page.waitForSelector('.toast >> text=Finish signing in');
      await page.waitForSelector(`.toast >> text=Saved ${name}`, { timeout: 10000 });
    };
    await page.click('.sb-item.usage');
    await page.waitForSelector('.accounts-modal .accounts-current >> text=Not signed in');
    await page.click('.accounts-modal .btn >> text=Done');
    await addAccount('Work', 'work');
    await addAccount('Home', 'home');
    assert.ok(!fs.existsSync(path.join(claudeHome, '.credentials.json')), 'adding never changes the login in use');
    await page.click('.sb-item.usage');
    await page.waitForSelector('.accounts-modal .account:has-text("Work") .account-who >> text=work@example.test');
    // Use: the shared login is Work's at once
    await page.click('.accounts-modal .account:has-text("Work") .btn >> text=Use');
    await page.waitForSelector('.accounts-modal .account.active:has-text("Work") .account-tag >> text=in use');
    await page.waitForSelector('.accounts-modal .accounts-current >> text=Signed in now: work@example.test');
    assert.match(JSON.parse(fs.readFileSync(path.join(claudeHome, '.credentials.json'), 'utf8')).claudeAiOauth.accessToken, /^at-work-/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(claudeHome, '.claude.json'), 'utf8')).oauthAccount.emailAddress, 'work@example.test');
    await page.click('.accounts-modal .account:has-text("Home") .btn >> text=Use');
    await page.waitForSelector('.accounts-modal .account.active:has-text("Home") .account-tag >> text=in use');
    assert.equal(await page.locator('.accounts-modal .account.active').count(), 1, 'the tag moved');
    await page.waitForSelector('.accounts-modal .account.active .usage-meter.ok:has-text("37%")'); // read by the switch
    // refresh reads usage for that account
    await page.click('.accounts-modal .account:has-text("Work") .account-refresh');
    await page.waitForSelector('.accounts-modal .account:has-text("Work") .usage-meter.ok:has-text("37%")');
    await page.waitForSelector('.accounts-modal .account:has-text("Work") .account-updated >> text=Updated');
    await shot('08-accounts');
    await page.click('.accounts-modal .btn >> text=Done');
    await page.waitForSelector('.sb-item.usage .usage-acct >> text=Home');
    assert.equal(await page.locator('.sb-item.usage .usage-meter.ok:has-text("37%")').count(), 1, 'the switch read its usage');
    const st = JSON.parse(fs.readFileSync(path.join(HOME, 'state.json'), 'utf8'));
    assert.deepEqual(st.prefs.accounts.map(a => a.name), ['Work', 'Home']);
  });

  await step('status bar: the refresh button reads usage for the login in use, without opening the account panel', async () => {
    if (process.platform === 'darwin') return console.log('  - skipped on macOS (no saved logins to refresh)');
    await page.waitForSelector('.sb-item.usage .usage-acct >> text=Home');
    await page.evaluate(() => import('/js/store.js').then(m => { m.store.usage = {}; m.notify(); }));
    await page.waitForFunction(() => document.querySelectorAll('.sb-item.usage .usage-meter.unknown').length === 2);
    await page.click('.sb-item.usage .usage-refresh');
    await page.waitForSelector('.sb-item.usage .usage-meter.ok:has-text("37%")');
    assert.equal(await page.locator('.accounts-modal').count(), 0, 'the click did not open the panel');
    assert.equal(await page.locator('.sb-item.usage .usage-refresh:disabled').count(), 0, 'busy state cleared');
  });

  await step('account panel on macOS: no Add, Use or Save as account; a note says why', async () => {
    // Set and opened in one go: a state push in between would bring the server's platform back
    const tip = await page.evaluate(async () => {
      const [{ store }, a] = await Promise.all([import('/js/store.js'), import('/js/accounts.js')]);
      const was = store.platform;
      store.platform = 'darwin';
      try {
        void a.accountsDialog();
        return a.usageItem().title;
      } finally {
        store.platform = was;
      }
    });
    assert.match(tip, /\nClick for details$/);
    await page.waitForSelector('.accounts-modal .accounts-mac >> text=Switching accounts isn’t available on macOS yet. Usage still shows while Claude sessions run.');
    if (process.platform !== 'darwin') assert.ok(await page.locator('.accounts-modal .account').count() > 0, 'saved logins are listed');
    for (const label of ['Add account…', 'Use', 'Save as account…']) assert.equal(await page.locator(`.accounts-modal .btn >> text="${label}"`).count(), 0, label);
    await page.click('.accounts-modal .btn >> text=Done');
    assert.match(await page.getAttribute('.sb-item.usage', 'title'), process.platform === 'darwin' ? /Click for details$/ : /Click to switch account or refresh usage$/);
  });

  await step('usage: a plan with no 5-hour limit shows only the weekly meter', async () => {
    plan('SessionStart,UserPromptSubmit,Status:-:40,Stop,hang');
    const s = await page.evaluate(() => import('/js/store.js').then(m => m.store.sessions.find(x => x.kind === 'claude')));
    await page.evaluate(id => import('/js/rpc.js').then(r => r.call('sessions.stop', { id }).then(() => r.call('sessions.resume', { id }))), s.id);
    await page.waitForSelector('.sb-item.usage .usage-meter.ok:has-text("40%")', { timeout: 10000 });
    assert.deepEqual(await page.locator('.sb-item.usage .usage-meter').allTextContents(), ['wk  40%']);
    assert.match(await page.getAttribute('.sb-item.usage', 'title'), /5-hour: no limit reported/);
  });

  await step('Active panel (needs you + working, by repo) and subagents in the sidebar; collapsible; click opens', async () => {
    await page.click('.wt-row >> text=main');
    await page.waitForSelector('.wt-row.active >> text=main');
    plan('SessionStart,UserPromptSubmit,Agent:Explore:Find auth code,sleep:500,PreToolUse:AskUserQuestion,sleep:6000,AgentDone:1,hang');
    const s = await page.evaluate(() => import('/js/store.js').then(m => m.store.sessions.find(x => x.kind === 'claude')));
    await page.evaluate(id => import('/js/rpc.js').then(r => r.call('sessions.stop', { id }).then(() => r.call('sessions.resume', { id }))), s.id);
    await page.waitForSelector('.active-panel .active-row >> text=login flow', { timeout: 10000 });
    await page.waitForSelector('.session-row:has-text("login flow") .agent-count >> text=1 agent');
    assert.equal(await page.locator('.agent-row').count(), 0, 'subagents start folded into the count');
    await page.waitForSelector('.active-panel .active-row.need >> text=login flow', { timeout: 10000 });
    assert.equal(await page.locator('.active-panel .panel-repo').count(), 0, 'flat list, no repo headings');
    assert.match(await page.textContent('.active-panel .active-row'), /login flow\s*myapp · feat\/login/);
    await page.waitForSelector('.session-row:has-text("login flow") .need-pill >> text=asking');
    // on hover the badge stays next to the buttons, not in the middle of the row
    const badgeGap = async (row, badge) => {
      await page.hover(row);
      return page.evaluate(([r, b]) => {
        const el = document.querySelector(r);
        el.style.width = '600px'; // the bug needs free space in the row
        const gap = el.querySelector('.row-actions').getBoundingClientRect().left - el.querySelector(b).getBoundingClientRect().right;
        el.style.width = '';
        return gap;
      }, [row, badge]);
    };
    const sessionGap = await badgeGap('.session-row:has(.need-pill)', '.need-pill');
    assert.ok(sessionGap <= 8, `session badge next to its buttons (gap ${sessionGap}px)`);
    await shot('03c-badge-hover');
    // badges only where the session is hidden: none while everything is expanded
    assert.equal(await page.locator('.repo-row .badge.need, .wt-row .badge.need').count(), 0);
    await page.click('.wt-row:has-text("feat/login") .twisty');
    await page.waitForSelector('.wt-row:has-text("feat/login") .badge.need');
    const worktreeGap = await badgeGap('.wt-row:has(.badge.need)', '.badge.need');
    assert.ok(worktreeGap <= 8, `worktree badge next to its buttons (gap ${worktreeGap}px)`);
    await page.click('.wt-row:has-text("feat/login") .twisty');
    // the count opens the subagent list (with its type), and the arrow folds it again
    await page.click('.session-row:has-text("login flow") .agent-count');
    await page.waitForSelector('.agent-row:has-text("Find auth code") >> text=Explore');
    await shot('09-active-panel');
    await page.click('.session-row:has-text("login flow") .twisty-hit');
    await page.waitForSelector('.agent-row', { state: 'detached' });
    await page.click('.session-row:has-text("login flow") .twisty-hit');
    await page.waitForSelector('.agent-row >> text=Find auth code');
    await page.click('.active-panel .panel-head');
    await page.waitForSelector('.active-panel .panel-body', { state: 'detached' });
    await page.click('.active-panel .panel-head');
    // click → that session, right away
    await page.click('.active-panel .active-row >> text=login flow');
    await page.waitForSelector('.wt-row.active >> text=feat/login');
    assert.equal(await page.evaluate(id => window.skiffcode.active.activeTab.sessionId === id, s.id), true);
    // a finished subagent disappears
    await page.waitForSelector('.agent-row', { state: 'detached', timeout: 12000 });
    assert.equal(await page.locator('.session-row:has-text("login flow") .agent-count').count(), 0);
  });

  await step('idle worktrees unload (sessions keep running) and come back from their layout; memory readout', async () => {
    // The readout is sampled every 30 s: one taken while the session restarted counts no Claude session until the next.
    await page.waitForFunction(() => /Claude sessions \(1\)/.test((document.querySelector('.sb-item:has(.icon-chip)') || {}).title || ''), null, { timeout: 65000 });
    assert.equal(await page.locator('.workspace').count(), 2);
    await page.click('.sb-item:has(.icon-chip)');
    await page.waitForSelector('.toast >> text=Unloaded 1 worktree');
    assert.equal(await page.locator('.workspace').count(), 1, 'the other worktree was unloaded');
    await page.waitForSelector('.sb-item:has(.icon-chip) >> text=1/2');
    await page.click('.wt-row >> text=main');
    await page.waitForSelector('.workspace:not(.hidden) .tab >> text=app.py');
    assert.equal(await page.locator('.workspace').count(), 2);
    await page.click('.wt-row >> text=feat/login');
    await page.waitForSelector('.wt-row.active >> text=feat/login');
    assert.ok(await page.evaluate(() => import('/js/store.js').then(m => m.store.sessions.some(x => x.kind === 'claude' && x.state !== 'ended'))), 'Claude kept running');
  });


  await step('an unloaded worktree stops following git changes', async () => {
    const feat = await page.evaluate(() => window.skiffcode.active.root);
    const unloaded = await page.evaluate(p => {
      const app = window.skiffcode;
      window.__leak = 0;
      app.workspaces.get(p).scm.refresh = () => { window.__leak++; };
      app.unloadIdle(true);
      return !app.workspaces.has(p);
    }, repo);
    assert.ok(unloaded, 'main was unloaded');
    const seen = page.evaluate(p => import('/js/rpc.js').then(rpc => new Promise(res => {
      const off = rpc.on('git.changed', e => { if (e.root === p) { off(); res(true); } });
      setTimeout(() => res(false), 5000);
    })), repo);
    await sleep(100);
    sh('touch .git/HEAD', repo);
    assert.ok(await seen, 'git reported a change');
    await sleep(400);
    assert.equal(await page.evaluate(() => window.__leak), 0);
    await page.evaluate(async ([a, b]) => { await window.skiffcode.openWorktree(a); await window.skiffcode.openWorktree(b); }, [repo, feat]);
    await page.waitForSelector('.wt-row.active >> text=feat/login');
  });

  await step('adding a repo with earlier Claude conversations offers them; resume one as a SkiffCode session', async () => {
    const third = path.join(tmp, 'code', 'third');
    fs.mkdirSync(third);
    sh('git init -q -b main && git -c user.email=t@t -c user.name=t commit -q --allow-empty -m x', third);
    const id = '12345678-aaaa-4bbb-8ccc-1234567890ab';
    const proj = path.join(tmp, 'claude-home', 'projects', third.replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, `${id}.jsonl`), [
      { type: 'user', cwd: third, timestamp: new Date().toISOString(), message: { role: 'user', content: 'Refactor the payment webhooks' } },
      { type: 'user', cwd: third, message: { role: 'user', content: 'and add retries' } },
    ].map(x => JSON.stringify(x)).join('\n') + '\n');
    plan('SessionStart,hang');
    await page.evaluate(p => import('/js/rpc.js').then(r => r.call('repos.add', { path: p })), third);
    await page.waitForSelector('.repo-row >> text=third');
    await page.evaluate(p => window.skiffcode.openWorktree(p), third);
    await page.waitForSelector('.toast >> text=Found 1 earlier Claude conversation', { timeout: 10000 });
    await page.click('.toast:has-text("earlier Claude conversation") button >> text=Show');
    await page.waitForSelector('.resume-item >> text=Refactor the payment webhooks');
    assert.match(await page.textContent('.resume-item .resume-meta'), /2 prompts/);
    await page.fill('.resume-modal .input', 'nothing like this');
    await page.waitForSelector('.resume-empty >> text=No conversations match');
    await page.fill('.resume-modal .input', 'payment');
    await shot('10-resume');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.resume-modal', { state: 'detached' });
    await page.waitForSelector('.workspace:not(.hidden) .tab.active >> text=Refactor the payment webhooks');
    await page.waitForSelector('.session-row >> text=Refactor the payment webhooks');
    const resumed = () => fs.readFileSync(process.env.FAKE_LOG, 'utf8').trim().split('\n').map(JSON.parse).some(l => l.args[l.args.indexOf('--resume') + 1] === id && l.cwd === third);
    for (let i = 0; i < 40 && !resumed(); i++) await sleep(50); // the stand-in Claude logs as it starts
    assert.ok(resumed(), 'Claude resumed that conversation in that folder');
    // the paste box takes the line Claude prints on exit; an open conversation isn't duplicated
    await page.click('.wt-row:has-text("main") >> nth=-1', { button: 'right' });
    await page.click('.menu-item >> text=Resume Claude conversation…');
    await page.waitForSelector('.resume-item >> text=open in SkiffCode');
    await page.fill('.resume-modal .input', `claude --resume ${id}`);
    await page.waitForSelector('.resume-modal .btn.primary >> text=Resume pasted ID');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.resume-modal', { state: 'detached' });
    assert.equal(await page.evaluate(i => import('/js/store.js').then(m => m.store.sessions.filter(s => s.claudeId === i).length), id), 1);
    await page.click('.wt-row >> text=feat/login');
    await page.waitForSelector('.wt-row.active >> text=feat/login');
  });

  await step('review changes vs base: file list + diff with the live file on the right', async () => {
    const wt = await page.evaluate(() => window.skiffcode.active.root);
    fs.writeFileSync(path.join(wt, 'README.md'), 'line1\nline2 changed\n');
    fs.writeFileSync(path.join(wt, 'new.css'), '.x{}\n');
    await page.click('.workspace:not(.hidden) .right-tab >> text=Changes');
    await page.waitForSelector('.workspace:not(.hidden) .review-link');
    await page.click('.workspace:not(.hidden) .review-link');
    await page.waitForSelector('.workspace:not(.hidden) .review-file >> text=README.md');
    await page.waitForSelector('.workspace:not(.hidden) .review-file >> text=new.css');
    await page.click('.workspace:not(.hidden) .review-file >> text=README.md');
    await page.waitForSelector('.workspace:not(.hidden) .review-file.selected >> text=README.md');
    await sleep(300);
    await page.waitForFunction(() => { const t = window.skiffcode.active.activeTab; const m = t.view && t.view.editor.getModel && t.view.editor.getModel(); return m && m.modified && m.modified.getValue() === 'line1\nline2 changed\n'; });
    const sides = await page.evaluate(() => { const t = window.skiffcode.active.activeTab; const m = t.view.editor.getModel(); return { left: m.original.getValue(), right: m.modified.getValue(), live: !!t.view.entry }; });
    assert.equal(sides.left, 'line1\nline2\n', 'left = base version');
    assert.equal(sides.live, true, 'right side is the real (editable) file');
    await shot('04-review');
  });


  await step('review: switching files with unsaved edits asks first; Cancel stays, Save writes the file', async () => {
    const W = '.workspace:not(.hidden)';
    const wt = await page.evaluate(() => window.skiffcode.active.root);
    await page.evaluate(() => { // only the review holds the file (an open editor tab would keep the edits)
      const ws = window.skiffcode.active;
      const ed = ws.find(t => t.kind === 'file' && t.path === 'README.md');
      if (ed) ws.hideTab(ed);
      ws.activeTab.view.entry.model.setValue('line1\nline2 edited in review\n');
    });
    await page.click(`${W} .review-file >> text=new.css`);
    await page.waitForSelector('.modal-title >> text=Save changes to README.md?');
    await page.click('.modal-buttons .btn >> text=Cancel');
    await page.waitForSelector('.modal-back', { state: 'detached' });
    await sleep(200);
    assert.equal(await page.evaluate(() => window.skiffcode.active.activeTab.view.path), 'README.md', 'Cancel keeps the file');
    await page.click(`${W} .review-file >> text=new.css`);
    await page.waitForSelector('.modal-title >> text=Save changes to README.md?');
    await page.click('.modal-buttons .btn.primary');
    await page.waitForFunction(() => window.skiffcode.active.activeTab.view.path === 'new.css');
    assert.equal(fs.readFileSync(path.join(wt, 'README.md'), 'utf8'), 'line1\nline2 edited in review\n');
  });

  await step('review: git versions of files it no longer shows are freed', async () => {
    const freed = await page.evaluate(() => {
      const t = window.skiffcode.active.activeTab;
      return monaco.editor.getModel(monaco.Uri.from({ scheme: 'skiffcode-git', path: `${t.ws.root}/README.md`, query: t.from })) === null;
    });
    assert.ok(freed);
  });

  await step('review: a background change keeps a file with unsaved edits shown, without asking', async () => {
    const W = '.workspace:not(.hidden)';
    const wt = await page.evaluate(() => window.skiffcode.active.root);
    await page.evaluate(() => window.skiffcode.active.activeTab.view.entry.model.setValue('.x{color:red}\n'));
    fs.rmSync(path.join(wt, 'new.css'));
    await page.waitForSelector(`${W} .review-file >> text=new.css`, { state: 'detached' });
    await sleep(500);
    assert.equal(await page.locator('.modal-back').count(), 0, 'no question');
    const r = await page.evaluate(() => { const v = window.skiffcode.active.activeTab.view; return { path: v.path, text: v.entry && v.entry.model.getValue() }; });
    assert.deepEqual(r, { path: 'new.css', text: '.x{color:red}\n' });
  });

  await step('review: closing it with unsaved edits asks first', async () => {
    const close = '.workspace:not(.hidden) .tab.active:has-text("Review changes") .tab-close';
    await page.click(close);
    await page.waitForSelector('.modal-title >> text=Save changes to new.css?');
    await page.click('.modal-buttons .btn >> text=Cancel');
    await page.waitForSelector('.modal-back', { state: 'detached' });
    assert.ok(await page.evaluate(() => window.skiffcode.active.allTabs().some(t => t.kind === 'review')), 'Cancel keeps the tab');
    await page.click(close);
    await page.click('.modal-buttons .btn.danger');
    await page.waitForFunction(() => !window.skiffcode.active.allTabs().some(t => t.kind === 'review'));
  });

  await step('review: closed while it loads, it lets go of what it was opening', async () => {
    const held = await page.evaluate(async () => {
      const ws = window.skiffcode.active;
      const t = ws.openReview();
      ws.hideTab(t);
      await new Promise(res => setTimeout(res, 1500));
      return { entry: !!t.view.entry, tmp: (t.view.tmpModels || []).filter(m => !m.isDisposed()).length };
    });
    assert.deepEqual(held, { entry: false, tmp: 0 });
  });

  await step('opening the same diff again keeps its unsaved edits', async () => {
    const r = await page.evaluate(async () => {
      const ws = window.skiffcode.active;
      const spec = { path: 'README.md', left: { ref: ':0' }, right: 'live', label: 'Working tree' };
      const t = ws.openDiff(spec);
      await t.ready;
      t.view.entry.model.setValue('line1\nunsaved in diff\n');
      const again = ws.openDiff(spec);
      await again.ready;
      const out = { same: again === t, text: again.view.entry.model.getValue() };
      ws.hideTab(again);
      return out;
    });
    assert.deepEqual(r, { same: true, text: 'line1\nunsaved in diff\n' });
  });

  await step('a failed worktree list keeps that repo’s open worktrees', async () => {
    await spySend();
    const feat = await page.evaluate(() => window.skiffcode.active.root);
    const third = path.join(tmp, 'code', 'third');
    const r = await page.evaluate(async ([repoPath, thirdPath, featPath]) => {
      const { store, loadWorktrees } = await import('/js/store.js');
      window.__rewrite = m => (m.method === 'worktrees.list' && m.params.repo === repoPath ? { ...m, method: 'worktrees.broken' } : null);
      await loadWorktrees(repoPath);
      window.__rewrite = null;
      const failed = !!store.worktrees.get(repoPath).error;
      await window.skiffcode.openWorktree(thirdPath);
      return { failed, kept: window.skiffcode.workspaces.has(featPath) && window.skiffcode.workspaces.has(repoPath) };
    }, [repo, third, feat]);
    assert.deepEqual(r, { failed: true, kept: true });
    await page.evaluate(async ([repoPath, featPath]) => {
      const { loadWorktrees } = await import('/js/store.js');
      await loadWorktrees(repoPath);
      await window.skiffcode.openWorktree(featPath);
    }, [repo, feat]);
    await page.waitForSelector('.wt-row.active >> text=feat/login');
  });

  await step('search panel and quick open', async () => {
    await page.keyboard.press('Control+Shift+F');
    await page.fill('.workspace:not(.hidden) .search-view .search-row .input', 'greet');
    await page.waitForSelector('.workspace:not(.hidden) .search-hit');
    await page.click('.workspace:not(.hidden) .search-hit');
    await page.waitForSelector('.workspace:not(.hidden) .tab.active >> text=app.py');
    await page.keyboard.press('Control+p');
    await page.waitForSelector('.qp-input');
    await page.keyboard.type('site');
    await page.waitForSelector('.qp-item.selected >> text=site.css');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.workspace:not(.hidden) .tab.active >> text=site.css');
    await shot('05-search');
  });

  await step('viewers: images and PDFs open in a tab; HTML previews live and sandboxed; web pages and links in a tab', async () => {
    const wt = await page.evaluate(() => window.skiffcode.active.root);
    fs.mkdirSync(path.join(wt, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'docs', 'logo.png'), png(40, 20));
    fs.writeFileSync(path.join(wt, 'docs', 'guide.pdf'), '%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');
    fs.writeFileSync(path.join(wt, 'docs', 'style.css'), '#t { color: rgb(1, 2, 3); }');
    fs.writeFileSync(path.join(wt, 'docs', 'index.html'), '<!doctype html><link rel=stylesheet href="style.css"><p id=t>v1</p><p id=probe></p>' +
      '<script>let r = []; try { parent.document.title; r.push("parent:open"); } catch { r.push("parent:blocked"); } try { localStorage.x = 1; r.push("storage:open"); } catch { r.push("storage:blocked"); } document.getElementById("probe").textContent = r.join(" ");</script>');
    await page.click('.workspace:not(.hidden) .right-tab >> text=Files');
    await page.click('.workspace:not(.hidden) .file-row >> text=docs');
    // image
    await page.click('.workspace:not(.hidden) .file-row >> text=logo.png');
    await page.waitForSelector('.workspace:not(.hidden) .tab.active >> text=logo.png');
    await page.waitForSelector('.workspace:not(.hidden) .viewer-info >> text=40 × 20');
    assert.equal(await page.evaluate(() => window.skiffcode.active.activeTab.kind), 'view');
    await page.click('.workspace:not(.hidden) .viewer-img');
    await page.waitForSelector('.workspace:not(.hidden) .viewer-info >> text=100%');
    await shot('05b-image');
    // PDF: the browser's own viewer in a frame
    await page.click('.workspace:not(.hidden) .file-row >> text=guide.pdf');
    await page.waitForSelector('.workspace:not(.hidden) .tab.active >> text=guide.pdf');
    const pdfSrc = await page.getAttribute('.workspace:not(.hidden) .tab-body:not(.hidden) .viewer-pdf iframe', 'src');
    assert.match(pdfSrc, /^\/view\/[0-9a-f]{32}\/docs\/guide\.pdf\?v=/);
    // HTML: opens as code; preview to the side, with its CSS, sandboxed, live on save
    await page.dblclick('.workspace:not(.hidden) .file-row >> text=index.html');
    await page.waitForSelector('.workspace:not(.hidden) .tab.active >> text=index.html');
    assert.equal(await page.evaluate(() => window.skiffcode.active.activeTab.kind), 'file', 'HTML still opens in the editor');
    await page.click('.workspace:not(.hidden) .pane:has(.tab.active:has-text("index.html")) .tabbar-actions .icon-btn[title="Open preview to the side"]');
    await page.waitForSelector('.workspace:not(.hidden) .tab.active >> text=Preview index.html');
    const frame = page.frameLocator('.workspace:not(.hidden) .tab-body:not(.hidden) .viewer-html iframe');
    await frame.locator('#t', { hasText: 'v1' }).waitFor();
    assert.equal(await frame.locator('#t').evaluate(e => getComputedStyle(e).color), 'rgb(1, 2, 3)', 'relative CSS loads');
    assert.equal(await frame.locator('#probe').textContent(), 'parent:blocked storage:blocked', 'the page can’t reach SkiffCode');
    assert.equal(await page.evaluate(() => window.skiffcode.active.activeTab.pane.row.panes.length > 1), true, 'opened to the side');
    fs.writeFileSync(path.join(wt, 'docs', 'index.html'), '<!doctype html><link rel=stylesheet href="style.css"><p id=t>v2</p>');
    await frame.locator('#t', { hasText: 'v2' }).waitFor({ timeout: 5000 });
    await shot('05c-html-preview');
    // web pages
    // a plain click goes to your browser; Ctrl+click opens a tab here
    const opened = await page.evaluate(u => import('/js/viewers.js').then(m => {
      const calls = [];
      const real = window.open;
      window.open = (...a) => { calls.push(a[0]); return null; };
      try { m.openLink(window.skiffcode, u, { ctrlKey: false }); } finally { window.open = real; }
      return { calls, tabs: window.skiffcode.active.allTabs().filter(t => t.kind === 'web').length };
    }), `${web}/ok`);
    assert.deepEqual(opened, { calls: [`${web}/ok`], tabs: 0 });
    await page.evaluate(u => import('/js/viewers.js').then(m => m.openLink(window.skiffcode, u, { ctrlKey: true })), `${web}/ok`);
    await page.waitForSelector(`.workspace:not(.hidden) .tab.active >> text=127.0.0.1:${webPort}`);
    await page.frameLocator('.workspace:not(.hidden) .tab-body:not(.hidden) .viewer-web iframe').locator('h1', { hasText: 'local app' }).waitFor();
    await page.fill('.workspace:not(.hidden) .tab-body:not(.hidden) .viewer-url', `${web}/deny`);
    await page.press('.workspace:not(.hidden) .tab-body:not(.hidden) .viewer-url', 'Enter');
    await page.waitForSelector('.workspace:not(.hidden) .tab-body:not(.hidden) .viewer-blocked >> text=Open in your browser');
    await shot('05d-web');
    // the layout keeps viewers and pages
    await page.evaluate(() => window.skiffcode.active.saveLayout());
    const kinds = await page.evaluate(() => window.skiffcode.active.allTabs().map(t => t.serialize()).filter(Boolean).map(x => x.kind));
    assert.ok(kinds.includes('view') && kinds.includes('web'));
    // close the extras so later steps see the usual layout
    await page.evaluate(async () => { const ws = window.skiffcode.active; for (const t of ws.allTabs()) if (['view', 'web'].includes(t.kind) || (t.kind === 'file' && t.path.startsWith('docs/'))) await ws.closeTab(t); });
  });

  await step('viewers: an image preview follows its file on disk while its folder is collapsed in the Files panel', async () => {
    const wt = await page.evaluate(() => window.skiffcode.active.root);
    fs.mkdirSync(path.join(wt, 'pics'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'pics', 'p.png'), png(40, 20));
    await page.click('.workspace:not(.hidden) .right-tab >> text=Files');
    await page.evaluate(() => window.skiffcode.active.openFile('pics/p.png', { preview: false }));
    await page.waitForSelector('.workspace:not(.hidden) .viewer-info >> text=40 × 20');
    assert.equal(await page.locator('.workspace:not(.hidden) .file-row[data-path="pics/p.png"]').count(), 0, 'the folder is collapsed');
    fs.writeFileSync(path.join(wt, 'pics', 'p.png'), png(60, 30));
    await page.waitForSelector('.workspace:not(.hidden) .viewer-info >> text=60 × 30', { timeout: 5000 });
    await page.evaluate(async () => { const ws = window.skiffcode.active; for (const t of ws.allTabs()) if (t.kind === 'view') await ws.closeTab(t); });
  });

  await step('paths in terminal output are links: click, Ctrl+click, right-click menu; a browser tab takes paths', async () => {
    const wt = await page.evaluate(() => window.skiffcode.active.root);
    // a report outside the worktree, with its own CSS next to it
    const rep = path.join(tmp, 'reports', 'cov');
    fs.mkdirSync(rep, { recursive: true });
    fs.writeFileSync(path.join(rep, 'index.html'), '<!doctype html><link rel=stylesheet href="s.css"><h1 id=r>coverage 93%</h1>');
    fs.writeFileSync(path.join(rep, 's.css'), '#r { color: rgb(4, 5, 6); }');
    await page.evaluate(() => window.skiffcode.actions.newSession(null, 'shell')); // shells open in the bottom panel
    await page.waitForSelector('.workspace:not(.hidden) .row-bottom .tab.active >> text=shell');
    await sleep(400);
    const id = await page.evaluate(() => window.skiffcode.active.activeTab.sessionId);
    const report = path.join(rep, 'index.html');
    await page.evaluate(([i, r]) => import('/js/rpc.js').then(m => m.sendInput(i, `clear; printf '%s\\n' '⎿  Report: ${r}' 'see src/app.py:2 and README.md, not nothing/here.txt' 'and https://example.com/a/b.html'\r`)), [id, report]);
    await page.waitForFunction(i => /\nsee src/.test(window.skiffcode.active.allTabs().find(t => t.sessionId === i).term.text), id);
    await sleep(300);
    // which rows hold what (the typed command is echoed too: take the printed lines)
    const found = await page.evaluate(async i => {
      const t = window.skiffcode.active.allTabs().find(x => x.sessionId === i).term;
      const b = t.buffer.active;
      const out = [];
      for (let y = 1; y <= b.length; y++) {
        const s = b.getLine(y - 1).translateToString();
        if (/^(⎿|see |and https)/.test(s)) for (const l of await t.links(y)) out.push({ y, text: l.text, sx: l.range.start.x, ex: l.range.end.x });
      }
      return out;
    }, id);
    const texts = found.map(f => f.text);
    assert.ok(texts.includes(report), `the report path is a link: ${JSON.stringify(texts)}`);
    assert.ok(texts.includes('src/app.py:2') && texts.includes('README.md'), JSON.stringify(texts));
    assert.ok(!texts.some(t => /nothing|example\.com/.test(t)), 'only existing files, and not URLs');
    const r = found.find(f => f.text === report);
    assert.equal(r.ex - r.sx + 1, report.length, 'the underline covers the path');
    const act = (text, ev) => page.evaluate(async ([text, ev, i]) => {
      const t = window.skiffcode.active.allTabs().find(x => x.sessionId === i).term;
      for (let y = 1; y <= t.buffer.active.length; y++) for (const l of await t.links(y)) if (l.text === text) return void l.activate(ev, l.text);
    }, [text, ev, id]);
    // plain click on the report: your browser; a right-click opens nothing (the menu comes instead)
    await page.evaluate(() => { window.__opened = []; window.__realOpen = window.open; window.open = (u, n) => { const w = { opener: 1, location: { href: '' }, close() {} }; window.__opened.push(w); return w; }; });
    await act(report, { button: 2 });
    await page.evaluate(([u, i]) => import('/js/viewers.js').then(m => m.openLink(window.skiffcode, u, { button: 2 })), [`${web}/ok`, id]);
    assert.equal(await page.evaluate(() => window.__opened.length), 0, 'right-click doesn’t open links'); // both calls above are synchronous
    await act(report, { ctrlKey: false });
    await page.waitForFunction(() => window.__opened.length && window.__opened[0].location.href);
    const href = await page.evaluate(() => { window.open = window.__realOpen; return window.__opened[0].location.href; });
    assert.match(href, /\/view\/[0-9a-f]{32}\/index\.html$/);
    const viaBrowser = await fetch(href);
    assert.match(await viaBrowser.text(), /coverage 93%/, 'served without a cookie');
    // Ctrl+click: a preview inside SkiffCode, its CSS loading from next to it
    await act(report, { ctrlKey: true });
    await page.waitForSelector('.workspace:not(.hidden) .row-top .tab.active >> text=Preview index.html');
    // the right-click came first and opens go through the same server calls in order, so it has had its chance by now
    assert.equal(await page.evaluate(() => window.__opened.length), 1, 'only the plain click opened a window');
    const fr = page.frameLocator('.workspace:not(.hidden) .row-top .tab-body:not(.hidden) .viewer-html iframe');
    await fr.locator('#r', { hasText: 'coverage 93%' }).waitFor();
    assert.equal(await fr.locator('#r').evaluate(e => getComputedStyle(e).color), 'rgb(4, 5, 6)');
    // a plain click on code: the editor, at the line
    await act('src/app.py:2', {});
    await page.waitForSelector('.workspace:not(.hidden) .tab.active >> text=app.py');
    // right-click on a path: a menu; elsewhere still copy / paste
    await page.evaluate(async i => {
      const tab = window.skiffcode.active.allTabs().find(t => t.sessionId === i);
      const t = tab.term;
      for (let y = 1; y <= t.buffer.active.length; y++) for (const l of await t.links(y)) if (l.text === 'README.md') l.hover({}, l.text);
      tab.host.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 600 }));
    }, id);
    await page.waitForSelector('.menu-item >> text=Show in Files');
    assert.ok(await page.locator('.menu-item >> text=Open in your browser').count());
    await page.click('.menu-item >> text=Show in Files');
    await page.waitForSelector('.workspace:not(.hidden) .file-row.flash >> text=README.md');
    // globe button: a new browser tab that takes a file path
    await page.click('.workspace:not(.hidden) .row-top .tabbar-actions button[title^="New browser tab"]');
    await page.waitForSelector('.workspace:not(.hidden) .tab.active >> text=New tab');
    await page.fill('.workspace:not(.hidden) .row-top .tab-body:not(.hidden) .viewer-url', `file://${report}`);
    await page.press('.workspace:not(.hidden) .row-top .tab-body:not(.hidden) .viewer-url', 'Enter');
    await page.waitForSelector('.workspace:not(.hidden) .tab.active >> text=index.html');
    await page.frameLocator('.workspace:not(.hidden) .row-top .tab-body:not(.hidden) .viewer-web iframe').locator('#r', { hasText: 'coverage 93%' }).waitFor();
    await shot('05e-path-links');
    await page.evaluate(async i => { const ws = window.skiffcode.active; for (const t of ws.allTabs()) if (['view', 'web'].includes(t.kind) || t.sessionId === i) await ws.closeTab(t); }, id);
  });

  await step('Reveal in file manager: the Files menu and the terminal path menu ask the server, with the absolute path', async () => {
    const W = '.workspace:not(.hidden)';
    const root = await page.evaluate(() => window.skiffcode.active.root);
    const revealed = () => page.evaluate(() => window.__held.map(m => m.params));
    // held back and recorded here (a dropped call is not in __sent): the real server would open a file manager on this desktop.
    // A held call never answers, and nothing waits for it.
    await page.evaluate(() => { window.__held = []; window.__drop = m => m.method === 'fs.reveal' && !!window.__held.push(m); });
    try {
      await page.click(`${W} .file-row[data-path="README.md"]`, { button: 'right' });
      await page.click('.menu-item >> text=Reveal in file manager');
      await page.waitForFunction(() => window.__held.length === 1);
      assert.deepEqual(await revealed(), [{ cwd: root, path: `${root}/README.md` }]);
      // a path printed in a terminal: the same item, for a folder and for a file (the menu items, built from a stub link)
      await page.evaluate(async () => {
        const { linkMenuItems } = await import('/js/termlinks.js');
        const ws = window.skiffcode.active;
        for (const type of ['dir', 'file']) {
          const item = linkMenuItems({ ws }, { kind: 'path', info: { abs: `/outside/${type}`, type, root: null, rel: null } }).find(i => i && i.label === 'Reveal in file manager');
          item.action();
        }
      });
      await page.waitForFunction(() => window.__held.length === 3);
      assert.deepEqual((await revealed()).slice(1), [{ cwd: root, path: '/outside/dir' }, { cwd: root, path: '/outside/file' }]);
    } finally {
      await page.evaluate(() => { window.__drop = null; });
    }
    assert.equal(await page.evaluate(() => window.__sent.filter(m => m.method === 'fs.reveal').length), 0, 'nothing reached the server');
  });

  await step('jump palette and groups / drag-to-reorder repos', async () => {
    await page.evaluate(p => import('/js/rpc.js').then(r => r.call('repos.add', { path: p })), other);
    await page.waitForSelector('.repo-row >> text=other');
    await quiet();
    await page.dragAndDrop('.repo-row:has-text("other")', '.repo-row:has-text("myapp")', { targetPosition: { x: 20, y: 3 } });
    await page.waitForFunction(() => document.querySelector('.repo-row .row-label').textContent === 'other');
    await page.keyboard.press('Control+Alt+j');
    await page.waitForSelector('.qp-sep >> text=Sessions');
    await page.keyboard.press('Escape');
  });

  await step('drag sessions to reorder them within a worktree', async () => {
    plan('SessionStart,hang');
    const wt = path.join(tmp, 'code', 'myapp.worktrees', 'feat-login');
    const ids = [];
    for (const name of ['order-a', 'order-b']) {
      ids.push(await page.evaluate(([p, n]) => import('/js/rpc.js').then(r => r.call('sessions.create', { kind: 'claude', worktreePath: p, name: n, cols: 80, rows: 24 })).then(x => x.id), [wt, name]));
      await page.waitForSelector(`.session-row >> text=${name}`);
    }
    const order = () => page.evaluate(() => [...document.querySelectorAll('.tree .session-row .row-label')].map(e => e.textContent).filter(t => t.startsWith('order-')));
    assert.deepEqual(await order(), ['order-a', 'order-b']);
    await activePanel(false);
    await quiet();
    // Read in the page: a locator can lose its row to a sidebar rebuild between finding it and measuring it.
    const [from, to] = await page.evaluate(() => ['order-b', 'order-a'].map(t => {
      const row = [...document.querySelectorAll('.tree .session-row')].find(r => r.textContent.includes(t));
      const { x, y, width, height } = row.getBoundingClientRect();
      return { x, y, width, height };
    }));
    await page.mouse.move(from.x + 40, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + 40, to.y + to.height * 0.25, { steps: 6 });
    await page.evaluate(i => import('/js/rpc.js').then(r => r.call('sessions.setUnread', { id: i, unread: true })), ids[0]); // a state change in mid-drag
    await sleep(200);
    await page.mouse.up();
    await page.waitForFunction(() => [...document.querySelectorAll('.tree .session-row .row-label')].map(e => e.textContent).filter(t => t.startsWith('order-'))[0] === 'order-b');
    assert.deepEqual(await order(), ['order-b', 'order-a']);
    await page.reload();
    await page.waitForSelector('.wt-row.active >> text=feat/login', { timeout: 15000 });
    await page.waitForSelector('.tree .session-row >> text=order-a');
    assert.deepEqual(await order(), ['order-b', 'order-a'], 'the order is saved');
    await activePanel(true);
    for (const id of ids) await page.evaluate(i => import('/js/rpc.js').then(r => r.call('sessions.forget', { id: i })), id);
    await page.waitForSelector('.session-row:has-text("order-")', { state: 'detached' });
  });

  await step('drag worktrees to reorder them under their repo; the main checkout stays first', async () => {
    const rpc = (m, a) => page.evaluate(([m, a]) => import('/js/rpc.js').then(r => r.call(m, a)), [m, a]);
    const repoPath = path.join(tmp, 'code', 'myapp');
    const extra = await rpc('worktrees.create', { repo: repoPath, newBranch: 'drag-wt', base: 'main', startClaude: false });
    await page.waitForSelector('.wt-row >> text=drag-wt');
    const orderIn = () => {
      const block = [...document.querySelectorAll('.tree .tree-item')].find(b => b.textContent.includes('drag-wt'));
      return block ? [...block.querySelectorAll('.wt-row .row-label')].map(e => e.textContent) : [];
    };
    const order = () => page.evaluate(orderIn);
    await page.waitForFunction(`(${orderIn})().length === 3`);
    await activePanel(false);
    const [main, ...linked] = await order(); // git's own order of linked worktrees is not fixed
    assert.equal(main, 'main');
    assert.deepEqual([...linked].sort(), ['drag-wt', 'feat/login']);
    const drag = async (from, to, y) => {
      await quiet();
      // Read in the page: a locator can lose its row to a sidebar rebuild between finding it and measuring it.
      const rowBox = text => page.evaluate(t => {
        const block = [...document.querySelectorAll('.tree .tree-item')].find(x => x.textContent.includes('drag-wt'));
        const row = [...block.querySelectorAll('.wt-row')].find(r => r.querySelector('.row-label').textContent === t);
        const { x, y, width, height } = row.getBoundingClientRect();
        return { x, y, width, height };
      }, text);
      const a = await rowBox(from);
      const b = await rowBox(to);
      await page.mouse.move(a.x + 40, a.y + a.height / 2);
      await page.mouse.down();
      await page.mouse.move(b.x + 40, b.y + b.height * y, { steps: 6 });
      await page.mouse.up();
    };
    await drag(linked[1], linked[0], 0.25);
    await page.waitForFunction(`(${orderIn})()[1] === ${JSON.stringify(linked[1])}`);
    const want = ['main', ...[...linked].reverse()];
    assert.deepEqual(await order(), want);
    await drag(want[1], 'main', 0.25); // the main checkout is no drop target
    await sleep(300);
    assert.deepEqual(await order(), want);
    await drag('main', want[2], 0.75); // nor can it be dragged
    await sleep(300);
    assert.deepEqual(await order(), want);
    await page.reload();
    await page.waitForSelector('.wt-row.active >> text=feat/login', { timeout: 15000 });
    await page.waitForSelector('.wt-row >> text=drag-wt');
    assert.deepEqual(await order(), want, 'the order is saved');
    await activePanel(true);
    await rpc('worktrees.remove', { repo: repoPath, path: extra.path, deleteBranch: true, forceBranch: true });
    await page.waitForSelector('.wt-row:has-text("drag-wt")', { state: 'detached' });
  });

  await step('delete a session and its conversation from the sidebar', async () => {
    plan('SessionStart,hang');
    const wt = path.join(tmp, 'code', 'myapp.worktrees', 'feat-login');
    const id = await page.evaluate(p => import('/js/rpc.js').then(r => r.call('sessions.create', { kind: 'claude', worktreePath: p, name: 'throwaway', cols: 80, rows: 24 })).then(x => x.id), wt);
    await page.waitForSelector('.session-row >> text=throwaway');
    const cid = await page.evaluate(i => import('/js/store.js').then(m => m.store.sessions.find(s => s.id === i).claudeId), id);
    const proj = path.join(tmp, 'claude-home', 'projects', wt.replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, `${cid}.jsonl`), JSON.stringify({ type: 'user', cwd: wt, message: { role: 'user', content: 'x' } }) + '\n');
    await page.click('.session-row:has-text("throwaway")', { button: 'right' });
    await page.click('.menu-item >> text=Delete session and conversation…');
    await page.waitForSelector('.modal-title >> text=and its conversation');
    await page.click('.modal .btn >> text=Delete session and conversation');
    await page.waitForSelector('.session-row:has-text("throwaway")', { state: 'detached' });
    for (let i = 0; i < 40 && fs.existsSync(path.join(proj, `${cid}.jsonl`)); i++) await sleep(50);
    assert.ok(!fs.existsSync(path.join(proj, `${cid}.jsonl`)), 'conversation deleted');
    // removing the worktree offers to delete its saved conversations too
    fs.writeFileSync(path.join(proj, 'cccccccc-1111-4222-8333-444444444444.jsonl'), JSON.stringify({ type: 'user', cwd: wt, message: { role: 'user', content: 'old' } }) + '\n');
  });

  await step('remove a worktree from its menu (sessions stopped, folder gone)', async () => {
    const wt = path.join(tmp, 'code', 'myapp.worktrees', 'feat-login');
    await page.click('.wt-row >> text=feat/login', { button: 'right' });
    await page.click('.menu-item >> text=Remove worktree…');
    await page.waitForSelector('.modal-title >> text=Remove worktree');
    await page.waitForSelector('.modal .purge-check >> text=Also delete Claude’s saved conversations for it (1)');
    await page.check('.modal .purge-check input');
    await page.click('.modal .btn >> text=Remove + delete branch');
    await page.waitForFunction(() => ![...document.querySelectorAll('.wt-row')].some(r => r.textContent.includes('feat/login')), null, { timeout: 15000 });
    assert.ok(!fs.existsSync(wt));
    assert.ok(!fs.existsSync(path.join(tmp, 'claude-home', 'projects', wt.replace(/[^a-zA-Z0-9]/g, '-'), 'cccccccc-1111-4222-8333-444444444444.jsonl')), 'its conversations deleted too');
    // the branch had a commit-less history? it was never pushed: SkiffCode asks before force-deleting
    if (await page.locator('.modal-title >> text=isn’t merged').count()) await page.click('.modal .btn >> text=Delete branch');
    await page.waitForSelector('.wt-row.active >> text=main');
    await shot('06-after-remove');
  });

  await step('a worktree removed outside SkiffCode: removing its stale row says so; a window focus refreshes the list', async () => {
    const repoPath = path.join(tmp, 'code', 'myapp');
    await spySend();
    const stale = async name => {
      sh(`git worktree add -q -b ${name} ../myapp.worktrees/${name}`, repoPath);
      await page.waitForSelector(`.wt-row:has-text("${name}")`);
      await quiet();
      // Hold the page's list reload back, as if the server's worktrees.changed never arrived
      await page.evaluate(() => { window.__held = []; window.__drop = m => m.method === 'worktrees.list' && !!window.__held.push(m); });
      sh(`git worktree remove ../myapp.worktrees/${name}`, repoPath);
      await page.waitForFunction(() => window.__held.length > 0);
      assert.equal(await page.locator(`.wt-row:has-text("${name}")`).count(), 1, 'the row is stale');
      await page.evaluate(() => { window.__drop = null; });
    };
    await stale('ext-menu');
    await page.click('.wt-row:has-text("ext-menu")', { button: 'right' });
    await page.click('.menu-item >> text=Remove worktree…');
    await page.waitForSelector('.toast >> text=That worktree was already removed.');
    await page.waitForSelector('.wt-row:has-text("ext-menu")', { state: 'detached' });
    assert.equal(await page.locator('.modal').count(), 0, 'no dialog');

    await stale('ext-focus');
    // Reloads run at most every 3 s: an earlier focus may have used the slot, so repeat
    for (let i = 0; i < 8 && await page.locator('.wt-row:has-text("ext-focus")').count(); i++) {
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await page.waitForSelector('.wt-row:has-text("ext-focus")', { state: 'detached', timeout: 1000 }).catch(() => {});
    }
    assert.equal(await page.locator('.wt-row:has-text("ext-focus")').count(), 0, 'focus reloaded the list');
  });

  await step('Claude sessions: every conversation by repo, worktree and folder; filter, select a suggestion, delete', async () => {
    const hourAgo = new Date(Date.now() - 3600e3);
    const elsewhere = path.join(tmp, 'elsewhere');
    const gone = path.join(tmp, 'gone-folder');
    fs.mkdirSync(elsewhere, { recursive: true });
    const seeds = [
      { id: 'a1111111-0000-4000-8000-000000000001', cwd: repo, text: 'smx alpha in the worktree' },
      { id: 'a1111111-0000-4000-8000-000000000002', cwd: elsewhere, text: 'smx beta outside skiffcode' },
      { id: 'a1111111-0000-4000-8000-000000000003', cwd: gone, text: 'smx gamma in a missing folder' },
      { id: 'a1111111-0000-4000-8000-000000000004', cwd: gone, text: 'smx delta in a missing folder' },
    ];
    const file = s => path.join(tmp, 'claude-home', 'projects', s.cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${s.id}.jsonl`);
    for (const s of seeds) {
      fs.mkdirSync(path.dirname(file(s)), { recursive: true });
      fs.writeFileSync(file(s), JSON.stringify({ type: 'user', cwd: s.cwd, timestamp: hourAgo.toISOString(), message: { role: 'user', content: s.text } }) + '\n');
      fs.utimesSync(file(s), hourAgo, hourAgo); // newer than 2 minutes counts as active and can't be deleted
    }
    const fresh = { id: 'a1111111-0000-4000-8000-000000000005', cwd: elsewhere, text: 'smx fresh just written' };
    fs.writeFileSync(file(fresh), JSON.stringify({ type: 'user', cwd: fresh.cwd, message: { role: 'user', content: fresh.text } }) + '\n');
    const row = s => `.sm-row[data-id="${s.id}"]`;
    plan('SessionStart,hang');
    const runId = await page.evaluate(p => import('/js/rpc.js').then(r => r.call('sessions.create', { kind: 'claude', worktreePath: p, name: 'smx runner', cols: 80, rows: 24 })).then(x => x.id), repo);
    await page.waitForSelector('.session-row:has-text("smx runner")');
    const runner = { id: await page.evaluate(i => import('/js/store.js').then(m => m.store.sessions.find(s => s.id === i).claudeId), runId), cwd: repo };
    fs.writeFileSync(file(runner), JSON.stringify({ type: 'user', cwd: repo, timestamp: hourAgo.toISOString(), message: { role: 'user', content: 'smx running here' } }) + '\n');
    fs.utimesSync(file(runner), hourAgo, hourAgo);
    await page.click('.sidebar-actions button[title="Claude sessions"]');
    await page.waitForSelector('.sm-modal .sm-row');
    for (const s of seeds) await page.waitForSelector(row(s));
    await page.waitForFunction(() => document.activeElement === document.querySelector('.sm-modal .sm-search'), null, { timeout: 3000 }); // typing goes to the search box, not the terminal behind
    // written a moment ago: Claude may still be using it, so it is picked only by hand, never by a suggestion
    assert.equal(await page.isDisabled(`${row(fresh)} input[type=checkbox]`), false);
    assert.equal(await page.getAttribute(`${row(fresh)} input[type=checkbox]`, 'title'), 'Active in the last 2 minutes');
    // a store change that alters nothing shown leaves the rows alone (no redraw: clicks and focus aren't lost).
    // The runner's hook may still be on its way (starting → idle redraws its row for real), so let the app settle first.
    await quiet();
    const kept = await page.evaluate(async sel => {
      const { store, notify, subscribe } = await import('/js/store.js');
      // what the dialog draws from: if a real change lands inside this window, a redraw is right and nothing is asserted
      const shown = () => JSON.stringify([store.repos.map(r => [r.path, r.name, r.kind, ((store.worktrees.get(r.path) || {}).list || []).map(w => [w.path, w.branch, w.detached])]), store.sessions.map(s => [s.id, s.state])]);
      const frames = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      // Deliveries are batched per frame, so a store change that landed before we started may still be pending and our
      // notify() would merge into it. Flush first; the dialog's baseline is the shown() at the last delivery, like ours.
      const deliveries = [];
      const off = subscribe(() => deliveries.push(shown()));
      notify();
      await frames();
      const before = deliveries[deliveries.length - 1];
      deliveries.length = 0;
      // Timeline for the failure message: a redraw by a notification that is not ours shows up here.
      const t0 = performance.now();
      const log = [];
      const at = what => log.push(`+${(performance.now() - t0).toFixed(1)}ms ${what}`);
      const body = document.querySelector('.sm-modal .sm-body');
      const watch = new MutationObserver(list => at(`sm-body children changed (${list.reduce((n, r) => n + r.addedNodes.length + r.removedNodes.length, 0)} nodes)`));
      watch.observe(body, { childList: true, subtree: true });
      const fingerprint = window.__fingerprint();
      const el = document.querySelector(sel);
      el.dataset.kept = '1';
      at('own notify()');
      notify();
      await frames();
      watch.disconnect();
      off();
      return { changed: deliveries.some(d => d !== before), alive: el.isConnected && document.querySelector(sel) === el, log, fingerprint, deliveries: deliveries.length };
    }, row(seeds[1]));
    if (!kept.changed && !kept.alive) console.log(`  re-render guard failed.\n    fingerprint before: ${kept.fingerprint}\n    deliveries: ${kept.deliveries}\n${kept.log.map(l => `    ${l}`).join('\n')}`);
    assert.ok(kept.changed || kept.alive, 'the row was not rebuilt');
    // repo → worktree → conversation, then the folder groups
    const order = await page.evaluate(ids => [...document.querySelectorAll('.sm-modal .sm-group, .sm-modal .sm-row')]
      .map(e => (e.dataset.id && ids.includes(e.dataset.id) ? e.dataset.id : e.dataset.kind ? `${e.dataset.kind}:${e.dataset.name}` : null)).filter(Boolean), seeds.map(s => s.id));
    const at = k => order.indexOf(k);
    assert.ok(at('repo:myapp') >= 0 && at('repo:myapp') < at('worktree:myapp') && at('worktree:myapp') < at(seeds[0].id), `repo, worktree, conversation: ${order}`);
    assert.ok(at('other:Other folders') > at(seeds[0].id) && at('other:Other folders') < at(seeds[1].id), 'Other folders holds the conversation outside SkiffCode');
    assert.ok(at('missing:Missing folders') > at(seeds[1].id) && at('missing:Missing folders') < at(seeds[2].id) && at(seeds[2].id) < at(seeds[3].id), 'Missing folders holds the other two');
    assert.match(await page.textContent(`${row(seeds[0])} .sm-meta`), /1 prompt/);
    assert.match(await page.textContent('.sm-modal .sm-summary'), /\d+ conversations? · [\d.]+ (B|KB|MB|GB)/);
    await page.evaluate(() => document.querySelectorAll('.toast').forEach(t => t.remove())); // earlier toasts cover the bottom bar
    await shot('sm-tree');
    // search
    await page.fill('.sm-modal .sm-search', 'smx beta');
    await page.waitForSelector(row(seeds[2]), { state: 'detached' });
    assert.equal(await page.locator(`${row(seeds[1])}:visible`).count(), 1);
    assert.equal(await page.locator('.sm-modal .sm-row').count(), 1, 'only the match is left');
    await page.fill('.sm-modal .sm-search', '');
    await page.waitForSelector(row(seeds[2]));
    // "Where: Missing folders"
    await page.click('.sm-modal .sm-chip >> text=Missing folders');
    await page.waitForSelector(row(seeds[0]), { state: 'detached' });
    assert.equal(await page.locator(row(seeds[1])).count(), 0);
    assert.equal(await page.locator(`${row(seeds[2])}, ${row(seeds[3])}`).count(), 2);
    await page.click('.sm-modal .sm-chip:text-is("All")');
    await page.waitForSelector(row(seeds[0]));
    // a suggestion selects its set; the others stay unselected
    const set = await page.evaluate(() => import('/js/rpc.js').then(r => r.call('claude.allConversations')).then(r => r.conversations.filter(c => c.cwd && !c.folderExists && !c.block).length));
    await page.click('.sm-modal .sm-suggest button:has-text("In missing folders")');
    await page.waitForSelector(`.sm-modal .sm-bar >> text=${set} selected`);
    for (const s of seeds) assert.equal(await page.isChecked(`${row(s)} input[type=checkbox]`), s.cwd === gone, s.id);
    await shot('sm-suggestion');
    // a search that hides a selected row drops it from the selection, so it can't be deleted unseen
    await page.fill('.sm-modal .sm-search', 'gamma');
    await page.waitForSelector(`.sm-modal .sm-bar >> text=${set - 1} selected`);
    await page.click('.sm-modal .sm-suggest button:has-text("In missing folders")');
    await page.waitForSelector(`.sm-modal .sm-bar >> text=${set} selected`);
    assert.equal(await page.inputValue('.sm-modal .sm-search'), '', 'the suggestion clears the search');
    await page.click('.sm-modal .sm-bar .btn.danger');
    await page.waitForSelector(`.modal-title >> text=Delete ${set} conversation`);
    assert.match(await page.textContent('.modal-detail'), /gone-folder/);
    assert.match(await page.textContent('.modal-detail'), /can.t be undone/);
    await page.click('.modal:not(.sm-modal) .btn.danger');
    await page.waitForSelector(row(seeds[2]), { state: 'detached' });
    await page.waitForSelector(`.toast >> text=Deleted ${set} conversation`);
    assert.equal(await page.locator(row(seeds[3])).count(), 0);
    assert.ok(!fs.existsSync(file(seeds[2])) && !fs.existsSync(file(seeds[3])), 'files deleted');
    assert.ok(fs.existsSync(file(seeds[0])) && fs.existsSync(file(seeds[1])), 'the others stay');
    assert.equal(await page.locator(`${row(seeds[0])}, ${row(seeds[1])}`).count(), 2);
    // Select all adds every row that can be deleted now; the running and the freshly written one stay out
    const pickCount = await page.locator('.sm-modal .sm-row input[type=checkbox][title="Select"]').count();
    assert.ok(pickCount >= 2, `rows to select: ${pickCount}`);
    assert.equal((await page.textContent('.sm-modal .sm-bar .link >> text=Select all')).trim(), `Select all · ${pickCount}`);
    await page.click('.sm-modal .sm-bar .link >> text=Select all');
    await page.waitForSelector(`.sm-modal .sm-bar >> text=${pickCount} selected`);
    assert.equal(await page.locator('.sm-modal .sm-row input[type=checkbox]:checked').count(), pickCount);
    assert.equal(await page.isChecked(`${row(fresh)} input[type=checkbox]`), false, 'a row in use is not added');
    assert.equal(await page.isChecked(`${row(runner)} input[type=checkbox]`), false, 'a running row is not added');
    assert.equal(await page.locator('.sm-modal .sm-bar .link:visible >> text=Select all').count(), 0, 'nothing left to add');
    await page.click('.sm-modal .sm-bar .link >> text=Clear');
    await page.waitForSelector('.sm-modal .sm-bar >> text=Nothing selected');
    // a session running in SkiffCode can be picked by hand: it is stopped, then deleted
    const runCb = `${row(runner)} input[type=checkbox]`;
    assert.equal(await page.isDisabled(runCb), false);
    assert.equal(await page.getAttribute(runCb, 'title'), 'Running in SkiffCode: stopped first');
    await page.check(runCb);
    await page.waitForSelector('.sm-modal .sm-bar >> text=1 selected');
    await page.click('.sm-modal .sm-bar .btn.danger');
    await page.waitForSelector('.modal-detail >> text=1 running in SkiffCode will be stopped first.');
    await page.click('.modal:not(.sm-modal) .btn.danger >> text=Stop and delete');
    await page.waitForSelector(row(runner), { state: 'detached' });
    await page.waitForSelector('.session-row:has-text("smx runner")', { state: 'detached' });
    assert.ok(!fs.existsSync(file(runner)), 'its conversation deleted');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.sm-modal', { state: 'detached' });
  });

  await step('a plain folder: added from the browser, opens with files; Changes says it isn’t git', async () => {
    const notes = path.join(tmp, 'code', 'notes');
    fs.mkdirSync(notes, { recursive: true });
    fs.writeFileSync(path.join(notes, 'plan.md'), '# plan\n');
    await page.click('.sidebar-actions button[title="Add repository or folder"]');
    await page.waitForSelector('.browse-modal .browse-list > *');
    await page.fill('.browse-modal .input', notes);
    await page.keyboard.press('Enter');
    await page.waitForSelector('.browse-modal .btn.primary >> text=Add folder notes');
    await page.click('.browse-modal .btn.primary');
    await page.waitForSelector('.folder-row.active >> text=notes');
    await page.click('.workspace:not(.hidden) .right-tab >> text=Files');
    await page.waitForSelector('.workspace:not(.hidden) .file-row >> text=plan.md');
    await page.click('.workspace:not(.hidden) .right-tab >> text=Changes');
    await page.waitForSelector('.workspace:not(.hidden) .scm-notgit >> text=isn’t a git repository');
    await page.waitForSelector('.workspace:not(.hidden) .commit-box', { state: 'hidden' });
    await shot('11-folder');
    // `git init` in that folder (from any shell): it becomes a repo and git features appear
    sh('git init -q -b main', notes);
    await page.waitForSelector('.repo-row:not(.folder-row) >> text=notes', { timeout: 10000 });
    await page.waitForSelector('.wt-row >> text=main');
    await page.waitForSelector('.workspace:not(.hidden) .commit-box', { state: 'visible', timeout: 10000 });
    await page.waitForSelector('.workspace:not(.hidden) .scm-item >> text=plan.md');
  });

  await step('customize a repo: icon + color; dividers between entries', async () => {
    await page.click('.repo-row:has-text("myapp")', { button: 'right' });
    await page.click('.menu-item >> text=Customize…');
    await page.waitForSelector('.look-modal');
    await page.click('.look-modal .look-icon[title=rocket]');
    await page.click('.look-modal .look-color[title="#61afef"]');
    await page.waitForSelector('.look-modal .look-preview .icon-rocket');
    await page.click('.look-modal .btn >> text=Save');
    await page.waitForSelector('.repo-row:has-text("myapp") .icon-rocket');
    assert.equal(await page.evaluate(() => { const r = [...document.querySelectorAll('.repo-row')].find(x => x.textContent.includes('myapp')); return getComputedStyle(r.querySelector('.row-label')).color; }), 'rgb(97, 175, 239)');
    for (let i = 0; i < 40 && !JSON.parse(fs.readFileSync(path.join(HOME, 'state.json'), 'utf8')).repos.find(r => r.name === 'myapp').icon; i++) await sleep(50);
    const saved = JSON.parse(fs.readFileSync(path.join(HOME, 'state.json'), 'utf8')).repos.find(r => r.name === 'myapp');
    assert.deepEqual([saved.icon, saved.color], ['i:rocket', '#61afef']);
    // an emoji works too
    await page.click('.repo-row:has-text("myapp")', { button: 'right' });
    await page.click('.menu-item >> text=Customize…');
    await page.fill('.look-modal .look-emoji', '🚀');
    await page.click('.look-modal .btn >> text=Save');
    await page.waitForSelector('.repo-row:has-text("myapp") .row-emoji >> text=🚀');
    assert.ok(await page.locator('.tree > .tree-item').count() >= 2);
    assert.equal(await page.evaluate(() => getComputedStyle(document.querySelectorAll('.tree > .tree-item')[1]).borderTopStyle), 'solid', 'hairline between entries');
    await shot('12-customize');
  });

  await step('clicking a session low in a scrolled sidebar keeps the scroll position', async () => {
    await page.setViewportSize({ width: 1500, height: 360 });
    await sleep(300);
    const scrollable = await page.evaluate(() => { const t = document.querySelector('.tree'); return t.scrollHeight > t.clientHeight + 40; });
    assert.ok(scrollable, 'the sidebar scrolls at this height');
    await page.evaluate(() => { const t = document.querySelector('.tree'); t.scrollTop = t.scrollHeight; });
    const before = await page.evaluate(() => document.querySelector('.tree').scrollTop);
    assert.ok(before > 0);
    const rows = page.locator('.tree .session-row, .tree .wt-row');
    await page.evaluate(() => { document.querySelector('.tree').dataset.old = '1'; });
    await rows.nth((await rows.count()) - 1).click();
    await page.waitForFunction(() => !document.querySelector('.tree').dataset.old); // the sidebar was rebuilt
    const after = await page.evaluate(() => document.querySelector('.tree').scrollTop);
    assert.ok(Math.abs(after - before) < 30, `scroll kept (${before} → ${after})`);
    await page.setViewportSize({ width: 1500, height: 900 });
  });

  await step('sidebar: a click survives a rebuild between mouse down and up', async () => {
    await quiet();
    const row = page.locator('.tree .session-row:not(.focused)').first();
    const label = await row.locator('.row-label').textContent();
    const b = await row.boundingBox();
    await page.mouse.move(b.x + 40, b.y + b.height / 2);
    await page.mouse.down();
    // a store change while the button is down, e.g. a status push from a working session
    await page.evaluate(() => import('/js/store.js').then(m => new Promise(r => { m.notify(); requestAnimationFrame(() => requestAnimationFrame(r)); })));
    await page.mouse.up();
    await page.waitForFunction(l => { const s = window.skiffcode.active?.activeTab?.session; return s && s.name === l; }, label, { timeout: 3000 });
    await page.waitForSelector(`.tree .session-row.focused:has-text("${label}")`);
  });

  await step('sounds: a sound per alert, your own file, volume; alerts play your choice', async () => {
    await page.evaluate(() => {
      window.__played = [];
      HTMLMediaElement.prototype.play = function () { window.__played.push({ src: this.src, volume: this.volume }); return Promise.resolve(); };
    });
    await page.click('.sb-item:has(.icon-unmute), .sb-item:has(.icon-mute)', { button: 'right' });
    await page.waitForSelector('.sounds-modal');
    assert.equal(await page.inputValue('.sounds-modal select[data-kind=question]'), 'ding');
    await page.selectOption('.sounds-modal select[data-kind=done]', 'marimba');
    await page.selectOption('.sounds-modal select[data-kind=permission]', 'none');
    await page.evaluate(() => { const v = document.querySelector('.sounds-modal .sound-volume'); v.value = '40'; v.dispatchEvent(new Event('input')); });
    await page.waitForSelector('.sounds-modal .sound-volume-text >> text=40%');
    await page.setInputFiles('.sounds-modal input[type=file]', { name: 'bloop.wav', mimeType: 'audio/wav', buffer: fs.readFileSync(path.join(APP, 'web', 'sounds', 'pop.wav')) });
    await page.waitForSelector('.sounds-modal .sound-file-name >> text=bloop.wav');
    const custom = await page.evaluate(() => [...document.querySelector('.sounds-modal select[data-kind=question]').options].find(o => o.textContent === 'bloop.wav').value);
    await page.selectOption('.sounds-modal select[data-kind=question]', custom);
    await shot('13-sounds');
    await page.click('.sounds-modal .btn >> text=Save');
    await page.waitForSelector('.sounds-modal', { state: 'detached' });
    for (let i = 0; i < 40 && (JSON.parse(fs.readFileSync(path.join(HOME, 'state.json'), 'utf8')).prefs.settings || {}).volume !== 40; i++) await sleep(50);
    const st = JSON.parse(fs.readFileSync(path.join(HOME, 'state.json'), 'utf8')).prefs.settings;
    assert.deepEqual([st.sounds.question, st.sounds.permission, st.sounds.done, st.volume], [custom, 'none', 'marimba', 40]);
    const played = await page.evaluate(async () => {
      const { playSound } = await import('/js/alerts.js');
      window.__played = [];
      playSound('done');
      await new Promise(r => setTimeout(r, 800));
      playSound('permission');
      await new Promise(r => setTimeout(r, 800));
      playSound('question');
      return window.__played;
    });
    assert.equal(played.length, 2, 'permission is set to no sound');
    assert.match(played[0].src, /\/sounds\/marimba\.wav$/);
    assert.ok(Math.abs(played[0].volume - 0.4) < 0.01);
    assert.match(played[1].src, /\/custom-sounds\/bloop-[0-9a-f]{6}\.wav$/);
  });

  // ---- UI behaviour fixes (review pass): each step sets up what it needs and does not depend on the one before
  const resetUi = () => page.evaluate(() => { document.getElementById('overlay').replaceChildren(); document.getElementById('toasts').replaceChildren(); });
  /** The main worktree, with no tabs open. */
  const freshMain = async () => {
    await resetUi();
    await page.evaluate(async p => {
      await window.skiffcode.openWorktree(p);
      const ws = window.skiffcode.active;
      for (const t of [...ws.allTabs()]) ws.hideTab(t);
      ws.panelHidden = false;
    }, repo);
    await page.waitForFunction(p => { const ws = window.skiffcode.active; return ws && ws.root === p && !ws.allTabs().length; }, repo);
  };
  /** Dispatches drag events on the first element matching sel. Resolves to whether the last one was default-prevented. */
  const dnd = (sel, types, { data = {}, at = [0.5, 0.5] } = {}) => page.evaluate(({ sel, types, data, at }) => {
    const el = document.querySelector(sel);
    const dt = new DataTransfer();
    for (const [k, v] of Object.entries(data)) dt.setData(k, v);
    const r = el.getBoundingClientRect();
    const p = { clientX: r.left + r.width * at[0], clientY: r.top + r.height * at[1] };
    let prevented = false;
    for (const type of types) {
      const ev = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt, ...p });
      el.dispatchEvent(ev);
      prevented = ev.defaultPrevented;
    }
    return prevented;
  }, { sel, types, data, at });
  const INTERNAL = 'application/x-skiffcode-path';

  await step('tabs: a tab dropped on the empty end of its own tab bar moves last', async () => {
    await freshMain();
    await page.evaluate(async () => { const ws = window.skiffcode.active; for (const f of ['README.md', 'src/app.py', 'src/site.css']) await ws.openFile(f, { preview: false }); });
    const titles = () => page.evaluate(() => window.skiffcode.active.top.panes[0].tabs.map(t => t.title()));
    const [first, ...rest] = await titles();
    await page.evaluate(() => {
      const el = window.skiffcode.active.top.panes[0].tabs[0].tabEl;
      el.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: new DataTransfer() }));
    });
    await dnd('.workspace:not(.hidden) .row-top .tabbar-fill', ['dragover', 'drop']);
    assert.deepEqual(await titles(), [...rest, first]);
  });

  await step('tabs: a drag that ends without a drop is forgotten, so a later file drop opens the file', async () => {
    const W = '.workspace:not(.hidden)';
    await freshMain();
    await page.evaluate(async () => { const ws = window.skiffcode.active; await ws.openFile('README.md'); await ws.openFile('src/app.py'); });
    await page.evaluate(() => {
      const el = window.skiffcode.active.top.panes[0].tabs[0].tabEl;
      const dt = new DataTransfer();
      el.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
      el.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    });
    assert.equal(await page.evaluate(() => window.skiffcode.active.dragTab || null), null);
    const root = await page.evaluate(() => window.skiffcode.active.root);
    const entry = { path: 'src/site.css', type: 'file' };
    await page.evaluate(([r, e]) => import('/js/dnd.js').then(m => m.startInternal({ dataTransfer: new DataTransfer() }, r, e)), [root, entry]);
    await dnd(`${W} .row-top .pane-body`, ['dragenter', 'dragover', 'drop'], { data: { [INTERNAL]: JSON.stringify({ root, ...entry }) }, at: [0.4, 0.4] });
    await page.waitForSelector(`${W} .row-top .tab.active >> text=site.css`);
  });

  await step('files: a file moved by dragging keeps its open tab and unsaved edits', async () => {
    const W = '.workspace:not(.hidden)';
    await freshMain();
    fs.writeFileSync(path.join(repo, 'moved.txt'), 'one\n');
    const r = await page.evaluate(async () => {
      const ws = window.skiffcode.active;
      const t = await ws.openFile('moved.txt');
      t.entry.model.setValue('two\n');
      await (await import('/js/dnd.js')).moveInto(ws, 'moved.txt', 'src');
      return { path: t.path, text: t.entry.model.getValue(), dirty: t.dirty() };
    });
    assert.deepEqual(r, { path: 'src/moved.txt', text: 'two\n', dirty: true });
    await sleep(300);
    assert.equal(await page.locator(`${W} .editor-banner:not(.hidden)`).count(), 0, 'not "deleted on disk"');
    await page.evaluate(() => window.skiffcode.active.activeTab.save());
    assert.equal(fs.readFileSync(path.join(repo, 'src', 'moved.txt'), 'utf8'), 'two\n');
    assert.ok(!fs.existsSync(path.join(repo, 'moved.txt')));
    fs.rmSync(path.join(repo, 'src', 'moved.txt'));
  });

  await step('editor: typing while a reload reads the file keeps what you typed', async () => {
    await freshMain();
    await spySend();
    const r = await page.evaluate(async () => {
      const models = await import('/js/models.js');
      const t = await window.skiffcode.active.openFile('src/app.py');
      const e = t.entry;
      window.__held = [];
      window.__drop = m => m.method === 'fs.read' && !!window.__held.push(m);
      const done = models.reload(e);
      while (!window.__held.length) await new Promise(res => setTimeout(res, 10));
      window.__drop = null;
      e.model.setValue('typed during the read\n');
      window.__ws.send(JSON.stringify(window.__held[0]));
      await done;
      const out = { text: e.model.getValue(), dirty: models.isDirty(e), conflict: e.conflict };
      await models.reload(e, true);
      return out;
    });
    assert.deepEqual(r, { text: 'typed during the read\n', dirty: true, conflict: false });
  });

  await step('editor: a file that is not UTF-8 opens read-only; a UTF-8 BOM is kept on save', async () => {
    const W = '.workspace:not(.hidden)';
    await freshMain();
    fs.writeFileSync(path.join(repo, 'latin1.txt'), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
    fs.writeFileSync(path.join(repo, 'bom.txt'), Buffer.from('\ufeffhi\n'));
    await page.evaluate(() => window.skiffcode.active.openFile('latin1.txt'));
    await page.waitForSelector(`${W} .editor-banner:not(.hidden) >> text=isn’t UTF-8`);
    assert.equal(await page.evaluate(() => !!window.skiffcode.active.activeTab.editor._opts.readOnly), true);
    await page.evaluate(() => window.skiffcode.active.activeTab.save());
    assert.deepEqual([...fs.readFileSync(path.join(repo, 'latin1.txt'))], [0x63, 0x61, 0x66, 0xe9, 0x0a], 'not overwritten');
    const text = await page.evaluate(async () => {
      const t = await window.skiffcode.active.openFile('bom.txt');
      const before = t.entry.model.getValue();
      t.entry.model.setValue('hi there\n');
      await t.save();
      return before;
    });
    assert.equal(text, 'hi\n');
    assert.equal(fs.readFileSync(path.join(repo, 'bom.txt'), 'utf8'), '\ufeffhi there\n');
    for (const f of ['latin1.txt', 'bom.txt']) fs.rmSync(path.join(repo, f));
  });

  await step('tabs: dropping a tab before a later one in the same pane puts it right before that tab', async () => {
    await freshMain();
    await page.evaluate(async () => { const ws = window.skiffcode.active; for (const p of ['README.md', 'src/app.py', 'src/site.css']) await ws.openFile(p); });
    const order = () => page.evaluate(() => window.skiffcode.active.top.panes[0].tabs.map(t => t.path));
    assert.deepEqual(await order(), ['README.md', 'src/app.py', 'src/site.css']);
    await page.evaluate(() => {
      const [a, , c] = window.skiffcode.active.top.panes[0].tabs;
      const dt = new DataTransfer();
      a.tabEl.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
      c.tabEl.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
      c.tabEl.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    });
    assert.deepEqual(await order(), ['src/app.py', 'README.md', 'src/site.css']);
  });

  // ---- split tree in the main area
  const W = '.workspace:not(.hidden)';
  /** The main area as nested data: a split is { row | column: [...] }, a pane is its file and web tabs ('*' marks the active one). */
  const shape = () => page.evaluate(() => {
    const ws = window.skiffcode.active;
    const name = el => {
      const t = ws.allTabs().find(x => x.uid === el.dataset.uid);
      return t && (t.path || t.url) ? (t.path || t.url) + (el.classList.contains('active') ? '*' : '') : null;
    };
    const walk = el => el.classList.contains('pane')
      ? [...el.querySelectorAll(':scope > .tabbar > .tab')].map(name).filter(Boolean)
      : { [el.classList.contains('split-column') ? 'column' : 'row']: [...el.children].filter(c => !c.classList.contains('sash')).map(walk) };
    return walk(document.querySelector('.workspace:not(.hidden) .row-top').firstElementChild);
  });
  const openAll = (...paths) => page.evaluate(async ps => { const ws = window.skiffcode.active; for (const p of ps) await ws.openFile(p); }, paths);
  const splitTab = (path, side) => page.evaluate(([p, s]) => { const ws = window.skiffcode.active; ws.split(ws.find(t => t.path === p), s); }, [path, side]);

  await step('a text file in a web tab stays readable when the system is in dark mode', async () => {
    await freshMain();
    const file = path.join(tmp, 'notes.txt');
    fs.writeFileSync(file, 'hello\n');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.evaluate(f => window.skiffcode.active.openWeb(f), file);
    const el = page.locator(`${W} iframe.viewer-frame.page`).last();
    const frame = await (await el.elementHandle()).contentFrame();
    await frame.waitForSelector('pre');
    const text = await frame.evaluate(() => getComputedStyle(document.querySelector('pre')).color);
    assert.notEqual(text, await el.evaluate(x => getComputedStyle(x).backgroundColor));
    await page.emulateMedia({ colorScheme: null });
  });

  await step('split tree: Split right, then Split down on the right pane nests the panes', async () => {
    await freshMain();
    await openAll('README.md', 'src/app.py', 'src/site.css');
    await page.evaluate(u => window.skiffcode.active.openWeb(u), `${web}/ok`);
    await page.click(`${W} .row-top .tab:has-text("site.css")`, { button: 'right' });
    await page.click('.menu-item >> text=Split right');
    await page.evaluate(() => { const ws = window.skiffcode.active; ws.moveTab(ws.find(t => t.path === 'src/app.py'), ws.top.panes[1]); });
    await page.click(`${W} .row-top .split-row > .pane:last-child .tabbar-actions button[title="Split down"]`);
    assert.deepEqual(await shape(), { row: [['README.md', `${web}/ok*`], { column: [['src/site.css*'], ['src/app.py*']] }] });
    await shot('15-split-tree');
  });

  await step('split tree: a sash resizes nested panes; a reload restores the tree, active tabs, sizes and the focused pane', async () => {
    const sash = await page.locator(`${W} .row-top .split-column > .sash`).boundingBox();
    const ratio = () => page.evaluate(() => { const [b, c] = document.querySelectorAll('.workspace:not(.hidden) .row-top .split-column > .pane'); return b.offsetHeight / (b.offsetHeight + c.offsetHeight); });
    const before = await ratio();
    await page.mouse.move(sash.x + sash.width / 2, sash.y + sash.height / 2);
    await page.mouse.down();
    await page.mouse.move(sash.x + sash.width / 2, sash.y + sash.height / 2 + 120, { steps: 4 });
    await page.mouse.up();
    const after = await ratio();
    assert.ok(after > before + 0.1, `the upper pane grew (${before} → ${after})`);
    await page.click(`${W} .row-top .split-column > .pane:last-child .pane-body`); // focus the lower pane
    const tree = await shape();
    await sleep(700); // layout is saved shortly after changes
    const saved = await page.evaluate(() => import('/js/store.js').then(m => m.store.layouts[window.skiffcode.active.root]));
    assert.equal(saved.v, 2);
    assert.deepEqual(saved.top.map(p => p.tabs.length), [2, 1, 1], 'top stays the flat list of panes older builds read');
    assert.deepEqual(saved.main.children[1].children, [1, 2]);
    await page.reload();
    await page.waitForSelector('.wt-row.active >> text=main', { timeout: 15000 });
    await page.waitForSelector(`${W} .row-top .split-column`);
    assert.deepEqual(await shape(), tree);
    assert.ok(Math.abs(await ratio() - after) < 0.02, 'sizes restored');
    assert.equal(await page.evaluate(() => window.skiffcode.active.focused.active.path), 'src/app.py', 'focused pane restored');
  });

  await step('split tree: dropping a tab on an edge of a pane splits that way; on the middle it moves there', async () => {
    const drag = p => page.evaluate(path => {
      const dt = new DataTransfer();
      window.skiffcode.active.find(t => t.path === path).tabEl.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
    }, p);
    const zone = () => page.evaluate(() => document.querySelector('.workspace:not(.hidden) .row-top .drop-zone').className);
    for (const [side, at, want] of [
      ['right', [0.9, 0.5], { row: [['README.md*'], ['src/app.py*']] }],
      ['left', [0.1, 0.5], { row: [['src/app.py*'], ['README.md*']] }],
      ['down', [0.5, 0.9], { column: [['README.md*'], ['src/app.py*']] }],
      ['up', [0.5, 0.1], { column: [['src/app.py*'], ['README.md*']] }],
    ]) {
      await freshMain();
      await openAll('README.md', 'src/app.py');
      await drag('src/app.py');
      await dnd(`${W} .row-top .pane-body`, ['dragenter', 'dragover'], { at });
      assert.match(await zone(), new RegExp(`zone-${side}\\b`), side);
      await dnd(`${W} .row-top .pane-body`, ['drop'], { at });
      assert.deepEqual(await shape(), want, side);
      assert.equal(await page.evaluate(() => window.skiffcode.active.dragTab || null), null, 'the drag is over');
    }
    await freshMain();
    await openAll('README.md', 'src/app.py', 'src/site.css');
    await splitTab('src/app.py', 'right');
    await drag('src/site.css');
    await dnd(`${W} .row-top .split-row > .pane:last-child .pane-body`, ['dragenter', 'dragover', 'drop'], { at: [0.5, 0.5] });
    assert.deepEqual(await shape(), { row: [['README.md*'], ['src/app.py', 'src/site.css*']] });
  });

  await step('split tree: closing the last tab of a nested pane collapses its split; unsaved text survives split, move and collapse', async () => {
    await freshMain();
    await openAll('README.md', 'src/app.py', 'src/site.css');
    const edited = () => page.evaluate(() => { const t = window.skiffcode.active.find(x => x.path === 'src/app.py'); return [t.entry.model.getValue(), t.dirty()]; });
    await page.evaluate(() => window.skiffcode.active.find(t => t.path === 'src/app.py').entry.model.setValue('unsaved\n'));
    await splitTab('src/app.py', 'right');
    await splitTab('src/site.css', 'down');
    assert.deepEqual(await shape(), { row: [{ column: [['README.md*'], ['src/site.css*']] }, ['src/app.py*']] });
    assert.deepEqual(await edited(), ['unsaved\n', true]);
    await page.hover(`${W} .row-top .tab:has-text("README.md")`);
    await page.click(`${W} .row-top .tab:has-text("README.md") .tab-close`);
    assert.deepEqual(await shape(), { row: [['src/site.css*'], ['src/app.py*']] });
    await page.evaluate(() => { const ws = window.skiffcode.active; ws.moveTab(ws.find(t => t.path === 'src/app.py'), ws.top.panes[0]); });
    assert.deepEqual(await shape(), ['src/site.css', 'src/app.py*']);
    assert.deepEqual(await edited(), ['unsaved\n', true]);
    await page.evaluate(() => window.skiffcode.active.find(t => t.path === 'src/app.py').entry.model.setValue('def greet(name):\n    return name\n'));
  });

  await step('split tree: the New shell and New Claude session buttons of a nested pane open the tab in that pane', async () => {
    await freshMain();
    await openAll('README.md', 'src/app.py', 'src/site.css');
    await splitTab('src/site.css', 'right');
    await splitTab('src/app.py', 'down');
    const nested = `${W} .row-top .split-column > .pane:last-child`;
    const has = kind => page.waitForFunction(k => window.skiffcode.active.find(t => t.path === 'src/app.py').pane.tabs.some(t => t.session && t.session.kind === k), kind, { timeout: 10000 });
    await page.click(`${nested} .tabbar-actions button[title^="New shell"]`);
    await has('shell');
    plan('SessionStart,hang');
    await page.click(`${nested} .tabbar-actions button[title^="New Claude session"]`);
    await page.waitForSelector('.modal-title >> text=New Claude session');
    await page.evaluate(() => { const ws = window.skiffcode.active; ws.focusPane(ws.top.panes[0]); }); // focus moves on while the name is asked
    await page.click('.modal .btn.primary >> text=Start');
    await has('claude');
    await page.evaluate(async () => {
      const { call } = await import('/js/rpc.js');
      for (const t of window.skiffcode.active.allTabs().filter(x => x.kind === 'session')) await call('sessions.forget', { id: t.sessionId });
    });
  });

  await step('split tree: the main area takes 8 panes, the bottom panel 5', async () => {
    await freshMain();
    assert.equal(await page.evaluate(() => {
      const ws = window.skiffcode.active;
      for (let i = 0; i < 9; i++) ws.openWeb('');
      for (let i = 0; i < 7; i++) ws.split(ws.top.panes[0].tabs[0], i % 2 ? 'down' : 'right');
      return ws.top.panes.length;
    }), 8);
    await page.click(`${W} .row-top .pane .tabbar-actions button[title="Split right"]`);
    await page.waitForSelector('#toasts >> text=Up to 8 panes');
    assert.equal(await page.evaluate(() => window.skiffcode.active.top.panes.length), 8);
    assert.equal(await page.evaluate(() => {
      const ws = window.skiffcode.active;
      const p = ws.bottom.addPane();
      for (let i = 0; i < 6; i++) ws.openWeb('', { pane: p });
      for (let i = 0; i < 5; i++) ws.split(p.tabs[0], 'right');
      return ws.bottom.panes.length;
    }), 5);
    await resetUi();
    await page.click(`${W} .row-bottom .pane .tabbar-actions button[title="Split right"]`);
    await page.waitForSelector('#toasts >> text=Up to 5 panes');
    assert.equal(await page.evaluate(() => window.skiffcode.active.bottom.panes.length), 5);
  });

  await step('layout: a v2 layout without a tree, a damaged tree and a tree over 8 panes load with every tab', async () => {
    await freshMain();
    const r = await page.evaluate(async web => {
      const app = window.skiffcode;
      const ws = app.active;
      const { Workspace } = await import('/js/workspace.js');
      const { store } = await import('/js/store.js');
      const saved = store.layouts[ws.root];
      const pane = (...names) => ({ tabs: names.map(n => ({ kind: 'web', url: `${web}/${n}` })), active: names.length - 1 });
      const read = p => p.tabs.filter(t => t.kind === 'web').map(t => t.url.slice(web.length + 1) + (t === p.active ? '*' : ''));
      const out = [];
      for (const layout of [
        { v: 2, top: [{ ...pane('a', 'b'), active: 0, flex: '0.3000 1 0' }, { ...pane('c'), flex: '0.7000 1 0' }], bottom: [pane('d')], focused: [0, 1] },
        { v: 2, top: [pane('a'), pane('b', 'c'), pane('d')], main: { split: 'row', sizes: [1, 'x'], children: [0, { split: 'diagonal' }, { split: 'column', children: [] }, 'x', 1, 7] }, bottom: [] },
        { v: 2, top: 'abcdefghij'.split('').map(n => pane(n)), main: { split: 'row', sizes: [], children: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] }, bottom: [] },
      ]) {
        store.layouts[ws.root] = layout;
        const w = new Workspace(app, { path: ws.root, repo: { path: ws.repoPath } });
        w.saveSoon = () => {};
        w.restore();
        out.push({ top: w.top.panes.map(read), bottom: w.bottom.panes.map(read), flex: w.top.panes.map(p => parseFloat(p.el.style.flex)), focused: w.top.panes.indexOf(w.focused) });
        w.dispose();
      }
      store.layouts[ws.root] = saved;
      return out;
    }, web);
    assert.deepEqual(r[0], { top: [['a*', 'b'], ['c*']], bottom: [['d*']], flex: [0.3, 0.7], focused: 1 });
    assert.deepEqual(r[1].top, [['a*'], ['b', 'c*', 'd']], 'a damaged tree skips bad nodes; an unplaced pane joins the last one');
    assert.deepEqual(r[2].top, [['a*'], ['b*'], ['c*'], ['d*'], ['e*'], ['f*'], ['g*'], ['h*', 'i', 'j']], 'over 8 panes: the rest join the last pane');
  });

  await step('the first Ctrl+Shift+` with no bottom panel opens a shell', async () => {
    await freshMain();
    assert.equal(await page.evaluate(() => window.skiffcode.active.bottom.panes.length), 0);
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    await page.keyboard.press('Control+Shift+Backquote');
    await page.waitForFunction(() => { const ws = window.skiffcode.active; return ws.bottom.panes.length === 1 && ws.bottom.panes[0].tabs.some(t => t.session && t.session.kind === 'shell'); });
    assert.equal(await page.evaluate(() => window.skiffcode.active.panelHidden), false);
  });

  await step('layout: the active tab is saved and restored by what it is, even when a tab is not saved or a session is gone', async () => {
    await freshMain();
    const r = await page.evaluate(async () => {
      const app = window.skiffcode;
      const ws = app.active;
      const { Workspace } = await import('/js/workspace.js');
      const { store } = await import('/js/store.js');
      const temp = () => { const w = new Workspace(app, { path: ws.root, repo: { path: ws.repoPath } }); w.saveSoon = () => {}; return w; };
      const a = temp();
      a.openWeb(''); // a blank web tab is not saved
      await a.openFile('README.md');
      await a.openFile('src/app.py');
      a.saveLayout();
      const saved = store.layouts[ws.root].top[0];
      a.dispose();
      store.layouts[ws.root] = { v: 2, top: [{ tabs: [{ kind: 'session', id: 'gone' }, { kind: 'file', path: 'README.md' }, { kind: 'file', path: 'src/app.py' }], active: 2 }], bottom: [], expanded: [] };
      const b = temp();
      b.restore();
      const active = b.activeTab && b.activeTab.path;
      b.dispose();
      ws.saveLayout();
      return { saved: saved.tabs[saved.active], active };
    });
    assert.deepEqual(r.saved, { kind: 'file', path: 'src/app.py' });
    assert.equal(r.active, 'src/app.py');
  });

  await step('tabs: Close others asks about unsaved files one at a time', async () => {
    const W = '.workspace:not(.hidden)';
    await freshMain();
    await page.evaluate(async () => {
      const ws = window.skiffcode.active;
      for (const p of ['README.md', 'src/app.py', 'src/site.css']) await ws.openFile(p);
      for (const t of ws.allTabs().slice(0, 2)) t.entry.model.setValue('changed\n');
    });
    await page.waitForFunction(() => document.querySelectorAll('.workspace:not(.hidden) .tab.dirty').length === 2);
    await page.click(`${W} .tab:has-text("site.css")`, { button: 'right' });
    await page.click('.menu-item >> text=Close others');
    await page.waitForSelector('.modal-title');
    await sleep(300);
    assert.equal(await page.locator('.modal-back').count(), 1, 'one question at a time');
    await page.click('.modal .btn >> text=Don’t save');
    await page.waitForFunction(() => document.querySelectorAll('.workspace:not(.hidden) .tab').length === 2);
    await page.waitForSelector('.modal-title');
    assert.equal(await page.locator('.modal-back').count(), 1);
    await page.click('.modal .btn >> text=Don’t save');
    await page.waitForFunction(() => document.querySelectorAll('.workspace:not(.hidden) .tab').length === 1);
    assert.equal(await page.locator(`${W} .tab-title`).first().textContent(), 'site.css');
  });

  await step('tabs: Close to the right keeps the tab and the ones before it', async () => {
    const W = '.workspace:not(.hidden)';
    await freshMain();
    await page.evaluate(async () => {
      const ws = window.skiffcode.active;
      for (const p of ['README.md', 'src/app.py', 'src/site.css']) await ws.openFile(p);
    });
    await page.waitForFunction(() => document.querySelectorAll('.workspace:not(.hidden) .tab').length === 3);
    await page.click(`${W} .tab:has-text("site.css")`, { button: 'right' });
    assert.equal(await page.locator('.menu-item >> text=Close to the right').count(), 0, 'not offered on the last tab');
    await page.keyboard.press('Escape');
    await page.click(`${W} .tab:has-text("README.md")`, { button: 'right' });
    await page.click('.menu-item >> text=Close to the right');
    await page.waitForFunction(() => document.querySelectorAll('.workspace:not(.hidden) .tab').length === 1);
    assert.equal(await page.locator(`${W} .tab-title`).first().textContent(), 'README.md');
  });

  await step('tabs: Pin moves a tab first, Close others keeps it, a reload keeps it pinned, Unpin brings back the close button', async () => {
    const W = '.workspace:not(.hidden)';
    const titles = () => page.$$eval(`${W} .tab-title`, els => els.map(e => e.textContent));
    await freshMain();
    await page.evaluate(async () => {
      const ws = window.skiffcode.active;
      for (const p of ['README.md', 'src/app.py', 'src/site.css']) await ws.openFile(p);
    });
    await page.waitForFunction(() => document.querySelectorAll('.workspace:not(.hidden) .tab').length === 3);
    await page.click(`${W} .tab:has-text("site.css")`, { button: 'right' });
    await page.click('.menu-item >> text=Pin');
    assert.deepEqual(await titles(), ['site.css', 'README.md', 'app.py'], 'the pinned tab goes first');
    assert.equal(await page.locator(`${W} .tab.sticky`).count(), 1);
    assert.equal(await page.locator(`${W} .tab.sticky .tab-close .icon-pin`).count(), 1, 'the pin shows in place of the close button');
    assert.equal(await page.locator(`${W} .tab.sticky .tab-close`).evaluate(el => getComputedStyle(el).opacity), '1', 'visible without hover');
    await page.click(`${W} .tab:has-text("README.md")`, { button: 'right' });
    await page.click('.menu-item >> text=Close others');
    await page.waitForFunction(() => document.querySelectorAll('.workspace:not(.hidden) .tab').length === 2);
    assert.deepEqual(await titles(), ['site.css', 'README.md'], 'Close others keeps the pinned tab');
    const r = await page.evaluate(async () => {
      const app = window.skiffcode;
      const ws = app.active;
      const { Workspace } = await import('/js/workspace.js');
      const { store } = await import('/js/store.js');
      ws.saveLayout();
      const w = new Workspace(app, { path: ws.root, repo: { path: ws.repoPath } });
      w.saveSoon = () => {};
      w.restore();
      const out = { saved: store.layouts[ws.root].top[0].tabs.map(t => !!t.sticky), restored: w.top.panes[0].tabs.map(t => !!t.sticky) };
      w.dispose();
      return out;
    });
    assert.deepEqual(r.saved, [true, false]);
    assert.deepEqual(r.restored, [true, false], 'pinned state survives a restore');
    await page.click(`${W} .tab.sticky .tab-close`);
    assert.equal(await page.locator(`${W} .tab.sticky`).count(), 0);
    assert.equal(await page.locator(`${W} .tab .tab-close .icon-close`).count(), 2, 'Unpin brings back the close button');
  });

  await step('dialogs: focus goes back to where it was when a dialog closes', async () => {
    await freshMain();
    await page.evaluate(async () => { await window.skiffcode.active.openFile('README.md'); });
    await page.evaluate(() => document.querySelector('.workspace:not(.hidden) .stub-editor').focus());
    await page.keyboard.press('Control+p');
    await page.waitForSelector('.qp-input');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.qp-input', { state: 'detached' });
    await page.waitForFunction(() => document.activeElement.className === 'stub-editor');
  });

  await step('dialogs: Cancel is focused when the default button is destructive, Save stays the default', async () => {
    await resetUi();
    const focused = await page.evaluate(async () => {
      const { confirmDialog } = await import('/js/dialogs.js');
      const out = {};
      const cases = {
        danger: [{ label: 'Delete', value: 'y', danger: true }],
        save: [{ label: 'Don’t save', value: 'd', danger: true }, { label: 'Save', value: 's', primary: true }],
      };
      for (const [k, buttons] of Object.entries(cases)) {
        const p = confirmDialog({ title: k, buttons });
        await new Promise(r => setTimeout(r, 50));
        out[k] = document.activeElement.textContent;
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await p;
      }
      return out;
    });
    assert.deepEqual(focused, { danger: 'Cancel', save: 'Save' });
  });

  await step('dialogs: a full toast stack drops the oldest toast that goes away by itself, not a sticky one', async () => {
    await resetUi();
    const texts = await page.evaluate(async () => {
      const { toast } = await import('/js/dialogs.js');
      toast('sticky A', { timeout: 0 });
      toast('sticky B', { timeout: 0 });
      for (let i = 0; i < 5; i++) toast(`plain ${i}`, { timeout: 60000 });
      return [...document.querySelectorAll('#toasts .toast-text')].map(e => e.textContent);
    });
    assert.deepEqual(texts, ['sticky A', 'sticky B', 'plain 3', 'plain 4']);
    await resetUi();
  });

  await step('dialogs: a context menu closes on Escape, on scroll and when the window loses focus', async () => {
    await resetUi();
    const open = () => page.evaluate(async () => {
      const { contextMenu } = await import('/js/dialogs.js');
      contextMenu(new MouseEvent('contextmenu', { clientX: 200, clientY: 200 }), [{ label: 'One', action() {} }]);
    });
    await open();
    await page.waitForSelector('.menu');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.menu', { state: 'detached' });
    await open();
    await page.evaluate(() => document.querySelector('.file-tree').dispatchEvent(new Event('scroll')));
    await page.waitForSelector('.menu', { state: 'detached' });
    await open();
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await page.waitForSelector('.menu', { state: 'detached' });
    await open();
    await page.waitForSelector('.menu');
    await sleep(100);
    assert.equal(await page.locator('.menu').count(), 1, 'it stays open otherwise');
    await page.evaluate(() => import('/js/dialogs.js').then(m => m.closeMenu()));
  });

  await step('settings: the font applies to an open terminal and to a new one', async () => {
    let shells = 0;
    const newShell = async () => {
      await page.evaluate(() => window.skiffcode.actions.newSession(null, 'shell'));
      await page.waitForFunction(n => window.skiffcode.active.allTabs().filter(t => t.term && t.attached).length === n, ++shells);
    };
    await freshMain();
    shells = await page.evaluate(() => window.skiffcode.active.allTabs().filter(t => t.term).length);
    await newShell();
    await page.click('.sb-item[title="Settings"]');
    await page.fill('[data-key="fontFamily"]', 'No Such Font');
    await page.click('.modal-buttons .btn.primary');
    await page.waitForSelector('.toast.warn >> text=isn’t installed');
    await newShell();
    const fonts = await page.evaluate(() => window.skiffcode.active.allTabs().filter(t => t.term).map(t => t.term.options.fontFamily));
    assert.ok(fonts.length >= 2 && fonts.every(f => /^'No Such Font', 'Cascadia Mono', .*monospace$/.test(f)), fonts.join('\n'));
    await page.evaluate(() => import('/js/rpc.js').then(r => r.call('settings.set', { values: { fontFamily: '' } })).then(v => import('/js/store.js').then(m => { m.store.settings = v; })));
  });

  await step('settings: Choose lists the installed fixed-width fonts, or the common ones when the browser refuses', async () => {
    const labels = () => page.locator('.qp .qp-label').allTextContents();
    const fontsAre = answer => page.evaluate(a => {
      window.queryLocalFonts = async () => {
        if (!a) throw new DOMException('refused', 'NotAllowedError');
        return a.map(family => ({ family }));
      };
    }, answer);
    await page.click('.sb-item[title="Settings"]');
    await fontsAre(['Courier New', 'Arial', 'Courier New']);
    await page.click('.setting-pick .btn');
    await page.waitForSelector('.qp-title:text-is("Fixed-width fonts on this computer")');
    const listed = await labels();
    assert.match(listed[0], /^Automatic \(/);
    assert.deepEqual(listed.slice(1), ['Courier New'], 'each family once, without proportional fonts');
    await page.click('.qp-item >> text=Courier New');
    assert.equal(await page.inputValue('[data-key="fontFamily"]'), 'Courier New');
    await fontsAre(null);
    await page.click('.setting-pick .btn');
    await page.waitForSelector('.qp-title >> text=didn’t share the full list');
    assert.ok((await labels()).includes('Courier New'), 'the common fonts that are installed');
    await page.click('.qp-item >> text=Automatic');
    assert.equal(await page.inputValue('[data-key="fontFamily"]'), '');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.modal-back', { state: 'detached' });
    await page.evaluate(() => { delete window.queryLocalFonts; });
  });

  await step('terminal paths: an emoji before a path does not shift the link', async () => {
    const W = '.workspace:not(.hidden)';
    await freshMain();
    await page.click(`${W} .empty-actions .btn >> text=New shell`);
    await page.waitForFunction(() => { const t = window.skiffcode.active.activeTab; return t && t.session && t.session.kind === 'shell' && t.attached; });
    const file = path.join(repo, 'README.md');
    const link = await page.evaluate(async f => {
      const t = window.skiffcode.active.activeTab;
      t.term.reset();
      t.term.write(`😀 ${f}\r\n`);
      const b = t.term.buffer.active;
      for (let y = 1; y <= b.length; y++) {
        if (!b.getLine(y - 1).translateToString().startsWith('😀')) continue;
        const l = (await t.term.links(y))[0];
        return l && { text: l.text, sx: l.range.start.x, ex: l.range.end.x };
      }
      return null;
    }, file);
    assert.deepEqual(link, { text: file, sx: 4, ex: 3 + file.length });
  });

  await step('terminals: pasting, dropping or right-click pasting several lines asks first, unless bracketed paste is on', async () => {
    const W = '.workspace:not(.hidden)';
    await freshMain();
    await page.click(`${W} .empty-actions .btn >> text=New shell`);
    await page.waitForFunction(() => { const t = window.skiffcode.active.activeTab; return t && t.session && t.session.kind === 'shell' && t.attached; });
    await page.evaluate(() => {
      const t = window.skiffcode.active.activeTab;
      window.__pasted = [];
      const orig = t.term.paste.bind(t.term);
      t.term.paste = s => { window.__pasted.push(s); orig(s); };
      t.term.focus();
    });
    const pasted = () => page.evaluate(() => window.__pasted.length);
    const paste = text => page.evaluate(text => {
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      window.skiffcode.active.activeTab.term.pre.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }, text);
    await paste('echo one');
    await page.waitForFunction(() => window.__pasted.length === 1);
    assert.equal(await page.locator('.modal-back').count(), 0, 'one line: no question');
    await paste('echo a\necho b');
    await page.waitForSelector('.modal-title >> text=Paste 2 lines?');
    assert.equal(await pasted(), 1, 'nothing is pasted before the answer');
    await page.click('.modal .btn >> text=Cancel');
    await sleep(200);
    assert.equal(await pasted(), 1, 'Cancel pastes nothing');
    await paste('echo c\necho d');
    await page.waitForSelector('.modal-title >> text=Paste 2 lines?');
    await page.click('.modal .btn >> text=Paste');
    await page.waitForFunction(() => window.__pasted.length === 2);
    // a program that takes bracketed paste gets it without a question
    await page.evaluate(() => window.skiffcode.active.activeTab.term.setBracketedPaste(true));
    await paste('echo e\necho f');
    await page.waitForFunction(() => window.__pasted.length === 3);
    assert.equal(await page.locator('.modal-back').count(), 0);
    await page.evaluate(() => window.skiffcode.active.activeTab.term.setBracketedPaste(false));
    // dropped text and right-click paste ask the same way
    await dnd(`${W} .row-bottom .term-body:not(.hidden)`, ['dragenter', 'dragover', 'drop'], { data: { 'text/plain': 'echo g\necho h' } });
    await page.waitForSelector('.modal-title >> text=Paste 2 lines?');
    await page.click('.modal .btn >> text=Cancel');
    await page.evaluate(() => navigator.clipboard.writeText('echo i\necho j'));
    await page.click(`${W} .row-bottom .term-host`, { button: 'right' });
    await page.waitForSelector('.modal-title >> text=Paste 2 lines?');
    await page.click('.modal .btn >> text=Cancel');
    await sleep(200);
    assert.equal(await pasted(), 3);
    // control characters are taken out: a pasted ESC [201~ would end bracketed paste early, and Ctrl+U would act as a key
    await paste('x\x1b[201~\x15\x9becho ctl\tok');
    await page.waitForFunction(() => window.__pasted.length === 4);
    assert.equal(await page.evaluate(() => window.__pasted[3]), 'x[201~echo ctl\tok');
  });

  await step('sidebar: dragging a repo does not put text on the drag (a terminal would paste it)', async () => {
    await resetUi();
    const types = await page.evaluate(() => {
      const el = document.querySelector('.repo-row');
      const dt = new DataTransfer();
      el.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
      el.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
      return [...dt.types];
    });
    assert.ok(types.length && !types.includes('text/plain'), JSON.stringify(types));
  });

  await step('files: the active file is highlighted as soon as its tab is', async () => {
    await freshMain();
    await page.evaluate(async () => {
      const ws = window.skiffcode.active;
      ws.showRight('files');
      await ws.openFile('README.md');
      await ws.openFile('src/app.py');
      await ws.files.reveal('src/app.py');
    });
    const active = () => page.evaluate(() => [...document.querySelectorAll('.workspace:not(.hidden) .file-row.active')].map(r => r.dataset.path));
    await page.waitForFunction(() => document.querySelector('.workspace:not(.hidden) .file-row.active[data-path="src/app.py"]'));
    await page.evaluate(() => { const p = window.skiffcode.active.top.panes[0]; p.activate(p.tabs.find(t => t.path === 'README.md')); });
    await page.waitForFunction(() => document.querySelector('.workspace:not(.hidden) .file-row.active[data-path="README.md"]'));
    assert.deepEqual(await active(), ['README.md']);
  });

  await step('files: leaving a closed folder while dragging stops it from opening', async () => {
    const W = '.workspace:not(.hidden)';
    await freshMain();
    await page.evaluate(async () => { const ws = window.skiffcode.active; ws.showRight('files'); await ws.files.reveal('src', true); if (ws.files.expanded.has('src')) ws.files.toggle('src'); });
    await page.waitForFunction(() => !window.skiffcode.active.files.expanded.has('src'));
    const data = { [INTERNAL]: JSON.stringify({ root: await page.evaluate(() => window.skiffcode.active.root), path: 'README.md', type: 'file' }) };
    await dnd(`${W} .file-row[data-path="src"]`, ['dragenter', 'dragover'], { data });
    await page.evaluate(() => document.querySelector('.workspace:not(.hidden) .file-tree').dispatchEvent(new DragEvent('dragleave', { bubbles: true, relatedTarget: document.body })));
    await sleep(1000);
    assert.equal(await page.evaluate(() => window.skiffcode.active.files.expanded.has('src')), false);
    // still opens when the pointer stays
    await dnd(`${W} .file-row[data-path="src"]`, ['dragenter', 'dragover'], { data });
    await page.waitForFunction(() => window.skiffcode.active.files.expanded.has('src'), null, { timeout: 3000 });
  });

  await step('source control: Changes does not refresh while another view is shown, and refreshes when shown again', async () => {
    await freshMain();
    await page.evaluate(() => {
      const ws = window.skiffcode.active;
      window.__scm = 0;
      const refresh = ws.scm.refresh.bind(ws.scm);
      ws.scm.refresh = () => { window.__scm++; return refresh(); };
      ws.showRight('files');
      window.__scm = 0;
    });
    const seen = page.evaluate(p => import('/js/rpc.js').then(rpc => new Promise(res => {
      const off = rpc.on('git.changed', e => { if (e.root === p) { off(); res(true); } });
      setTimeout(() => res(false), 5000);
    })), repo);
    await sleep(100);
    sh('touch .git/HEAD', repo);
    assert.ok(await seen, 'git reported a change');
    await sleep(500);
    assert.equal(await page.evaluate(() => window.__scm), 0, 'hidden view: no refresh');
    await page.evaluate(() => window.skiffcode.active.showRight('scm'));
    assert.equal(await page.evaluate(() => window.__scm), 1, 'shown again: refreshes');
    // folding a section shows the list already loaded
    await page.waitForSelector('.workspace:not(.hidden) .scm-section-head');
    await page.evaluate(() => { window.__scm = 0; });
    await page.click('.workspace:not(.hidden) .scm-section-head >> nth=0');
    await sleep(300);
    assert.equal(await page.evaluate(() => window.__scm), 0, 'folding does not fetch again');
    await page.click('.workspace:not(.hidden) .scm-section-head >> nth=0');
  });

  await step('sidebar: a group dragged over a repo row is not accepted as a drop', async () => {
    await resetUi();
    const g = await page.evaluate(() => import('/js/rpc.js').then(r => r.call('groups.create', { name: 'Drag test' })));
    await page.waitForSelector('.group-row >> text=Drag test');
    const accepted = await page.evaluate(() => {
      const dt = new DataTransfer();
      const group = [...document.querySelectorAll('.group-row')].find(r => r.textContent.includes('Drag test'));
      group.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
      const repoRow = document.querySelector('.tree > .tree-item .repo-row');
      const ev = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt });
      repoRow.dispatchEvent(ev);
      const over = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt });
      group.dispatchEvent(over);
      document.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
      return { repo: ev.defaultPrevented, group: over.defaultPrevented };
    });
    assert.deepEqual(accepted, { repo: false, group: true });
    await page.evaluate(i => import('/js/rpc.js').then(r => r.call('groups.delete', { id: i.id || i })), g);
    await page.waitForSelector('.group-row >> text=Drag test', { state: 'detached' });
  });

  await step('sounds: removing your own sound happens on Save, not on Cancel; a failed list shows a message', async () => {
    const list = () => page.evaluate(() => import('/js/rpc.js').then(r => r.call('sounds.list')));
    const open = async () => {
      await page.click('.sb-item:has(.icon-unmute), .sb-item:has(.icon-mute)', { button: 'right' });
      await page.waitForSelector('.sounds-modal');
    };
    assert.ok((await list()).custom.length >= 1, 'the earlier step left a sound');
    await resetUi();
    await open();
    await page.click('.sounds-modal .sound-file button[title=Remove]');
    await page.waitForSelector('.sounds-modal .sound-file', { state: 'detached' });
    await page.click('.sounds-modal .btn >> text=Cancel');
    await sleep(300);
    assert.ok((await list()).custom.length >= 1, 'Cancel keeps it');
    await open();
    assert.ok(await page.locator('.sounds-modal .sound-file').count(), 'still listed after Cancel');
    await page.click('.sounds-modal .sound-file button[title=Remove]');
    await page.click('.sounds-modal .btn >> text=Save');
    await page.waitForSelector('.sounds-modal', { state: 'detached' });
    for (let i = 0; i < 40 && (await list()).custom.length; i++) await sleep(50);
    assert.equal((await list()).custom.length, 0, 'Save removes it');
    // the list cannot be read: a message, no dialog
    await spySend();
    await page.evaluate(() => { window.__rewrite = m => (m.method === 'sounds.list' ? { ...m, method: 'nope.nope' } : null); });
    await page.click('.sb-item:has(.icon-unmute), .sb-item:has(.icon-mute)', { button: 'right' });
    await page.waitForSelector('.toast.error');
    assert.equal(await page.locator('.sounds-modal').count(), 0);
    await page.evaluate(() => { window.__rewrite = null; });
  });

  await step('customize: the icon box keeps whole emoji (two at most)', async () => {
    await resetUi();
    await page.click('.repo-row >> nth=0', { button: 'right' });
    await page.click('.menu-item >> text=Customize…');
    await page.waitForSelector('.look-modal');
    const family = '👨‍👩‍👧‍👦';
    await page.fill('.look-emoji', family);
    assert.equal(await page.inputValue('.look-emoji'), family);
    await page.fill('.look-emoji', '😀😀😀');
    assert.equal(await page.inputValue('.look-emoji'), '😀😀');
    await page.click('.look-modal .btn >> text=Cancel');
  });

  await step('keys: AltGr does not trigger Ctrl+Alt shortcuts', async () => {
    await resetUi();
    const press = altGr => page.evaluate(g => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', code: 'KeyJ', ctrlKey: true, altKey: true, modifierAltGraph: g, bubbles: true, cancelable: true })), altGr);
    await press(true);
    await sleep(300);
    assert.equal(await page.locator('.modal-back').count(), 0, 'AltGr+J types a character');
    await press(false);
    await page.waitForSelector('.qp-input');
    await page.keyboard.press('Escape');
  });

  await step('keys: the recorder takes an F-key without a modifier, except F12', async () => {
    await resetUi();
    await page.evaluate(() => import('/js/keybindings.js').then(m => m.keybindingsDialog()));
    await page.waitForSelector('.keys-modal');
    const key = '.keys-row[data-id="toggleSidebar"] .keys-key';
    await page.click(key);
    await page.keyboard.press('F12');
    await page.waitForSelector('.keys-note.warn >> text=F12 is reserved');
    await page.keyboard.press('F5');
    await page.waitForFunction(k => document.querySelector(k).textContent === 'F5', key);
    await page.click(key);
    await page.keyboard.press('x');
    await page.waitForSelector('.keys-note.warn >> text=Use Ctrl or Alt');
    await page.keyboard.press('Escape');
    await page.click('.keys-modal .btn >> text=Cancel');
  });

  await step('add repo: the Add button takes the row you picked; ticking hidden before the first listing is fine', async () => {
    await resetUi();
    const outer = path.join(tmp, 'nest', 'outer');
    fs.mkdirSync(path.join(outer, 'inner'), { recursive: true });
    sh('git init -q -b main', outer);
    sh('git init -q -b main', path.join(outer, 'inner'));
    await spySend();
    // the listing is slow: the box is ticked before it arrives
    await page.evaluate(() => { window.__drop = m => m.method === 'folders.browse'; });
    const before = errors.length;
    await page.evaluate(() => import('/js/add-repo-dialog.js').then(m => { window.__chosen = undefined; m.addRepoDialog().then(v => { window.__chosen = v || null; }); }));
    await page.waitForSelector('.browse-modal');
    await page.check('.browse-hidden input');
    await sleep(200);
    assert.deepEqual(errors.slice(before), [], 'no error');
    await page.evaluate(() => { window.__drop = null; });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__chosen === null);
    // a repo that holds another repo: picking the inner one adds the inner one
    await page.evaluate(p => { localStorage.setItem('skiffcode.browseDir', p); window.__chosen = undefined; void import('/js/add-repo-dialog.js').then(m => m.addRepoDialog()).then(v => { window.__chosen = v || null; }); }, outer);
    await page.waitForSelector('.browse-item.repo >> text=inner');
    await page.click('.browse-item.repo:has-text("inner")');
    await page.click('.browse-modal .btn.primary >> text=Add inner');
    await page.waitForFunction(() => window.__chosen !== undefined);
    assert.equal(await page.evaluate(() => window.__chosen), path.join(outer, 'inner'));
  });

  await step('add repo: New folder makes a folder and opens it; Add then picks it', async () => {
    await resetUi();
    const base = path.join(tmp, 'newfolder-base');
    fs.mkdirSync(base, { recursive: true });
    await page.evaluate(p => { localStorage.setItem('skiffcode.browseDir', p); window.__chosen = undefined; void import('/js/add-repo-dialog.js').then(m => m.addRepoDialog()).then(v => { window.__chosen = v || null; }); }, base);
    await page.waitForSelector('.browse-modal');
    await page.waitForFunction(p => document.querySelector('.browse-row input').value.endsWith(p), 'newfolder-base');
    await page.click('.browse-row [title="New folder"]');
    await page.fill('.modal-back:last-child input', 'fresh');
    await page.click('.modal-back:last-child .btn.primary >> text=Create');
    await page.waitForSelector('.browse-modal .btn.primary >> text=Add folder fresh');
    assert.ok((await page.inputValue('.browse-row input')).endsWith('newfolder-base/fresh'));
    assert.ok(fs.statSync(path.join(base, 'fresh')).isDirectory());
    assert.equal(await page.evaluate(() => window.__chosen), undefined, 'not added until Add is clicked');
    await page.click('.browse-modal .btn.primary >> text=Add folder fresh');
    await page.waitForFunction(() => window.__chosen !== undefined);
    assert.equal(await page.evaluate(() => window.__chosen), path.join(base, 'fresh'));
  });

  await step('new worktree: a failed branch list shows the error and closes', async () => {
    await resetUi();
    await spySend();
    await page.evaluate(() => { window.__rewrite = m => (m.method === 'worktrees.branches' ? { ...m, method: 'nope.nope' } : null); });
    const res = await page.evaluate(async p => {
      const { newWorktreeDialog } = await import('/js/worktree-dialog.js');
      const { store } = await import('/js/store.js');
      const done = newWorktreeDialog(store.repos.find(r => r.path === p));
      return Promise.race([done.then(() => 'closed'), new Promise(r => setTimeout(() => r('hangs'), 2000))]);
    }, repo);
    await page.evaluate(() => { window.__rewrite = null; });
    assert.equal(res, 'closed');
    await page.waitForSelector('.toast.error');
  });

  await step('web tab: an address the server refuses is not kept in the tab or its history', async () => {
    await freshMain();
    const r = await page.evaluate(async () => {
      const t = window.skiffcode.active.openWeb('');
      await t.navigate('ftp://example.com/x');
      return { url: t.url || '', history: t.history.length, saved: t.serialize(), error: t.stage.textContent };
    });
    assert.deepEqual([r.url, r.history, r.saved], ['', 0, null]);
    assert.match(r.error, /Only http and https/);
  });

  await step('alerts: a built-in sound id is encoded in its address', async () => {
    const urls = await page.evaluate(() => import('/js/alerts.js').then(m => [m.soundUrl('chime'), m.soundUrl('a b/c')]));
    assert.deepEqual(urls, ['/sounds/chime.wav', '/sounds/a%20b%2Fc.wav']);
  });

  await step('search: Enter searches once, and folding a file shows the results already found', async () => {
    await freshMain();
    await spySend();
    await page.evaluate(() => { window.__sent.length = 0; window.skiffcode.active.showRight('search'); });
    const searches = () => page.evaluate(() => window.__sent.filter(m => m.method === 'search.text').length);
    await page.fill('.workspace:not(.hidden) .search-view .input >> nth=0', 'greet');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.workspace:not(.hidden) .search-file-head');
    await sleep(700);
    assert.equal(await searches(), 1, 'Enter and the typing delay make one search');
    await page.click('.workspace:not(.hidden) .search-file-head >> nth=0');
    await sleep(500);
    assert.equal(await searches(), 1, 'folding does not search again');
    assert.equal(await page.locator('.workspace:not(.hidden) .search-hit').count(), 0, 'the file is folded');
    await page.click('.workspace:not(.hidden) .search-file-head >> nth=0');
    await page.waitForSelector('.workspace:not(.hidden) .search-hit');
    assert.equal(await searches(), 1);
    await page.evaluate(() => window.skiffcode.active.showRight('files'));
  });

  await step('editors: dropping a file on an editor does not insert its path', async () => {
    const o = await page.evaluate(() => import('/js/tabs.js').then(m => m.editorOptions()));
    assert.deepEqual(o.dropIntoEditor, { enabled: false });
  });

  await step('panel widths: a saved width that is too big, too small or not a number is brought into range', async () => {
    await freshMain();
    const widths = await page.evaluate(async () => {
      const app = window.skiffcode;
      const ws = app.active;
      const { Workspace } = await import('/js/workspace.js');
      const out = [];
      for (const v of ['99999', '5', 'abc']) {
        localStorage.setItem('skiffcode.rightWidth', v);
        const w = new Workspace(app, { path: ws.root, repo: { path: ws.repoPath } });
        out.push(w.right.style.width);
        w.dispose();
      }
      localStorage.removeItem('skiffcode.rightWidth');
      return out;
    });
    assert.deepEqual(widths, [`${Math.round(1500 * 0.6)}px`, '200px', '320px']);
    await page.evaluate(() => localStorage.setItem('skiffcode.sidebarWidth', '9999'));
    await page.reload();
    await page.waitForSelector('#sidebar .sidebar-title');
    assert.equal(await page.evaluate(() => document.getElementById('sidebar').style.width), '560px');
    await page.evaluate(() => localStorage.setItem('skiffcode.sidebarWidth', 'abc'));
    await page.reload();
    await page.waitForSelector('#sidebar .sidebar-title');
    assert.equal(await page.evaluate(() => document.getElementById('sidebar').style.width), '300px');
    await page.evaluate(() => localStorage.removeItem('skiffcode.sidebarWidth'));
  });

  await step('panel height: a saved height that is too big, too small or not a number is brought into range', async () => {
    await freshMain();
    const heights = await page.evaluate(async () => {
      const app = window.skiffcode;
      const ws = app.active;
      const { store } = await import('/js/store.js');
      const { Workspace } = await import('/js/workspace.js');
      const saved = store.layouts[ws.root];
      const out = [];
      for (const v of [5, 0.001, 'abc', null, 0.5]) {
        store.layouts[ws.root] = { v: 2, top: [], bottom: [], panelHeight: v };
        const w = new Workspace(app, { path: ws.root, repo: { path: ws.repoPath } });
        w.restore();
        out.push(w.panelHeight);
        w.dispose();
      }
      store.layouts[ws.root] = saved;
      return out;
    });
    assert.deepEqual(heights, [0.8, 0.1, 0.34, 0.34, 0.5]);
  });

  await step('a corrupt saved list of collapsed Changes sections does not break the Changes view', async () => {
    await freshMain();
    const out = await page.evaluate(async () => {
      const app = window.skiffcode;
      const ws = app.active;
      const { Workspace } = await import('/js/workspace.js');
      const out = [];
      for (const v of ['{oops', '5', '{"a":1}', '["changes"]']) {
        localStorage.setItem('skiffcode.scmCollapsed', v);
        const w = new Workspace(app, { path: ws.root, repo: { path: ws.repoPath } });
        out.push([...w.scm.collapsed]);
        w.dispose();
      }
      localStorage.removeItem('skiffcode.scmCollapsed');
      return out;
    });
    assert.deepEqual(out, [[], [], [], ['changes']]);
  });

  await step('terminals: a terminal shown again corrects its scrollbar, so the wheel reaches the bottom', async () => {
    const W = '.workspace:not(.hidden)';
    await freshMain();
    await page.click(`${W} .empty-actions .btn >> text=New shell`);
    await page.waitForFunction(() => window.skiffcode.active.activeTab?.term);
    await page.evaluate(async () => {
      const ws = window.skiffcode.active;
      const first = window.__firstTerm = ws.activeTab;
      await ws.app.actions.newSession(ws.root, 'shell', { pane: first.pane });
    });
    await page.waitForFunction(() => window.skiffcode.active.activeTab !== window.__firstTerm);
    const syncs = await page.evaluate(async () => {
      const first = window.__firstTerm, v = first.term._core.viewport, sync = v.syncScrollArea;
      let n = 0;
      v.syncScrollArea = function (...a) { n++; return sync.apply(this, a); };
      first.pane.activate(first);
      await new Promise(r => setTimeout(r, 300));
      v.syncScrollArea = sync;
      return n;
    });
    assert.ok(syncs > 0, 'scrollbar recalculated when the tab comes back');
    await page.evaluate(() => { const ws = window.skiffcode.active; return Promise.all(ws.allTabs().filter(t => t.sessionId).map(t => import('/js/rpc.js').then(r => r.call('sessions.forget', { id: t.sessionId })))); });
  });

  await step('terminals: saved output is shown without answering its old cursor queries again', async () => {
    const W = '.workspace:not(.hidden)';
    await freshMain();
    await page.click(`${W} .empty-actions .btn >> text=New shell`);
    await page.waitForFunction(() => { const t = window.skiffcode.active.activeTab; return t && t.session && t.session.kind === 'shell' && t.attached; });
    const id = await page.evaluate(() => window.skiffcode.active.activeTab.sessionId);
    await page.evaluate(i => import('/js/rpc.js').then(r => r.sendInput(i, "printf 'q\\033[6n'; echo; echo asked-q\r")), id);
    await page.waitForFunction(() => /asked-q/.test(window.skiffcode.active.activeTab.term.text || ''));
    await sleep(300);
    const replies = await page.evaluate(async i => {
      const sent = [];
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (d) {
        if (typeof d !== 'string') { const b = new Uint8Array(d.buffer || d); if (b[0] === 1) sent.push(new TextDecoder().decode(b.subarray(37))); }
        return send.call(this, d);
      };
      const { call } = await import('/js/rpc.js');
      const t = window.skiffcode.active.activeTab;
      await call('term.close', { id: i });
      t.attached = false;
      await t.attach(); // the server sends the saved output again
      await new Promise(r => setTimeout(r, 500));
      WebSocket.prototype.send = send;
      return sent.filter(x => /\x1b\[\d+;\d+R/.test(x));
    }, id);
    assert.deepEqual(replies, [], 'no answers sent for queries in the saved output');
    await page.evaluate(i => import('/js/rpc.js').then(r => r.call('sessions.forget', { id: i })), id);
  });

  await step('terminals: a Claude session that ended and runs again attaches again', async () => {
    plan('SessionStart,hang');
    await freshMain();
    const id = await page.evaluate(p => import('/js/rpc.js').then(r => r.call('sessions.create', { kind: 'claude', worktreePath: p, name: 'rerun', cols: 80, rows: 24 })).then(x => x.id), repo);
    const when = (cond, opts) => page.waitForFunction(new Function('i', `const t = window.skiffcode.active.find(x => x.kind === 'session' && x.sessionId === i); return !!t && (${cond});`), id, opts);
    await page.waitForSelector('.session-row >> text=rerun');
    await page.evaluate(i => { window.skiffcode.active.openSession(i); }, id);
    await when('t.attached');
    await page.evaluate(i => import('/js/rpc.js').then(r => r.call('sessions.stop', { id: i })), id);
    await when('t.ended && t.session.state === "ended"');
    await page.evaluate(i => import('/js/rpc.js').then(r => r.call('sessions.resume', { id: i, cols: 80, rows: 24 })), id);
    await when('t.attached && !t.ended && t.banner.classList.contains("hidden")', { timeout: 5000 });
    await page.evaluate(i => import('/js/rpc.js').then(r => r.call('sessions.forget', { id: i })), id);
  });

  await step('Working together panel: groups of sessions that message each other, hub first; dim, forget, dismiss, open', async () => {
    await freshMain();
    const rpc = (m, a) => page.evaluate(([m, a]) => import('/js/rpc.js').then(r => r.call(m, a)), [m, a]);
    // A plan that receives a message ends 'working', so only a plain plan is waited on for 'idle'.
    const mk = async (name, steps = '') => {
      plan(`SessionStart,${steps}hang`);
      const s = await rpc('sessions.create', { kind: 'claude', worktreePath: repo, name, cols: 80, rows: 24 });
      // The fake reads the shared plan file when it starts, which can be late: wait for its launch before the next plan() overwrites it.
      for (let i = 0; i < 300 && !(fs.existsSync(process.env.FAKE_LOG) && fs.readFileSync(process.env.FAKE_LOG, 'utf8').includes(`"--name","${name}"`)); i++) await sleep(100);
      await inPageUntil(page, ({ i, started }) => import('/js/store.js').then(m => { const x = (m.store.sessions.find(y => y.id === i) || {}).state; return started ? x !== 'starting' : x === 'idle'; }), { i: s.id, started: !!steps }, { timeout: 15000, what: `session ${name} to leave starting` });
      return s;
    };
    const pidOf = s => Number(fs.readFileSync(path.join(HOME, 'pty', `${s.id}.sock.pid`), 'utf8').trim().split(/\s+/)[1]);
    const HUB = 'tg-hub-with-a-very-long-session-name-that-cannot-fit-in-the-sidebar';
    const labels = group => page.locator(`.together-group:has-text("${group}") .together-row .row-label`).allTextContents();
    await quiet();
    assert.equal(await page.locator('.together-panel').count(), 0, 'no links, no panel');
    // The hub is the youngest session: it comes first because it has the most links, not because it is oldest.
    const b = await mk('tg-b');
    const c = await mk('tg-c');
    const hub = await mk(HUB, `Peer:${pidOf(b)}:x,Peer:${pidOf(c)}:x,`);
    const d = await mk('tg-d');
    const e = await mk('tg-e', `Peer:${pidOf(d)}:x,`);
    await page.waitForFunction(() => document.querySelectorAll('.together-panel .together-row').length === 5, null, { timeout: 10000 });
    await quiet();
    assert.equal(await page.locator('.together-panel .together-group').count(), 2);
    assert.match(await page.textContent('.together-panel .panel-head'), /2 groups/);
    assert.equal((await labels('tg-b'))[0], HUB, 'the hub is first');
    assert.deepEqual((await labels('tg-b')).sort(), ['tg-b', 'tg-c', HUB].sort());
    assert.deepEqual((await labels('tg-d')).sort(), ['tg-d', 'tg-e']);
    assert.match(await page.textContent('.together-group:has-text("tg-b") .together-group-head'), /3 sessions/);
    const headH = await page.evaluate(() => document.querySelector('.together-group-head').getBoundingClientRect().height);
    assert.ok(headH <= 26, `a long name keeps the head on one line (${headH}px)`);
    assert.match(await page.getAttribute('.together-row:has-text("tg-b")', 'title'), /Sent to tg-hub-with[\s\S]*just now[\s\S]*Click to open/);
    assert.match(await page.getAttribute(`.together-row:has-text("${HUB}")`, 'title'), /Heard from tg-[bc] just now/);
    assert.equal(await page.locator('.active-panel').count(), 1, 'the Active panel stays single');
    await shot('11-together-panel');
    // an ended member stays, dimmed
    await rpc('sessions.stop', { id: b.id });
    await page.waitForSelector('.together-row.dim:has-text("tg-b")');
    assert.equal(await page.locator('.together-row.dim').count(), 1);
    // forgetting a session takes it out at once
    await rpc('sessions.forget', { id: c.id });
    await page.waitForFunction(() => document.querySelectorAll('.together-row').length === 4);
    // click opens that session
    await page.click(`.together-row:has-text("${HUB}")`);
    await page.waitForFunction(i => window.skiffcode.active?.activeTab?.sessionId === i, hub.id);
    // dismiss removes one group, then the panel
    await page.click('.together-group:has-text("tg-b") button[title="Hide this group"]');
    await page.waitForFunction(() => document.querySelectorAll('.together-group').length === 1);
    await page.click('.together-group button[title="Hide this group"]');
    await page.waitForSelector('.together-panel', { state: 'detached' });
    for (const s of [hub, b, d, e]) await rpc('sessions.forget', { id: s.id });
  });

  await step('the notification banner shows once, and stays away when the browser forgets its site data', async () => {
    // Headless Chromium reports 'denied', which hides the banner: a fresh context that reports 'default' stands in for a real browser.
    const ctx = await browser.newContext({ viewport: { width: 1500, height: 900 } });
    await ctx.addInitScript(() => Object.defineProperty(Notification, 'permission', { get: () => 'default' }));
    const pg = await newPage(ctx);
    const banner = '.toast >> text=Get a desktop notification when Claude needs you?';
    const asked = () => JSON.parse(fs.readFileSync(path.join(HOME, 'state.json'), 'utf8')).prefs.askedNotify;
    try {
      await pg.goto(`http://localhost:${PORT}/?tkn=${token}`);
      await pg.waitForSelector(banner);
      for (let i = 0; i < 40 && !asked(); i++) await sleep(50);
      assert.equal(asked(), true, 'the server remembers that it asked');
      await pg.evaluate(() => localStorage.clear());
      await pg.reload();
      await pg.waitForSelector('.wt-row.active', { timeout: 15000 });
      await sleep(500);
      assert.equal(await pg.locator(banner).count(), 0, 'not asked again after the site data is cleared');
    } finally {
      await ctx.close();
    }
  });

  await step('Mac keys: Cmd is the primary key, Control goes to the terminal, labels use ⌘', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1500, height: 900 } });
    await ctx.addInitScript(() => Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' }));
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: `http://localhost:${PORT}` });
    const pg = await newPage(ctx);
    const pick = async (keys, text) => {
      await pg.keyboard.press(keys);
      await pg.waitForSelector('.qp-input');
      await pg.keyboard.type(text);
      await pg.waitForSelector('.qp-item.selected');
      await pg.keyboard.press('Enter');
      await pg.waitForSelector(`.workspace:not(.hidden) .tab.active >> text=${text}`);
    };
    const activeTitle = () => pg.evaluate(() => document.querySelector('.workspace:not(.hidden) .tab.active .tab-title').textContent);
    const activeKind = () => pg.evaluate(() => window.skiffcode.active.activeTab.kind);
    try {
      await pg.goto(`http://localhost:${PORT}/?tkn=${token}`);
      await pg.waitForSelector('.wt-row.active', { timeout: 15000 });
      await pg.waitForFunction(() => window.skiffcode && window.skiffcode.openWorktree);
      await pg.evaluate(p => window.skiffcode.openWorktree(p), repo);
      const steps = [
        ['Control+P is not quick open', async () => {
          await pg.keyboard.press('Control+p');
          await sleep(300);
          assert.equal(await pg.locator('.qp-input').count(), 0);
        }],
        ['Meta+P is quick open', async () => {
          await pick('Meta+p', 'README');
          await pick('Meta+p', 'app.py');
        }],
        ['labels show ⌘', async () => {
          assert.match(await pg.getAttribute('.sidebar-actions button[title^="Jump to"]', 'title'), /⌘⌥J/);
        }],
        ['Cmd+Shift+] switches to the next tab, found by its key position', async () => {
          const before = await activeTitle();
          await pg.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: '’', code: 'BracketRight', metaKey: true, shiftKey: true, bubbles: true, cancelable: true })));
          assert.notEqual(await activeTitle(), before);
        }],
        ['Control+Backquote opens a new shell', async () => {
          await pg.keyboard.press('Control+Backquote');
          await pg.waitForFunction(() => window.skiffcode.active.activeTab.kind === 'session');
          assert.equal(await activeKind(), 'session');
        }],
        ['in a terminal Ctrl+C is not copy, Cmd+C is', async () => {
          await pg.waitForFunction(() => window.skiffcode.active.activeTab.term && window.skiffcode.active.activeTab.term.pre);
          await pg.evaluate(() => navigator.clipboard.writeText('untouched'));
          await pg.evaluate(() => { const t = window.skiffcode.active.activeTab; t.term.select('mac-selection'); t.term.focus(); });
          await pg.keyboard.press('Control+c');
          assert.equal(await pg.evaluate(() => navigator.clipboard.readText()), 'untouched', 'Ctrl+C does not copy');
          assert.equal(await pg.evaluate(() => window.skiffcode.active.activeTab.term.hasSelection()), true, 'the selection stays');
          await pg.keyboard.press('Meta+c');
          await inPageUntil(pg, () => navigator.clipboard.readText().then(t => t === 'mac-selection'), null, { what: 'Meta+c to copy the selection' });
        }],
      ];
      for (const [name, fn] of steps) {
        try { await fn(); } catch (e) { e.message = `${name}: ${e.message}`; throw e; }
      }
      const id = await pg.evaluate(() => window.skiffcode.active.activeTab.sessionId);
      await pg.evaluate(i => import('/js/rpc.js').then(r => r.call('sessions.forget', { id: i })), id);
    } finally {
      await ctx.close();
    }
  });

  await step('Restart in the session menu: an open tab attaches to the new Claude, with no “isn’t running” banner', async () => {
    plan('SessionStart,UserPromptSubmit,sleep:800,Print:first-run,Stop,hang'); // printed once the tab is attached
    const wt = await page.evaluate(() => window.skiffcode.active.root);
    const s = await page.evaluate(w => import('/js/rpc.js').then(r => r.call('sessions.create', { kind: 'claude', worktreePath: w, name: 'tab-restart', cols: 80, rows: 24 })), wt);
    await page.evaluate(id => window.skiffcode.actions.focusSession(id), s.id); // waits until the state push has brought the session
    const tab = id => `window.skiffcode.active.allTabs().find(t => t.kind === 'session' && t.sessionId === '${id}')`;
    await page.waitForFunction(`(() => { const t = ${tab(s.id)}; return t && t.attached && /first-run/.test(t.term.text || ''); })()`, null, { timeout: 15000 });
    await inPageUntil(page, id => import('/js/store.js').then(m => { const x = m.store.sessions.find(y => y.id === id); return !!x && x.state === 'idle' && !!x.prompted && Date.now() - x.changedAt > 3300; }), s.id, { what: 'the tab-restart session to be idle for 3.3 s' });
    plan('SessionStart,Stop,sleep:800,Print:second-run,hang');
    await page.click('.session-row:has-text("tab-restart")', { button: 'right' });
    await page.click('.menu-item >> text=Restart');
    await page.waitForFunction(`(() => { const t = ${tab(s.id)}; return t.attached && /second-run/.test(t.term.text || '') && t.banner.classList.contains('hidden'); })()`, null, { timeout: 15000 });
    assert.equal(await page.evaluate(`${tab(s.id)}.ended`), false);
  });

  await step('Restart in the session menu: a working session asks first; Restart now resumes it at once', async () => {
    const hold = path.join(tmp, 'hold-busy-restart');
    plan(`SessionStart,UserPromptSubmit,WaitFile:${hold},Stop,hang`);
    const wt = await page.evaluate(() => window.skiffcode.active.root);
    const s = await page.evaluate(w => import('/js/rpc.js').then(r => r.call('sessions.create', { kind: 'claude', worktreePath: w, name: 'busy-restart', cols: 80, rows: 24 })), wt);
    // prompted: a session that was never prompted restarts as a fresh conversation, not a resume
    for (let i = 0; i < 100 && !(await page.evaluate(id => import('/js/store.js').then(m => { const x = m.store.sessions.find(y => y.id === id); return !!x && x.state === 'working' && !!x.prompted; }), s.id)); i++) await sleep(100);
    const resumes = () => fs.readFileSync(process.env.FAKE_LOG, 'utf8').trim().split('\n').map(JSON.parse).filter(l => l.args[l.args.indexOf('--resume') + 1] === s.claudeId).length;
    plan('SessionStart,Stop,hang');
    await page.click('.session-row:has-text("busy-restart")', { button: 'right', force: true }); // a working row is redrawn often: it is never "stable"
    await page.click('.menu-item >> text=Restart');
    await page.waitForSelector('.modal >> text=/can’t restart cleanly yet: it is working/');
    await sleep(300);
    assert.equal(resumes(), 0, 'nothing restarts before you choose');
    await page.click('.modal .btn >> text=Restart now');
    await page.waitForSelector('.toast >> text=/^Restarted “busy-restart”/');
    for (let i = 0; i < 50 && resumes() < 1; i++) await sleep(100);
    assert.equal(resumes(), 1, 'resumed with --resume while its turn was going');
    await page.evaluate(id => import('/js/rpc.js').then(r => r.call('sessions.forget', { id })), s.id);
  });

  await step('palette: Restart all Claude sessions asks first, then restarts an idle session with its conversation', async () => {
    plan('SessionStart,UserPromptSubmit,Stop,hang');
    const wt = await page.evaluate(() => window.skiffcode.active.root);
    const s = await page.evaluate(w => import('/js/rpc.js').then(r => r.call('sessions.create', { kind: 'claude', worktreePath: w, name: 'restart-me', cols: 80, rows: 24 })), wt);
    // idle for a while: a session that only just went idle waits a few seconds before a restart
    await inPageUntil(page, id => import('/js/store.js').then(m => { const x = m.store.sessions.find(y => y.id === id); return !!x && x.state === 'idle' && !!x.prompted && Date.now() - x.changedAt > 3300; }), s.id, { what: 'the restart-me session to be idle for 3.3 s' });
    const resumes = () => fs.readFileSync(process.env.FAKE_LOG, 'utf8').trim().split('\n').map(JSON.parse).filter(l => l.args[l.args.indexOf('--resume') + 1] === s.claudeId).length;
    assert.equal(resumes(), 0);
    await page.keyboard.press('Control+Shift+P');
    await page.fill('.qp-input', 'Restart all Claude');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.modal >> text=Each one comes back with its conversation');
    await sleep(300);
    assert.equal(resumes(), 0, 'nothing restarts before you confirm');
    await page.click('.modal .btn >> text=Restart all');
    await page.waitForSelector('.toast >> text=/^Restarted \\d+/');
    for (let i = 0; i < 50 && resumes() < 1; i++) await sleep(100);
    assert.equal(resumes(), 1, 'restarted once, with --resume');
    await page.evaluate(id => import('/js/rpc.js').then(r => r.call('sessions.forget', { id })), s.id);
  });

  await step('palette: Restart all names the sessions that wait and why; Restart now restarts them at once', async () => {
    const wt = await page.evaluate(() => window.skiffcode.active.root);
    const create = name => page.evaluate(([w, n]) => import('/js/rpc.js').then(r => r.call('sessions.create', { kind: 'claude', worktreePath: w, name: n, cols: 80, rows: 24 })), [wt, name]);
    const hold = path.join(tmp, 'hold-restart-all');
    plan('SessionStart,UserPromptSubmit,Stop,hang');
    const free = await create('ra-free');
    await inPageUntil(page, id => import('/js/store.js').then(m => { const x = m.store.sessions.find(y => y.id === id); return !!x && x.state === 'idle' && !!x.prompted && Date.now() - x.changedAt > 3300; }), free.id, { what: 'ra-free to be idle for 3.3 s' });
    plan(`SessionStart,UserPromptSubmit,WaitFile:${hold},Stop,hang`);
    const busy = await create('ra-busy');
    await inPageUntil(page, id => import('/js/store.js').then(m => { const x = m.store.sessions.find(y => y.id === id); return !!x && x.state === 'working' && !!x.prompted; }), busy.id, { what: 'ra-busy to be working' });
    const resumes = id => fs.readFileSync(process.env.FAKE_LOG, 'utf8').trim().split('\n').map(JSON.parse).filter(l => l.args[l.args.indexOf('--resume') + 1] === id).length;
    plan('SessionStart,Stop,hang');
    await page.keyboard.press('Control+Shift+P');
    await page.fill('.qp-input', 'Restart all Claude');
    await page.keyboard.press('Enter');
    await page.click('.modal .btn >> text=Restart all');
    await page.waitForSelector('.toast >> text=/Waiting: .*“ra-busy” \\(it is working\\)/');
    for (let i = 0; i < 50 && resumes(free.claudeId) < 1; i++) await sleep(100);
    assert.equal(resumes(free.claudeId), 1, 'the free session restarted');
    assert.equal(resumes(busy.claudeId), 0, 'the working one waits');
    await sleep(4500); // a toast with an action stays until dismissed
    assert.ok(await page.locator('.toast >> text=/ra-busy/').count(), 'the toast is still there');
    await page.click('.toast .btn >> text=Restart now');
    await page.waitForSelector('.toast >> text=/^Restarted \\d+\\./');
    for (let i = 0; i < 50 && resumes(busy.claudeId) < 1; i++) await sleep(100);
    assert.equal(resumes(busy.claudeId), 1, 'the waiting session restarted at once');
    for (const x of [free, busy]) await page.evaluate(id => import('/js/rpc.js').then(r => r.call('sessions.forget', { id })), x.id);
  });

  await step('no JavaScript errors', async () => {
    const real = errors.filter(e => !/favicon|ResizeObserver loop/.test(e));
    assert.deepEqual(real, []);
  });

  console.log(`\n${passed} checks passed — screenshots in ${SHOTS}`);
  await browser.close();
  finish(0);
})().catch(async e => {
  console.error('\nFAILED:', e);
  console.error('page errors:', G.errors);
  if (G.page) await G.page.screenshot({ path: path.join(SHOTS, 'failure.png') }).catch(() => {});
  finish(1);
});

function finish(code) {
  try { sh(`pkill -f "${HOME}/pty" || true`); } catch {}
  try { server.kill('SIGTERM'); } catch {}
  setTimeout(() => process.exit(code), 200);
}
