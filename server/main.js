#!/usr/bin/env node
'use strict';
// SkiffCode server: serves the UI and an API over one WebSocket. Runs inside WSL /
// Linux next to your repos, listens on 127.0.0.1 only, and requires a token.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const ws = require('./ws');
const git = require('./git');
const fsops = require('./fsops');
const search = require('./search');
const { State } = require('./state');
const { Sessions, EFFORT_LEVELS, LINK_TTL_MS } = require('./sessions');
const { PtyClient, knownHostPids, procfs, psProcess } = require('./pty');
const notify = require('./notify');
const { Accounts, claudeBin } = require('./accounts');
const history = require('./history');
const { Sounds, DEFAULTS: SOUND_DEFAULTS } = require('./sounds');
const { run, shq, skiffcodeHome, privateDir, realpath, isGitDir, TERM_SIZE, within, safeToDelete, pool } = require('./util');

const VERSION = require('../package.json').version;
const VIEW_SANDBOX = 'allow-scripts allow-forms allow-popups allow-modals allow-downloads'; // what a previewed page may do: its own origin, no SkiffCode access
// Started from inside Claude Code (its shell, or a terminal that inherited it), the server would hand that Claude's
// session variables to every terminal and session: Claude then treats them as its children (no transcripts) and
// they could message it. Your own settings come back from your shell profile in each terminal.
for (const k of ['CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_EFFORT', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN']) delete process.env[k];

const HOME = skiffcodeHome();
const PORT = Number(process.env.SKIFFCODE_PORT || 3417);
const HOSTNAME = process.env.SKIFFCODE_BIND || '127.0.0.1';
const APP = path.resolve(__dirname, '..');
const WEB = path.join(APP, 'web');
const VENDOR = process.env.SKIFFCODE_VENDOR || path.join(APP, 'vendor');
const PID_FILE = path.join(HOME, 'server.pid');

// One server per home: two would both drive the same sessions and overwrite each other's state.
// Checked before anything below touches the home folder.
(() => {
  let pid;
  try { pid = Number(fs.readFileSync(PID_FILE, 'utf8').trim()); } catch { return; }
  if (!pid || pid === process.pid) return;
  let args;
  if (procfs) {
    try { args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0'); } catch { return; }
  } else {
    const p = psProcess(pid);
    if (!p) return;
    args = p.command.split(' ');
  }
  if (!args.some(a => a.endsWith(path.join('server', 'main.js')))) return;
  console.error(`skiffcode: a SkiffCode server (pid ${pid}) is already running for ${HOME}. Stop it first: skiffcode stop`);
  process.exit(1);
})();

// A Unix socket path has a size limit (macOS 104 bytes, Linux 108, each with the final NUL): terminals would fail to start.
if (Buffer.byteLength(path.join(HOME, 'pty', `${crypto.randomUUID()}.sock`)) > (process.platform === 'darwin' ? 103 : 107)) {
  console.error('SkiffCode’s data folder path is too long for terminal sockets. Set SKIFFCODE_HOME to a shorter folder.');
  process.exit(1);
}

// Private folders, made one by one: a umask would pass to terminals, shells and Claude and make your own files private too.
for (const d of ['', 'status', 'inbox', 'drops', 'accounts']) privateDir(path.join(HOME, d));
const TOKEN_FILE = path.join(HOME, 'token');
const TOKEN = (() => {
  const t = fs.existsSync(TOKEN_FILE) ? fs.readFileSync(TOKEN_FILE, 'utf8').trim() : '';
  if (t) return t;
  const fresh = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(TOKEN_FILE, fresh, { mode: 0o600 });
  fs.chmodSync(TOKEN_FILE, 0o600);
  return fresh;
})();

const DEFAULT_SETTINGS = {
  claudeCommand: 'claude',
  claudeArgs: [],
  nameClaudeSessions: true,
  worktreesDir: '',
  copyToWorktree: ['.env', '.env.local'],
  setupCommand: '',
  startClaudeOnCreate: true,
  autoResume: true, // restart sessions/shells that a reboot interrupted, when you open their worktree
  shellsInPanel: true, // new shells open in the bottom panel
  askSessionName: true, // new Claude sessions from the UI ask for a name
  density: 'comfortable', // sidebar rows: comfortable | compact
  unloadAfterMinutes: 30, // free the UI (editor, terminal views) of worktrees you haven't opened for this long; 0 = never
  alerts: 'all', // all | needsYou | off
  sound: true,
  sounds: { ...SOUND_DEFAULTS }, // per alert: a built-in name, "custom:<file>" or "none"
  volume: 70, // 0–100, for every alert sound
  desktopNotifications: true,
  fontSize: 13,
  fontFamily: '', // for terminals and the editor; '' = automatic (web/js/fonts.js)
  shortcutsEnabled: true, // off: only the command palette key stays SkiffCode's
  keybindings: {}, // action id -> key ('ctrl+alt+b'), '' = no key; unset = default (web/js/keybindings.js)
};

const state = new State(HOME);
const settings = () => {
  const s = { ...DEFAULT_SETTINGS, ...(state.prefs.settings || {}) };
  s.sounds = { ...DEFAULT_SETTINGS.sounds, ...s.sounds }; // the pages rely on a complete set
  return s;
};
const accounts = new Accounts(state, HOME);
accounts.startup();
// Every session runs on the shared Claude config folder, so that's where conversations are.
const claudeDirs = () => [accounts.defaultConfigDir()];
const sounds = new Sounds(HOME);
// Attachments dropped onto sessions are kept a week.
try {
  const dropsDir = path.join(HOME, 'drops');
  for (const d of fs.readdirSync(dropsDir)) if (/^\d{4}-\d\d-\d\d$/.test(d) && Date.now() - Date.parse(d) > 7 * 86400e3) fs.rmSync(path.join(dropsDir, d), { recursive: true, force: true });
} catch { /* none yet */ }
const sessions = new Sessions(state, HOME, settings, accounts);
sessions.on('usage', () => broadcast('usage', accounts.usage));
accounts.onSaved = a => {
  pushState();
  broadcast('toast', { kind: 'info', text: `Saved ${a.name}` });
};
let usageDue = false; // a login was switched to and its usage not read yet
function checkLogin() {
  let r;
  try { r = accounts.checkLogin(); } catch (e) { return console.error(`skiffcode: couldn't check the Claude login: ${e.message}`); }
  if (r.changed) pushState();
  if (r.switched) usageDue = true;
  // A login not used for hours has an expired token: Claude replaces it with its next request
  if (usageDue && accounts.tokenValid()) {
    usageDue = false;
    void refreshCurrentUsage();
  }
  if (r.switched && r.unsaved) broadcast('login.unsaved', accounts.currentLogin());
}
/** The saved numbers of a login just switched to are from its last use. The bar shows those if this fails. */
function refreshCurrentUsage() {
  return accounts.refreshUsage(accounts.inUseId() || 'current').then(() => broadcast('usage', accounts.usage), () => {});
}
setInterval(checkLogin, 2000);

// ------------------------------------------------------------------ clients

const clients = new Set();
function broadcast(event, data) {
  const msg = JSON.stringify({ event, data });
  for (const c of clients) c.conn.send(msg);
}

let stateTimer;
function pushState() {
  if (stateTimer) return;
  stateTimer = setTimeout(() => {
    stateTimer = undefined;
    broadcast('state', snapshot());
  }, 40);
}
state.on('change', pushState);
sessions.on('change', pushState);
sessions.on('restartFailed', ({ message }) => broadcast('toast', { kind: 'error', text: `Restart failed: ${message}` }));
sessions.on('alert', a => {
  broadcast('alert', a);
  if (clients.size === 0) {
    const s = state.session(a.sessionId);
    if (s) notify.alertWithoutWindow({ session: s, kind: a.kind, repoName: (state.repo(s.repoPath) || {}).name || path.basename(s.repoPath), settings: settings(), muted: !!state.prefs.muted, soundFile: sounds.forKind(settings(), a.kind) });
  }
});
sessions.on('transition', t => {
  if (t.to === 'idle' || t.to === 'ended' || t.to === 'question' || t.to === 'permission') gitChanged(t.session.worktreePath);
});
sessions.on('edited', wt => {
  gitChanged(wt);
  broadcast('fs.changed', { root: wt, path: null });
});

function snapshot() {
  return {
    groups: state.groups,
    repos: state.repos,
    sessions: sessions.list(),
    links: (state.data.links || []).filter(l => Date.now() - l.at < LINK_TTL_MS),
    prefs: { muted: !!state.prefs.muted, askedNotify: !!state.prefs.askedNotify, collapsed: state.prefs.collapsed || {} },
    accounts: accounts.list(),
    currentLogin: accounts.currentLogin(),
    usage: accounts.usage,
    settings: settings(),
    platform: process.platform,
  };
}

// ------------------------------------------------------------------ worktrees

const rootsByRepo = new Map(); // repo path -> Set of its worktree paths
const knownRoots = new Set(); // worktree paths of registered repos (where file/git access is allowed)
fsops.setLinkRoots(() => knownRoots);
const statusCache = new Map(); // path -> { at, value, pending }
const baseCache = new Map();

async function worktreesOf(repo) {
  let wts;
  if (repo.kind === 'folder') {
    // `git init` makes .git before it fills it in: stay a plain folder until git can use it. The watcher and the interval retry.
    wts = isGitDir(repo.path) ? await git.listWorktrees(repo.path).catch(() => null) : null;
    if (!wts) {
      // A plain folder: one "worktree", itself.
      const one = [{ path: repo.path, branch: null, head: '', isMain: true, folder: true }];
      knownRoots.add(repo.path);
      rootsByRepo.set(repo.path, new Set([repo.path]));
      return one;
    }
    // git init'ed since we last looked (the button, or `git init` in a shell): it's a repo now
    state.update(d => { const r = d.repos.find(x => x.path === repo.path); if (r) delete r.kind; });
    delete repo.kind;
    setImmediate(() => announceGit(repo.path));
  } else {
    wts = await git.listWorktrees(repo.path);
  }
  for (const w of wts) knownRoots.add(w.path);
  rootsByRepo.set(repo.path, new Set(wts.map(w => w.path)));
  return wts;
}

// Main checkout first, then the linked worktrees in the user's order; new ones follow in git order.
function inUserOrder(r, wts) {
  const rank = new Map((r.worktreeOrder || []).map((p, i) => [p, i]));
  const linked = wts.filter(w => !w.isMain);
  const known = linked.filter(w => rank.has(w.path)).sort((a, b) => rank.get(a.path) - rank.get(b.path));
  return [...wts.filter(w => w.isMain), ...known, ...linked.filter(w => !rank.has(w.path))];
}

function announceGit(p) {
  statusCache.delete(p);
  void watchGit(p);
  void watchWorktrees(p);
  broadcast('state', snapshot());
  broadcast('worktrees.changed', { repo: p });
  gitChanged(p);
}

/**
 * A plain folder got a .git (the Initialize button, or `git init` in a shell or by Claude):
 * from now on it's a repository, with worktrees, changes and commits.
 */
async function folderBecameGit(p) {
  const repo = state.repo(p);
  if (!repo || repo.kind !== 'folder' || !isGitDir(p)) return false;
  await worktreesOf(repo).catch(() => []); // drops kind: 'folder' and tells the pages
  return true;
}
setInterval(() => {
  for (const r of state.repos) if (r.kind === 'folder' && isGitDir(r.path)) void folderBecameGit(r.path);
}, 3000).unref();

/** Lists every repo's worktrees again. Roots stay usable meanwhile: only the ones no repo lists any more are dropped. */
async function refreshRoots() {
  await pool(state.repos, 4, r => worktreesOf(r).catch(() => []));
  const live = new Set([...rootsByRepo.values()].flatMap(s => [...s]));
  for (const r of [...knownRoots]) if (!live.has(r)) knownRoots.delete(r);
}

/** A repo is gone: its folders no longer grant file access (knownRoots changes in place: fsops holds it). Returns them. */
function forgetRoots(repoPath, wts) {
  const roots = new Set([repoPath, ...(rootsByRepo.get(repoPath) || []), ...wts.map(w => w.path)]);
  rootsByRepo.delete(repoPath);
  baseCache.delete(repoPath);
  stopWorktreeWatch(repoPath);
  for (const w of roots) { knownRoots.delete(w); statusCache.delete(w); }
  return roots;
}

/** A worktree is gone: its folder no longer grants file access, and its saved layout, base and place in the order go. */
function forgetWorktree(repoPath, p) {
  knownRoots.delete(p);
  state.update(d => {
    delete d.worktrees[p];
    if (d.layouts) delete d.layouts[p];
    const rec = d.repos.find(x => x.path === repoPath);
    if (rec && rec.worktreeOrder) rec.worktreeOrder = rec.worktreeOrder.filter(x => x !== p);
  });
}

function rootOf(p) {
  const r = realpath(p);
  if (knownRoots.has(r)) return r;
  throw new Error('Not a worktree SkiffCode knows about');
}

/** A session id from a page ends up in file paths (sockets, logs, status files): only ids of real sessions. */
function sessionId(id) {
  if (typeof id !== 'string' || !state.session(id)) throw new Error('No such session');
  return id;
}

function repoForWorktree(wt) {
  return state.repos.find(r => r.path === wt || knownRootsOf(r).has(wt));
}
function knownRootsOf(r) {
  return rootsByRepo.get(r.path) || new Set();
}

async function worktreeStatus(p, maxAge = 5000) {
  const c = statusCache.get(p) || {};
  if (c.value && Date.now() - c.at < maxAge) return c.value;
  if (c.pending) return c.pending;
  c.pending = (async () => {
    if (!isGitDir(p)) return { notGit: true, files: 0, dirty: 0, insertions: 0, deletions: 0, ahead: 0, behind: 0 };
    const repo = repoForWorktree(p);
    let preferred = state.worktreeMeta(p).base;
    if (!preferred && repo) {
      if (!baseCache.has(repo.path)) baseCache.set(repo.path, git.defaultBase(repo.path));
      preferred = await baseCache.get(repo.path);
    }
    const wts = repo ? await git.listWorktrees(repo.path).catch(() => []) : [];
    const wt = wts.find(w => w.path === p);
    const base = await git.compareBase(p, wt && wt.branch, preferred);
    return git.branchStatus(p, base);
  })();
  statusCache.set(p, c);
  try {
    c.value = await c.pending;
    c.at = Date.now();
    return c.value;
  } finally {
    c.pending = undefined;
  }
}

/** Refs a worktree's branch may have landed in: the base its status compares to, and that base's local/origin twin. */
async function mergeCandidates(repo, p, branch) {
  if (!baseCache.has(repo)) baseCache.set(repo, git.defaultBase(repo));
  const upstream = (await git.git(repo, ['for-each-ref', '--format=%(upstream)', `refs/heads/${branch}`]).catch(() => '')).trim();
  // A branch's own upstream says nothing about whether it was merged
  const pick = async base => {
    const out = [];
    for (const b of [base, base.startsWith('origin/') ? base.slice(7) : `origin/${base}`]) {
      if (b === 'HEAD' || b.startsWith('-') || (await git.isSameBranch(repo, b, branch))) continue;
      if (upstream && (await git.git(repo, ['rev-parse', '--symbolic-full-name', b]).catch(() => '')).trim() === upstream) continue;
      out.push(b);
    }
    return out;
  };
  const stored = state.worktreeMeta(p).base;
  const out = stored ? await pick(stored) : [];
  // A worktree made from a remote branch has that branch as its base: look at the repo's default base too
  return out.length ? out : pick(await baseCache.get(repo));
}

// A deleted branch has no reflog: server.log keeps the way back after the page's toast is gone
function logBranchDeleted(repo, branch, sha, how) {
  console.log(`skiffcode: deleted branch ${branch} in ${repo} (was ${sha || 'unknown'}, ${how})`);
}

const gitTimers = new Map();
function gitChanged(root) {
  statusCache.delete(root);
  if (gitTimers.has(root)) return;
  gitTimers.set(root, setTimeout(() => {
    gitTimers.delete(root);
    broadcast('git.changed', { root });
  }, 250));
}

/** Watch each opened worktree's git dir (HEAD, index) so commits/stages refresh the views. */
const gitWatchers = new Map(); // root -> FSWatcher, or the pending start attempt (a Promise)
async function watchGit(root) {
  // A call during a pending attempt waits for it: if that attempt ran before `git init` and fails, this call must retry.
  for (let cur = gitWatchers.get(root); cur; cur = gitWatchers.get(root)) {
    if (!(cur instanceof Promise)) return;
    await cur;
  }
  const attempt = (async () => {
    try {
      const dir = await git.gitDir(root);
      const w = fs.watch(dir, { persistent: false }, (_e, f) => {
        if (f && /^(index|HEAD|ORIG_HEAD|FETCH_HEAD|MERGE_HEAD)$/.test(String(f))) gitChanged(root);
      });
      w.on('error', () => {});
      gitWatchers.set(root, w);
    } catch {
      gitWatchers.delete(root); // not a repo yet: a later `git init` must be able to start the watch
    }
  })();
  gitWatchers.set(root, attempt);
  await attempt;
}

/**
 * Tell the pages when worktrees come or go outside SkiffCode (`git worktree add/remove` in a shell).
 * Git keeps one folder per linked worktree in <common dir>/worktrees, and removes that folder with the last one:
 * watch the common dir for it and re-arm the inner watch whenever it appears or disappears.
 */
const worktreeWatchers = new Map(); // repo path -> { outer, inner, timer }
async function watchWorktrees(repoPath) {
  if (worktreeWatchers.has(repoPath)) return;
  const entry = { outer: null, inner: null, timer: null };
  worktreeWatchers.set(repoPath, entry);
  const fire = () => {
    if (entry.timer) return;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (worktreeWatchers.get(repoPath) === entry) broadcast('worktrees.changed', { repo: repoPath });
    }, 250);
  };
  try {
    const common = (await git.git(repoPath, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
    if (worktreeWatchers.get(repoPath) !== entry) return; // the repo was removed meanwhile
    const dir = path.join(common, 'worktrees');
    const arm = () => {
      if (entry.inner) entry.inner.close();
      entry.inner = null;
      try {
        entry.inner = fs.watch(dir, { persistent: false }, fire);
        entry.inner.on('error', () => {});
      } catch { /* no linked worktrees: the outer watch sees the folder appear */ }
    };
    entry.outer = fs.watch(common, { persistent: false }, (_e, f) => {
      if (f && String(f) !== 'worktrees') return;
      arm();
      fire();
    });
    entry.outer.on('error', () => {});
    arm();
  } catch {
    if (worktreeWatchers.get(repoPath) === entry) worktreeWatchers.delete(repoPath); // not a repo (yet): a later `git init` retries
  }
}
function stopWorktreeWatch(repoPath) {
  const entry = worktreeWatchers.get(repoPath);
  if (!entry) return;
  worktreeWatchers.delete(repoPath);
  if (entry.timer) clearTimeout(entry.timer);
  if (entry.outer) entry.outer.close();
  if (entry.inner) entry.inner.close();
}
for (const r of state.repos) if (r.kind !== 'folder') void watchWorktrees(r.path);

function worktreeTarget(repo, branch) {
  const s = settings();
  const leaf = git.sanitizeForPath(branch);
  const dir = (s.worktreesDir || '').trim().replace(/^~(?=\/|$)/, os.homedir());
  return dir ? path.join(dir, repo.name, leaf) : path.join(path.dirname(repo.path), `${repo.name}.worktrees`, leaf);
}

function copyIntoWorktree(repoPath, target) {
  for (const rel of settings().copyToWorktree || []) {
    const src = path.join(repoPath, rel);
    const dst = path.join(target, rel);
    try {
      if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.cpSync(src, dst, { recursive: true });
    } catch { /* skip */ }
  }
}

/** Claude conversation id -> SkiffCode sessions holding it. Usually one, but nothing stops two from following the same id. */
function claudeHolders() {
  const out = new Map();
  for (const s of state.sessions) {
    if (s.kind !== 'claude' || typeof s.claudeId !== 'string') continue;
    const id = s.claudeId.toLowerCase();
    out.set(id, [...(out.get(id) || []), s]);
  }
  return out;
}
// A conversation written to this recently may be in use by a Claude we can't see: don't delete it.
const ACTIVE_MS = 120e3;

/**
 * Why a conversation can't be deleted now ('running' here, 'live' elsewhere, recently 'active'), or null.
 * stopped: ids whose SkiffCode sessions were just stopped (live is then a liveConversations Map). force skips 'live' and 'active'.
 */
function conversationBlock(id, { live, holders, activeAt, stopped, force }) {
  if ((holders.get(id) || []).some(s => sessions.stateOf(s.id) !== 'ended')) return 'running';
  if (force) return null;
  // we just ended its writer: a fresh write or registry entry was ours, but an alive pid means a Claude still runs it
  const ours = !!stopped && stopped.has(id);
  if (live.has(id) && !(ours && live.get(id) === false)) return 'live'; // Claude runs it outside SkiffCode
  if (!ours && Date.now() - activeAt < ACTIVE_MS) return 'active';
  return null;
}

/** Only folders SkiffCode knows (repos, their worktrees): never arbitrary paths. */
function knownFolders(folders) {
  return (folders || []).map(f => realpath(f)).filter(f => f && (knownRoots.has(f) || state.repo(f)));
}

const graphemes = new Intl.Segmenter();
function cleanLook(icon, color) {
  const ic = typeof icon === 'string' ? icon.trim() : '';
  // two emoji at most, counted as the eye sees them (a family or a flag is one), like the customize dialog
  const okIcon = /^i:[a-z][a-zA-Z0-9]{0,20}$/.test(ic) || (ic && [...graphemes.segment(ic)].length <= 2 && !/[<>&"'\\]/.test(ic));
  return { icon: okIcon ? ic : undefined, color: /^#[0-9a-fA-F]{6}$/.test(color || '') ? color.toLowerCase() : undefined };
}

async function addRepo(dir) {
  const real = realpath(dir);
  let st;
  try { st = fs.statSync(real); } catch { throw new Error(`Folder not found: ${dir}`); }
  if (!st.isDirectory()) throw new Error(`Not a folder: ${dir}`);
  const gitRoot = await git.resolveRepoRoot(real).then(realpath, () => null);
  // Inside a git repo: add the repo. Anywhere else: add the folder itself (no git features).
  const root = gitRoot || real;
  if (!gitRoot && (root === '/' || root === os.homedir())) throw new Error(`Pick a project folder, not ${root}`);
  if (!state.repo(root)) state.update(d => void d.repos.push({ path: root, name: path.basename(root).replace(/\.git$/, ''), addedAt: Date.now(), ...(gitRoot ? {} : { kind: 'folder' }) }));
  if (gitRoot) await watchWorktrees(root);
  await worktreesOf(state.repo(root)).catch(() => []);
  return state.repo(root);
}

// ------------------------------------------------------------------ API

const MAX_LAYOUT = 256 * 1024;

function moveItems(d, items, target) {
  for (const it of items) {
    if (it.kind === 'repo') {
      const i = d.repos.findIndex(r => r.path === it.path);
      if (i < 0) continue;
      const [r] = d.repos.splice(i, 1);
      if (target && target.kind === 'repo' && target.path !== r.path) {
        const t = d.repos.find(x => x.path === target.path);
        r.group = t ? t.group : undefined;
        const j = d.repos.findIndex(x => x.path === target.path);
        d.repos.splice(target.after ? j + 1 : j, 0, r);
      } else if (target && target.kind === 'group') {
        r.group = target.id;
        d.repos.push(r);
      } else if (!target) {
        r.group = undefined;
        d.repos.push(r);
      } else d.repos.splice(i, 0, r);
    } else if (it.kind === 'group') {
      const i = d.groups.findIndex(g => g.id === it.id);
      if (i < 0) continue;
      const [g] = d.groups.splice(i, 1);
      if (target && target.kind === 'group' && target.id !== g.id) {
        const j = d.groups.findIndex(x => x.id === target.id);
        d.groups.splice(target.after ? j + 1 : j, 0, g);
      } else d.groups.push(g);
    }
  }
}

/** A URL that reaches this server: any loopback name on our port (other local ports are dev servers, fine to frame). */
function isSelf(u) {
  const h = u.hostname.toLowerCase().replace(/\.$/, '');
  const loopback = h === 'localhost' || h === '0.0.0.0' || h === '[::]' || h === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(h) || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(h);
  return loopback && Number(u.port || (u.protocol === 'https:' ? 443 : 80)) === PORT;
}

const api = {
  async hello(_p, client) {
    client.hello = true;
    await refreshRoots();
    return { version: VERSION, home: os.homedir(), dataDir: HOME, user: os.userInfo().username, ...snapshot(), layouts: state.data.layouts || {} };
  },

  // repos & groups
  async 'repos.add'({ path: p }) { return addRepo(p); },
  async 'repos.remove'({ path: p }) {
    const wts = await git.listWorktrees(p).catch(() => []);
    for (const s of state.sessions.filter(s => s.repoPath === p)) await sessions.forget(s.id);
    const roots = forgetRoots(p, wts);
    state.update(d => {
      d.repos = d.repos.filter(r => r.path !== p);
      for (const w of roots) { delete d.worktrees[w]; if (d.layouts) delete d.layouts[w]; }
    });
  },
  async 'repos.deleteInfo'({ path: p }) {
    const repo = state.repo(p);
    if (!repo) throw new Error('Unknown repository');
    const wts = await git.listWorktrees(p).catch(() => []);
    const linked = wts.filter(w => !w.isMain && fs.existsSync(w.path) && !within(p, w.path));
    const unpushed = await git.git(p, ['log', '--branches', '--not', '--remotes', '--oneline']).then(o => o.split('\n').filter(Boolean).length).catch(() => 0);
    return { name: repo.name, path: p, safe: safeToDelete(p), linked: linked.map(w => ({ path: w.path, branch: w.branch })), sessions: state.sessions.filter(s => s.repoPath === p).length, unpushed };
  },
  async 'repos.delete'({ path: p, confirm }) {
    const repo = state.repo(p);
    if (!repo) throw new Error('Unknown repository');
    if (confirm !== repo.name) throw new Error('Type the repository name to confirm');
    if (!safeToDelete(p)) throw new Error(`SkiffCode won’t delete ${p}`);
    const wts = await git.listWorktrees(p).catch(() => []);
    for (const s of state.sessions.filter(s => s.repoPath === p)) await sessions.forget(s.id);
    for (const w of wts) if (!w.isMain && !within(p, w.path) && safeToDelete(w.path)) fs.rmSync(w.path, { recursive: true, force: true });
    fs.rmSync(p, { recursive: true, force: true });
    const roots = forgetRoots(p, wts);
    state.update(d => {
      d.repos = d.repos.filter(r => r.path !== p);
      for (const w of roots) { delete d.worktrees[w]; if (d.layouts) delete d.layouts[w]; }
    });
  },
  'repos.move'({ items, target }) { state.update(d => moveItems(d, items, target)); },
  'repos.nudge'({ path: p, dir }) {
    state.update(d => {
      const r = d.repos.find(x => x.path === p);
      if (!r) return;
      const peers = d.repos.filter(x => (x.group || undefined) === (r.group || undefined));
      const other = peers[peers.indexOf(r) + dir];
      if (!other) return;
      const a = d.repos.indexOf(r), b = d.repos.indexOf(other);
      d.repos[a] = other;
      d.repos[b] = r;
    });
  },
  /** Your own icon (built-in "i:<name>" or an emoji) and text color for a repo / folder or group. */
  'repos.customize'({ path: p, icon, color }) {
    const v = cleanLook(icon, color);
    state.update(d => { const r = d.repos.find(x => x.path === p); if (r) { r.icon = v.icon; r.color = v.color; } });
  },
  'groups.customize'({ id, icon, color }) {
    const v = cleanLook(icon, color);
    state.update(d => { const g = d.groups.find(x => x.id === id); if (g) { g.icon = v.icon; g.color = v.color; } });
  },
  // alert sounds
  'sounds.list'() { return sounds.list(); },
  'sounds.upload'({ name, data }) { const r = sounds.save(name, data); broadcast('sounds.changed', sounds.list()); return r; },
  'sounds.remove'({ id }) {
    sounds.remove(id);
    // anything that used it goes back to its default
    state.update(d => { const st = d.prefs.settings || {}; for (const k of Object.keys(st.sounds || {})) if (st.sounds[k] === id) st.sounds[k] = SOUND_DEFAULTS[k]; });
    broadcast('sounds.changed', sounds.list());
  },
  'repos.setGroup'({ path: p, group }) { state.update(d => { const r = d.repos.find(x => x.path === p); if (r) r.group = group || undefined; }); },
  'groups.create'({ name, repo }) {
    const id = crypto.randomUUID();
    state.update(d => {
      d.groups.push({ id, name });
      if (repo) { const r = d.repos.find(x => x.path === repo); if (r) r.group = id; }
    });
    return { id };
  },
  'groups.rename'({ id, name }) { state.update(d => { const g = d.groups.find(x => x.id === id); if (g) g.name = name; }); },
  'groups.delete'({ id }) {
    state.update(d => {
      d.groups = d.groups.filter(g => g.id !== id);
      for (const r of d.repos) if (r.group === id) r.group = undefined;
    });
  },
  'prefs.collapse'({ key, collapsed }) { state.update(d => { d.prefs.collapsed = { ...(d.prefs.collapsed || {}), [key]: collapsed || undefined }; }); },
  'prefs.mute'({ muted }) { state.update(d => { d.prefs.muted = !!muted; }); },
  'prefs.askedNotify'() { state.update(d => { d.prefs.askedNotify = true; }); },
  'settings.set'({ values }) { state.update(d => { d.prefs.settings = { ...(d.prefs.settings || {}), ...values }; }); return settings(); },

  // worktrees
  async 'worktrees.list'({ repo }) {
    const r = state.repo(repo);
    if (!r) throw new Error('Unknown repository');
    if (!fs.existsSync(r.path)) return { missing: true, worktrees: [] };
    const wts = inUserOrder(r, await worktreesOf(r));
    return { worktrees: wts.map(w => ({ ...w, base: state.worktreeMeta(w.path).base })) };
  },
  /** Reorder linked worktrees: put `path` before `target`, or after it when `after` is set. */
  async 'worktrees.move'({ repo, path: p, target, after }) {
    const r = state.repo(repo);
    if (!r) throw new Error('Unknown repository');
    const wts = await worktreesOf(r);
    const find = x => wts.find(w => w.path === x);
    for (const x of [p, target]) {
      if (!find(x)) throw new Error('Unknown worktree');
      if (find(x).isMain) throw new Error('The main checkout stays first');
    }
    if (p === target) return;
    const order = inUserOrder(r, wts).filter(w => !w.isMain).map(w => w.path).filter(x => x !== p);
    order.splice(order.indexOf(target) + (after ? 1 : 0), 0, p);
    state.update(d => { d.repos.find(x => x.path === r.path).worktreeOrder = order; });
    broadcast('worktrees.changed', { repo: r.path });
  },
  async 'worktrees.status'({ path: p, fresh }) { return worktreeStatus(rootOf(p), fresh ? 0 : 5000); },
  async 'worktrees.branches'({ repo }) {
    const [branches, wts, refs, def, remoteNames] = await Promise.all([
      git.localBranches(repo), git.listWorktrees(repo), git.baseRefs(repo).catch(() => []), git.defaultBase(repo), git.remoteNames(repo),
    ]);
    const out = new Set(wts.map(w => w.branch).filter(Boolean));
    const local = new Set(branches);
    // remote branches you don't have locally yet (checked out as a new tracking branch)
    const remoteOnly = refs.filter(r => remoteNames.some(n => r.startsWith(n + '/')) && !local.has(r.slice(r.indexOf('/') + 1)));
    return { free: branches.filter(b => !out.has(b)), checkedOut: [...out], all: branches, remoteOnly, refs: [def, ...refs.filter(r => r !== def)], defaultBase: def };
  },
  async 'worktrees.checkName'({ repo, branch }) {
    const r = state.repo(repo);
    const s = (branch || '').trim();
    if (!s) return { error: 'Enter a branch name' };
    if ((await git.localBranches(repo)).includes(s)) return { error: 'That branch already exists — pick it under “existing branch”' };
    if (!(await git.isValidBranchName(repo, s))) return { error: 'Not a valid branch name' };
    const target = worktreeTarget(r, s);
    if (fs.existsSync(target)) return { error: `Folder already exists: ${target}` };
    return { target };
  },
  async 'worktrees.create'({ repo, newBranch, base, branch, track, startClaude, cols, rows, sessionName, prompt }) {
    const r = state.repo(repo);
    if (!r) throw new Error('Unknown repository');
    const name = (newBranch || branch || '').trim();
    const target = worktreeTarget(r, name);
    if (fs.existsSync(target)) throw new Error(`Folder already exists: ${target}`);
    await git.addWorktree(r.path, target, newBranch ? { newBranch: name, base, track } : { branch: name });
    const real = realpath(target);
    knownRoots.add(real);
    await worktreesOf(r).catch(() => []);
    state.update(d => { d.worktrees[real] = { base: newBranch ? base : undefined }; });
    copyIntoWorktree(r.path, real);
    const s = settings();
    if (s.setupCommand && s.setupCommand.trim()) {
      const sh = await sessions.create({ kind: 'shell', repoPath: r.path, worktreePath: real, branch: name, name: 'setup', cols, rows });
      setTimeout(async () => {
        try {
          const c = await new PtyClient(sessions.sock(sh.id)).connect();
          c.write(s.setupCommand.trim() + '\r');
          setTimeout(() => c.close(), 200);
        } catch { /* ignore */ }
      }, 600);
    }
    let session;
    if (startClaude === undefined ? s.startClaudeOnCreate : startClaude) session = await sessions.create({ kind: 'claude', repoPath: r.path, worktreePath: real, branch: name, cols, rows, name: sessionName, prompt });
    broadcast('worktrees.changed', { repo: r.path });
    return { path: real, branch: name, session: session && session.id };
  },
  async 'worktrees.removeInfo'({ repo, path: p }) {
    const wts = await git.listWorktrees(repo);
    const w = wts.find(x => x.path === p);
    if (!w) throw new Error('Unknown worktree');
    const st = w.prunable ? null : await worktreeStatus(p, 0).catch(() => null);
    return {
      branch: w.branch, isMain: w.isMain, locked: w.locked, prunable: w.prunable,
      dirty: st ? st.dirty : 0,
      unpushed: w.branch ? await git.unpushedCount(repo, w.branch) : 0,
      merged: w.branch ? await git.mergedInto(repo, w.branch, await mergeCandidates(repo, p, w.branch)).catch(() => null) : null,
      sessions: state.sessionsIn(p).length,
    };
  },
  async 'worktrees.remove'({ repo, path: p, deleteBranch, forceBranch }) {
    const wts = await git.listWorktrees(repo);
    const w = wts.find(x => x.path === p);
    if (!w) throw new Error('Unknown worktree');
    if (w.isMain) throw new Error('That’s the main checkout — remove or delete the repository instead');
    // Read before removing: the worktree's recorded base goes with it
    const candidates = deleteBranch && w.branch ? await mergeCandidates(repo, p, w.branch) : [];
    await sessions.stopAllIn(p);
    if (w.prunable || !fs.existsSync(p)) {
      await git.pruneWorktrees(repo);
    } else {
      try {
        await git.removeWorktree(repo, p, w.locked ? 2 : 1); // you confirmed in the dialog
      } catch {
        await git.removeWorktree(repo, p, 2).catch(() => undefined);
        if (safeToDelete(p)) fs.rmSync(p, { recursive: true, force: true });
        await git.pruneWorktrees(repo);
      }
    }
    if (fs.existsSync(p) && safeToDelete(p)) fs.rmSync(p, { recursive: true, force: true });
    forgetWorktree(repo, p);
    let branchResult = 'kept';
    let branchError;
    let merged;
    let sha;
    if (deleteBranch && w.branch) {
      // A deleted branch has no reflog: the page offers this sha to restore it
      sha = (await git.git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${w.branch}`]).catch(() => '')).trim() || undefined;
      try {
        await git.deleteBranch(repo, w.branch, !!forceBranch);
        branchResult = 'deleted';
        logBranchDeleted(repo, w.branch, sha, forceBranch ? 'forced' : 'merged');
      } catch (e) {
        if (/not fully merged/i.test(e.message)) {
          // git -d misses squash, rebase and remote-only merges; checked here, never taken from the page
          merged = await git.mergedInto(repo, w.branch, candidates).catch(() => null);
          if (merged) {
            try {
              await git.deleteBranch(repo, w.branch, true);
              branchResult = 'deleted';
              logBranchDeleted(repo, w.branch, sha, `${merged.how} into ${merged.base}`);
            } catch (e2) { branchResult = 'error'; branchError = e2.message; }
          } else branchResult = 'unmerged';
        } else { branchResult = 'error'; branchError = e.message; }
      }
    }
    broadcast('worktrees.changed', { repo });
    return { branch: branchResult, branchName: w.branch, branchError, merged: merged || undefined, sha };
  },
  async 'branches.delete'({ repo, branch, force }) {
    const sha = (await git.git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).catch(() => '')).trim();
    await git.deleteBranch(repo, branch, !!force);
    logBranchDeleted(repo, branch, sha, force ? 'forced' : 'merged');
    broadcast('worktrees.changed', { repo });
  },

  // sessions & terminals
  async 'sessions.create'({ kind, worktreePath, name, cols, rows, resumeClaudeId }) {
    const root = rootOf(worktreePath);
    const repo = repoForWorktree(root);
    const wts = repo ? await git.listWorktrees(repo.path).catch(() => []) : [];
    const wt = wts.find(w => w.path === root);
    const s = await sessions.create({ kind, repoPath: repo ? repo.path : root, worktreePath: root, branch: wt && wt.branch, name, cols, rows, resumeClaudeId });
    return s;
  },
  /** Folder browser for "Add repository": sub-folders of a folder, git repos marked. */
  async 'folders.browse'({ path: p }) {
    const home = os.homedir();
    let dir = String(p || '').trim().replace(/^~(?=\/|$)/, home) || home;
    dir = path.resolve(dir);
    let st;
    try { st = fs.statSync(dir); } catch { throw new Error(`Folder not found: ${dir}`); }
    if (!st.isDirectory()) dir = path.dirname(dir);
    const added = new Set(state.repos.map(r => r.path));
    let names = [];
    try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { throw new Error(`Can't open ${dir}: ${e.code || e.message}`); }
    const entries = names
      .filter(d => d.isDirectory() || (d.isSymbolicLink() && (() => { try { return fs.statSync(path.join(dir, d.name)).isDirectory(); } catch { return false; } })()))
      .filter(d => d.name !== '.git' && d.name !== 'node_modules')
      .slice(0, 3000)
      .map(d => {
        const full = path.join(dir, d.name);
        return { name: d.name, path: full, hidden: d.name.startsWith('.'), git: isGitDir(full), added: added.has(full) };
      })
      .sort((a, b) => Number(b.git) - Number(a.git) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    const root = await git.resolveRepoRoot(dir).catch(() => null);
    return { path: dir, parent: dir === '/' ? null : path.dirname(dir), home, repoRoot: root, added: root ? added.has(root) : false, entries };
  },
  /** New sub-folder (one level) for the "Add repository" browser. */
  'folders.create'({ parent, name }) {
    const dir = path.resolve(String(parent || '').trim().replace(/^~(?=\/|$)/, os.homedir()));
    let st;
    try { st = fs.statSync(dir); } catch { throw new Error(`Folder not found: ${dir}`); }
    if (!st.isDirectory()) throw new Error(`Folder not found: ${dir}`);
    const n = String(name ?? '').trim();
    if (!n) throw new Error('Enter a folder name');
    if (n === '.' || n === '..' || /[/\\\0]/.test(n)) throw new Error('A folder name can’t be . or .. or contain / or \\');
    if (Buffer.byteLength(n) > 255) throw new Error('That name is too long');
    const target = path.join(dir, n);
    try { fs.mkdirSync(target); } catch (e) {
      if (e.code === 'EEXIST') throw new Error(`${n} already exists`);
      throw new Error(`Can't create ${n}: ${e.code || e.message}`);
    }
    return { path: target };
  },
  /** Claude conversations for this worktree that exist on disk (started anywhere), newest first. */
  'claude.history'({ worktreePath }) {
    const root = rootOf(worktreePath);
    const tracked = new Map(state.sessions.filter(s => s.kind === 'claude' && s.claudeId).map(s => [s.claudeId, s.id]));
    return history.listConversations(root, claudeDirs(), tracked);
  },
  /** Delete a session completely: stop it, remove it here, and delete Claude's saved conversation. */
  async 'sessions.purge'({ id }) {
    const s = state.session(id);
    if (!s) throw new Error('No such session');
    const folder = s.worktreePath;
    const cid = s.kind === 'claude' ? s.claudeId : null;
    await sessions.forget(id);
    if (!cid) return { deleted: [] };
    return { deleted: history.deleteConversation(claudeDirs(), folder, cid) };
  },
  /** Delete a past conversation from the Resume list (and its session here, if it has one). */
  async 'claude.deleteConversation'({ worktreePath, id }) {
    const root = rootOf(worktreePath);
    const open = state.sessions.find(x => x.kind === 'claude' && x.claudeId === id);
    if (open) await sessions.forget(open.id);
    return { deleted: history.deleteConversation(claudeDirs(), root, id) };
  },
  /** How many saved Claude conversations these folders have (for the "also delete" checkbox). */
  'claude.countConversations'({ folders }) {
    return knownFolders(folders).reduce((n, f) => n + history.listConversations(f, claudeDirs(), new Map(), Infinity).length, 0);
  },
  /** Delete every saved Claude conversation of these folders (a worktree or repo you're removing). */
  async 'claude.purgeFolders'({ folders }) {
    const dirs = claudeDirs();
    const known = knownFolders(folders);
    const ids = new Set();
    for (const f of known) {
      for (const s of state.sessions.filter(x => x.worktreePath === f && x.kind === 'claude')) await sessions.forget(s.id);
      for (const c of history.listConversations(f, dirs, new Map(), Infinity)) ids.add(c.id);
    }
    if (!ids.size) return { deleted: 0 };
    const failed = history.deleteConversations(dirs, [...ids], known).find(r => r.error);
    if (failed) throw new Error(failed.error);
    return { deleted: ids.size };
  },
  /** Every Claude conversation on disk, from any folder: where it belongs here, its SkiffCode sessions, whether it runs. */
  async 'claude.allConversations'() {
    const live = history.liveConversationIds(claudeDirs());
    const holders = claudeHolders();
    const roots = [...knownRoots];
    const conversations = (await history.listAllConversations(claudeDirs())).map(c => {
      const abs = !!c.cwd && path.isAbsolute(c.cwd);
      const real = abs ? realpath(c.cwd) : null;
      // a subfolder belongs to its worktree; the deepest one wins when worktrees nest
      const wt = real ? roots.filter(r => within(r, real)).sort((x, y) => y.length - x.length)[0] || null : null;
      const repo = wt && repoForWorktree(wt);
      const held = (holders.get(c.id) || []).map(s => s.id);
      const block = conversationBlock(c.id, { live, holders, activeAt: c.activeAt });
      return { ...c, folderExists: abs && fs.existsSync(c.cwd), worktreePath: wt, atRoot: !!wt && wt === real, repoPath: repo ? repo.path : null, sessions: held, live: live.has(c.id) || held.some(id => sessions.stateOf(id) !== 'ended'), block };
    });
    return { conversations, now: Date.now() };
  },
  /**
   * Delete several conversations. Refused, per id, while Claude runs it (here or elsewhere) or wrote to it in the last two minutes.
   * stop: ids (from ids) whose SkiffCode sessions are stopped first. force: ids (from ids) deleted even when Claude may run them
   * outside SkiffCode. Per id, so a row that became busy after the user confirmed is still refused.
   */
  async 'claude.deleteConversations'({ ids, stop, force } = {}) {
    const isIds = v => Array.isArray(v) && v.every(id => typeof id === 'string' && id.length === 36 && history.UUID.test(id));
    if (!isIds(ids) || ids.length < 1 || ids.length > 100) throw new Error('Pick 1 to 100 conversations');
    const want = [...new Set(ids.map(id => id.toLowerCase()))];
    const subset = (v, name) => {
      if (v === undefined) return new Set();
      if (!isIds(v)) throw new Error(`${name} must list conversation IDs`);
      const out = new Set(v.map(id => id.toLowerCase()));
      if (![...out].every(id => want.includes(id))) throw new Error(`${name} may only list conversations being deleted`);
      return out;
    };
    const stopIds = subset(stop, 'stop');
    const forceIds = subset(force, 'force');
    const dirs = claudeDirs();
    const results = new Map();
    const stopped = new Set();
    const forced = [];
    let stoppedSessions = 0;
    let deleted = 0;
    try {
      const running = claudeHolders();
      for (const id of want) {
        if (!stopIds.has(id)) continue;
        for (const s of running.get(id) || []) {
          if (sessions.stateOf(s.id) === 'ended') continue;
          stopped.add(id);
          await sessions.stop(s.id);
          stoppedSessions++;
        }
      }
      // check and delete with no await in between, so nothing (a resume, an adopt) can start one of them meanwhile
      const live = history.liveConversations(dirs);
      const holders = claudeHolders();
      const queued = [];
      for (const id of want) {
        try {
          const fp = history.conversationFootprint(dirs, id);
          const check = { live, holders, activeAt: fp.activeAt, stopped };
          const reason = conversationBlock(id, { ...check, force: forceIds.has(id) });
          if (reason) results.set(id, { id, ok: false, reason });
          else {
            results.set(id, { id, ok: true, freed: fp.bytes });
            queued.push(id);
            if (conversationBlock(id, check)) forced.push(id);
          }
        } catch (e) {
          results.set(id, { id, ok: false, reason: e.message });
        }
      }
      if (queued.length) for (const r of history.deleteConversations(dirs, queued)) if (r.error) results.set(r.id, { id: r.id, ok: false, reason: r.error });
      deleted = queued.filter(id => results.get(id).ok).length;
      // only now drop their (ended) sessions: a refused or failed delete keeps its session
      for (const id of queued) {
        if (!results.get(id).ok) continue;
        for (const s of holders.get(id) || []) await sessions.forget(s.id).catch(() => {});
      }
      return { results: want.map(id => results.get(id)) };
    } finally {
      // deleted transcripts can't be recovered: server.log keeps what was stopped or forced, also when a stop failed
      const okForced = forced.filter(id => (results.get(id) || {}).ok);
      if (stopIds.size || forceIds.size) console.log(`skiffcode: delete conversations: ${want.length} asked, ${deleted} deleted, ${stoppedSessions} sessions stopped (${[...stopped].join(', ') || 'none'}), ${okForced.length} forced (${okForced.join(', ') || 'none'})`);
    }
  },
  /** Pick up an existing Claude conversation (pasted ID or `claude --resume …` line) as a SkiffCode session. */
  async 'sessions.adopt'({ worktreePath, conversation, name, cols, rows }) {
    const id = history.parseConversationId(conversation);
    if (!id) throw new Error('Paste a conversation ID or the `claude --resume …` line Claude printed when it exited');
    const existing = state.sessions.find(s => s.kind === 'claude' && s.claudeId === id);
    if (existing) {
      if (sessions.stateOf(existing.id) === 'ended') await sessions.resume(existing.id, cols, rows);
      return sessions.list().find(s => s.id === existing.id);
    }
    const root = rootOf(worktreePath);
    const found = api['claude.history']({ worktreePath: root }).find(c => c.id === id);
    const label = found && (found.title || found.first);
    const short = label ? (label.length > 40 ? `${label.slice(0, 38).trimEnd()}…` : label) : '';
    return api['sessions.create']({ kind: 'claude', worktreePath: root, name: name || short || undefined, cols, rows, resumeClaudeId: id });
  },
  async 'sessions.resume'({ id, cols, rows }) { return sessions.resume(sessionId(id), cols, rows); },
  async 'sessions.stop'({ id }) { await sessions.stop(sessionId(id)); },
  /** Restart a Claude session so the conversation continues in a fresh Claude (after an update, say). A busy one waits until it is free: { queued: true }. */
  async 'sessions.restart'({ id, cols, rows, now }) { return sessions.restartWhenFree(sessionId(id), cols, rows, { now: !!now }); },
  /** Restart every running Claude session that is free now; the others restart when they are. Returns { restarted, waiting, failed, waitingSessions: [{ id, name, reason }] }. */
  async 'sessions.restartAll'({ cols, rows } = {}) { return sessions.restartAll(cols, rows); },
  async 'sessions.forget'({ id }) { await sessions.forget(sessionId(id)); },
  /** Dismiss the links among these sessions (the Working together panel's group). */
  async 'links.dismiss'({ ids }) {
    if (!Array.isArray(ids) || !ids.every(i => typeof i === 'string')) throw new Error('ids must be a list of session ids');
    state.update(d => { d.links = (d.links || []).filter(l => !(ids.includes(l.a) && ids.includes(l.b))); });
  },
  async 'sessions.rename'({ id, name }) { await sessions.rename(sessionId(id), name); },
  'sessions.setUnread'({ id, unread }) { sessions.setUnread(sessionId(id), unread); },
  /** Reorder sessions within one worktree: put `id` before `target`, or after it when `after` is set. */
  'sessions.move'({ id, target, after }) {
    const a = state.session(sessionId(id)), b = state.session(sessionId(target));
    if (a === b || a.worktreePath !== b.worktreePath) return;
    state.update(d => {
      d.sessions.splice(d.sessions.indexOf(a), 1);
      d.sessions.splice(d.sessions.indexOf(b) + (after ? 1 : 0), 0, a);
    });
  },
  view(info, client) { sessions.setViewing(client.id, info); },
  /** Memory: the SkiffCode server, and each session's terminal + everything running in it (Claude, tools). */
  async 'system.memory'() {
    const out = await run('ps', ['-eo', 'pid=,ppid=,rss=']).catch(() => '');
    const kids = new Map();
    const rss = new Map();
    for (const line of out.split('\n')) {
      const [pid, ppid, kb] = line.trim().split(/\s+/).map(Number);
      if (!pid) continue;
      rss.set(pid, kb * 1024);
      if (!kids.has(ppid)) kids.set(ppid, []);
      kids.get(ppid).push(pid);
    }
    const tree = pid => {
      let total = 0;
      const stack = [pid];
      const seen = new Set();
      while (stack.length) {
        const p = stack.pop();
        if (seen.has(p)) continue;
        seen.add(p);
        total += rss.get(p) || 0;
        stack.push(...(kids.get(p) || []));
      }
      return total;
    };
    const per = {};
    for (const s of state.sessions) {
      const { host } = knownHostPids(sessions.sock(s.id));
      if (host && rss.has(host)) per[s.id] = tree(host);
    }
    return { server: process.memoryUsage().rss, sessions: per };
  },

  async 'term.open'({ id, cols, rows }, client) {
    sessionId(id);
    if (client.terms.has(id)) return { ok: true };
    const sock = sessions.sock(id);
    const c = await new PtyClient(sock).connect();
    client.terms.set(id, c);
    const idBuf = Buffer.from(id.padEnd(36).slice(0, 36), 'latin1');
    const send = (type, data) => client.conn.sendBinary(Buffer.concat([Buffer.from([type]), idBuf, data]));
    c.on('history', h => send(1, h));
    c.on('data', d => send(2, d));
    c.on('exit', code => send(3, Buffer.from(String(code))));
    c.on('close', () => client.terms.delete(id));
    if (cols && rows) c.resize(cols, rows);
    return { ok: true };
  },
  // Claude accounts: saved logins, one of them in the shared config folder
  /** Add account: a shell tab signs in to a private folder; the login is saved when it's done. The login in use is untouched. */
  async 'accounts.add'({ name, worktreePath }) {
    const root = rootOf(worktreePath);
    const repo = repoForWorktree(root);
    const clean = String(name || '').trim();
    const scratch = accounts.startSignIn(clean);
    // The folder goes in the command itself: it beats the user's shell rc and survives a resume.
    return sessions.create({ kind: 'shell', repoPath: repo ? repo.path : root, worktreePath: root, name: `sign in · ${clean}`, command: `CLAUDE_CONFIG_DIR=${shq(scratch)} ${claudeBin(settings().claudeCommand)} auth login` });
  },
  async 'accounts.use'({ id }) { await accounts.use(id); pushState(); checkLogin(); },
  'accounts.saveCurrent'({ name }) { const a = accounts.saveCurrent(name); pushState(); void refreshCurrentUsage(); return a; },
  'accounts.rename'({ id, name }) { accounts.rename(id, name); },
  'accounts.remove'({ id }) { accounts.remove(id); pushState(); },
  async 'accounts.refreshUsage'({ id }) {
    const u = await accounts.refreshUsage(id);
    broadcast('usage', accounts.usage);
    return u;
  },

  'term.history'({ id }) {
    return { data: sessions.history(sessionId(id)).toString('base64') };
  },
  'term.close'({ id }, client) {
    const c = client.terms.get(sessionId(id));
    if (c) c.close();
    client.terms.delete(id);
  },
  'term.resize'({ id, cols, rows }, client) {
    const c = client.terms.get(sessionId(id));
    if (c) c.resize(cols, rows);
  },

  // files
  async 'fs.list'({ root, dir }) { return fsops.list(rootOf(root), dir || ''); },
  async 'fs.read'({ root, path: p }) { return fsops.read(rootOf(root), p); },
  /**
   * Which of these paths (printed in a terminal) exist? Relative ones are taken from the worktree.
   * Returns, in order, { abs, type, root, rel } or null.
   */
  'paths.resolve'({ cwd, paths }) {
    const base = rootOf(cwd);
    return (paths || []).slice(0, 80).map(p => {
      if (typeof p !== 'string' || !p || p.length > 1024) return null;
      try {
        const abs = toLinuxPath(p, base);
        const st = fs.statSync(abs);
        if (!st.isFile() && !st.isDirectory()) return null;
        const root = knownRootOf(abs);
        return { abs, type: st.isDirectory() ? 'dir' : 'file', root, rel: root ? path.relative(root, abs).split(path.sep).join('/') : null };
      } catch {
        return null;
      }
    });
  },
  /** Show a file or folder in the system file manager. Any path is allowed, like fs.viewUrl: a terminal can print any path, and this opens a window but exposes no content. */
  async 'fs.reveal'({ cwd, path: p }) {
    if (typeof p !== 'string' || !p || p.length > 1024) throw new Error('Bad path');
    const abs = toLinuxPath(p, rootOf(cwd));
    let st;
    try { st = fs.statSync(abs); } catch { throw new Error(`Not found: ${p}`); }
    if (!st.isFile() && !st.isDirectory()) throw new Error(`Not found: ${p}`);
    await fsops.reveal(abs);
  },
  /** A /view URL for a file anywhere (you clicked its path): HTML, images, PDFs, text. */
  'fs.viewUrl'({ path: p }) {
    const abs = realpath(toLinuxPath(p));
    let st;
    try { st = fs.statSync(abs); } catch { throw new Error(`Not found: ${p}`); }
    if (!st.isFile()) throw new Error(`Not a file: ${p}`);
    return viewUrlFor(abs);
  },
  /** Where a worktree's files can be previewed (images, PDFs, HTML): /view/<key>/ */
  'fs.viewBase'({ root }) { return `/view/${viewKey(rootOf(root))}/`; },
  /** Can this web page be shown inside SkiffCode? Many sites forbid being framed (X-Frame-Options / CSP). */
  async 'web.check'({ url }) {
    let u;
    try { u = new URL(url); } catch { throw new Error('Not a web address'); }
    if (!/^https?:$/.test(u.protocol)) throw new Error('Only http and https addresses can be opened');
    const self = { frameable: false, reason: 'That’s SkiffCode itself.' };
    if (isSelf(u)) return self;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 5000);
    try {
      const r = await fetch(u, { method: 'GET', redirect: 'follow', signal: ctl.signal, headers: { 'User-Agent': 'Mozilla/5.0 (SkiffCode link check)' } });
      try { await r.body?.cancel(); } catch { /* fine */ }
      if (isSelf(new URL(r.url))) return self;
      const xfo = (r.headers.get('x-frame-options') || '').trim().toLowerCase();
      const fa = /frame-ancestors([^;]*)/i.exec(r.headers.get('content-security-policy') || '');
      const allowed = fa && fa[1].trim().split(/\s+/).some(v => v === '*' || /^(https?:\/\/)?(localhost|127\.0\.0\.1)(:|$)/.test(v) || v === 'http:');
      if (fa && !allowed) return { frameable: false, reason: 'This site doesn’t allow being shown inside other apps.' };
      if (!fa && xfo && xfo !== 'allowall') return { frameable: false, reason: 'This site doesn’t allow being shown inside other apps.' };
      return { frameable: true, status: r.status };
    } catch {
      // unreachable from here (offline, VPN-only, …): let the browser try, it shows its own error
      return { frameable: true, unknown: true };
    } finally {
      clearTimeout(timer);
    }
  },
  async 'fs.write'({ root, path: p, text, mtime, force, bom }) {
    const r = rootOf(root);
    const res = await fsops.write(r, p, text, mtime, force, !!bom);
    gitChanged(r);
    return res;
  },
  async 'fs.create'({ root, path: p, type }) { const r = rootOf(root); await fsops.create(r, p, type); gitChanged(r); },
  async 'fs.rename'({ root, from, to }) { const r = rootOf(root); await fsops.rename(r, from, to); gitChanged(r); },
  /** Files dropped from Explorer / Finder onto a folder in the Files panel. */
  async 'fs.upload'({ root, path: p, data, replace }) { const r = rootOf(root); await fsops.upload(r, p, data, !!replace); gitChanged(r); },
  'fs.exists'({ root, paths }) { const r = rootOf(root); return (paths || []).filter(p => { try { return fs.existsSync(fsops.guard(r, p)); } catch { return false; } }); },
  /** A file dropped onto a Claude session or shell: saved outside the repo; returns its path to type in. */
  async 'drops.save'({ name, data }) {
    const buf = Buffer.from(String(data || ''), 'base64');
    if (!buf.length) throw new Error('That file is empty');
    if (buf.length > fsops.MAX_UPLOAD) throw new Error('Files over 50 MB can’t be attached');
    const day = new Date().toISOString().slice(0, 10);
    const dir = path.join(HOME, 'drops', day);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const clean = path.basename(String(name || 'file')).replace(/[^\w.@+-]+/g, '-').replace(/^-+/, '').slice(0, 80) || 'file';
    const ext = path.extname(clean);
    let target = path.join(dir, clean);
    for (let i = 2; fs.existsSync(target); i++) target = path.join(dir, `${clean.slice(0, clean.length - ext.length)}-${i}${ext}`);
    fs.writeFileSync(target, buf, { mode: 0o600 });
    return { path: target };
  },
  async 'fs.delete'({ root, path: p }) { const r = rootOf(root); await fsops.remove(r, p); gitChanged(r); },
  'fs.watch'({ root, path: p }, client) {
    const r = rootOf(root);
    const abs = fsops.guard(r, p || '');
    if (!client.watched.has(abs)) { // one count per client: unwatch and disconnect remove it once
      client.watched.add(abs);
      watcher.add(abs);
    }
    void watchGit(r);
  },
  'fs.unwatch'({ root, path: p }, client) {
    const abs = fsops.guard(rootOf(root), p || '');
    if (client.watched.delete(abs)) watcher.remove(abs);
  },

  // git
  async 'git.status'({ root }) {
    const r = rootOf(root);
    if (!isGitDir(r)) return { notGit: true, staged: [], changes: [], untracked: [], conflicts: [] };
    return git.status(r);
  },
  /** Turn a plain folder into a git repository. */
  async 'git.init'({ root }) {
    const r = rootOf(root);
    if (!isGitDir(r)) await git.git(r, ['init', '-q']);
    await folderBecameGit(r);
  },
  async 'git.changes'({ root }) {
    const r = rootOf(root);
    const st = await worktreeStatus(r, 0);
    const from = st.mergeBase || 'HEAD';
    return { status: st, from, files: await git.changesSince(r, from) };
  },
  async 'git.commits'({ root }) {
    const r = rootOf(root);
    if (!isGitDir(r)) return { commits: [] };
    const st = await worktreeStatus(r);
    return { base: st.base, commits: await git.commitsSince(r, st.mergeBase) };
  },
  async 'git.log'({ root, skip, max }) {
    const r = rootOf(root);
    if (!isGitDir(r)) return { commits: [], more: false };
    const n = Math.min(500, Math.max(1, Math.floor(Number(max)) || 50));
    const from = Math.max(0, Math.floor(Number(skip)) || 0);
    const got = await git.history(r, from, n + 1);
    return { commits: got.slice(0, n), more: got.length > n };
  },
  async 'git.commitFiles'({ root, sha }) {
    const r = rootOf(root);
    return { files: await git.commitFiles(r, sha), parent: await git.parentOf(r, sha) };
  },
  async 'git.show'({ root, ref, path: p }) { return { text: await git.showFile(rootOf(root), ref, p) }; },
  async 'git.stage'({ root, files }) { const r = rootOf(root); await git.stage(r, files); gitChanged(r); },
  async 'git.stageAll'({ root }) { const r = rootOf(root); await git.stageAll(r); gitChanged(r); },
  async 'git.unstage'({ root, files }) { const r = rootOf(root); await git.unstage(r, files); gitChanged(r); },
  async 'git.unstageAll'({ root }) { const r = rootOf(root); await git.unstageAll(r); gitChanged(r); },
  async 'git.discard'({ root, files }) { const r = rootOf(root); await git.discard(r, files); gitChanged(r); broadcast('fs.changed', { root: r, path: null }); },
  async 'git.commit'({ root, message, all, amend }) {
    const r = rootOf(root);
    if ((!message || !message.trim()) && !amend) throw new Error('Enter a commit message');
    const out = await git.commit(r, message && message.trim() ? message : '', { all, amend });
    gitChanged(r);
    return { output: out };
  },
  async 'git.push'({ root }) { const r = rootOf(root); const out = await git.push(r); gitChanged(r); return { output: out }; },
  async 'git.pull'({ root }) { const r = rootOf(root); const out = await git.pull(r); gitChanged(r); broadcast('fs.changed', { root: r, path: null }); return { output: out }; },
  async 'git.stashList'({ root }) {
    const r = rootOf(root);
    if (!isGitDir(r)) return { stashes: [] };
    return { stashes: await git.stashList(r) };
  },
  async 'git.stashFiles'({ root, sha }) { return git.stashFiles(rootOf(root), sha); },
  async 'git.stash'({ root, mode, message, files }) {
    const r = rootOf(root);
    try { return await git.stashPush(r, { mode, message, files }); } finally { gitChanged(r); broadcast('fs.changed', { root: r, path: null }); }
  },
  async 'git.stashApply'({ root, sha, pop }) {
    const r = rootOf(root);
    try { return await git.stashApply(r, sha, !!pop); } finally { gitChanged(r); broadcast('fs.changed', { root: r, path: null }); }
  },
  async 'git.stashDrop'({ root, sha }) {
    const r = rootOf(root);
    try { await git.stashDrop(r, sha); return {}; } finally { gitChanged(r); }
  },
  async 'git.stashClear'({ root, shas }) {
    const r = rootOf(root);
    try { await git.stashClear(r, shas); return {}; } finally { gitChanged(r); }
  },

  // search
  async 'search.files'({ root }) { return search.files(rootOf(root)); },
  async 'search.text'({ root, ...opts }) { return search.text(rootOf(root), opts); },
  async 'search.definition'({ root, ...opts }) { return search.definition(rootOf(root), opts); },

  // per-worktree UI layout (open tabs), restored after reloads
  'layout.save'({ root, layout }) {
    const r = rootOf(root);
    if (JSON.stringify(layout ?? null).length > MAX_LAYOUT) throw new Error('That layout is too large to save');
    state.data.layouts = state.data.layouts || {};
    state.data.layouts[r] = layout;
    clearTimeout(api._layoutTimer);
    api._layoutTimer = setTimeout(() => state.save(), 500);
  },
};

const watcher = new fsops.Watcher((abs, name) => {
  let isDir = false;
  try { isDir = fs.statSync(abs).isDirectory(); } catch { /* deleted */ }
  const changed = isDir && name ? path.join(abs, name) : abs;
  const r = knownRootOf(abs);
  if (!r) return;
  if (name === '.git' || path.basename(abs) === '.git') void folderBecameGit(r);
  broadcast('fs.changed', { root: r, path: path.relative(r, changed).split(path.sep).join('/'), dir: isDir ? path.relative(r, abs).split(path.sep).join('/') : undefined });
  gitChanged(r);
});

// ------------------------------------------------------------------ HTTP

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4', '.ttf': 'font/ttf', '.woff2': 'font/woff2', '.map': 'application/json', '.webmanifest': 'application/manifest+json' };

// Previews (images, PDFs, HTML) of files in a known worktree, at /view/<key>/<path>.
// The key stands for one worktree and is derived from the token, so it can't be guessed. No cookie is
// needed, so a previewed page's own images, CSS and links (relative paths) load too. Pages are served
// sandboxed (an origin of their own), so their scripts can't reach SkiffCode.
const VIEW_TYPES = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif',
  '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.svg': 'image/svg+xml', '.pdf': 'application/pdf',
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json', '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.xml': 'text/xml', '.wasm': 'application/wasm',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
};
const viewKey = root => crypto.createHmac('sha256', TOKEN).update(`view:${root}`).digest('hex').slice(0, 32);
// Files outside the worktrees (a report in /tmp, a build folder…), opened from a path you clicked:
// key -> { root: its folder, only: the one file, unless it is a page that needs its neighbours (CSS, images)
// and the folder isn't too broad to share (/, ~, the temp folder, a drive) }
const externalViews = new Map();
const encodeRel = rel => rel.split('/').map(encodeURIComponent).join('/');

/** A path as printed anywhere (Linux, ~, relative, C:\…, \\wsl.localhost\<distro>\…, file://…) → an absolute Linux path. */
function toLinuxPath(p, cwd) {
  let s = String(p || '').trim();
  if (/^file:\/\//i.test(s)) {
    try { s = decodeURIComponent(new URL(s).pathname); } catch { s = s.replace(/^file:\/\//i, ''); }
  }
  let m;
  if ((m = /^\\\\wsl(?:\.localhost|\$)\\[^\\]+(\\.*)?$/i.exec(s))) s = (m[1] || '\\').replace(/\\/g, '/');
  else if ((m = /^\/?([A-Za-z]):[\\/](.*)$/.exec(s))) s = `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}`;
  s = s.replace(/^~(?=\/|$)/, os.homedir());
  return path.resolve(cwd || os.homedir(), s);
}
function knownRootOf(abs) {
  let best = null;
  for (const r of knownRoots) if ((abs === r || within(r, abs)) && (!best || r.length > best.length)) best = r;
  return best;
}
// fs.viewUrl resolves links first: home may be reached through one, and macOS keeps the temp folders under /private.
const TMP_REAL = realpath(os.tmpdir()), HOME_REAL = realpath(os.homedir());
/** Too broad to share as a whole: /, a top-level folder, home, the temp folder, a drive. */
function broadFolder(dir) {
  const mac = process.platform === 'darwin';
  // macOS: /tmp, /var and /etc are links into /private
  const d = mac ? dir.replace(/^\/private(?=\/)/, '') : dir;
  return d.split('/').filter(Boolean).length < 2 || dir === os.homedir() || dir === HOME_REAL || dir === TMP_REAL
    || /^\/mnt\/[a-z]\/Users\/[^/]+$/i.test(dir)
    // a disk, and the per-user temp folders (the server's own TMPDIR may not point there)
    || (mac && /^\/(Volumes\/[^/]+|private\/var\/folders\/[^/]+\/[^/]+\/[^/]+)$/.test(dir));
}
/** A /view URL for any file: inside a worktree via its key, otherwise its own folder (or just the file). */
function viewUrlFor(abs) {
  const root = knownRootOf(abs);
  if (root) return `/view/${viewKey(root)}/${encodeRel(path.relative(root, abs).split(path.sep).join('/'))}`;
  const dir = path.dirname(abs);
  const only = broadFolder(dir) || !/\.html?$/i.test(abs) ? path.basename(abs) : null;
  const key = viewKey(`external:${dir}:${only || ''}`);
  externalViews.set(key, { root: dir, only });
  return `/view/${key}/${encodeRel(path.basename(abs))}`;
}

function serveView(req, res, url) {
  const m = /^\/view\/([0-9a-f]{32})(\/.*)?$/.exec(url.pathname);
  const ext = m && externalViews.get(m[1]);
  const root = m && (ext ? ext.root : [...knownRoots].find(r => viewKey(r) === m[1]));
  if (!root) { res.writeHead(404); return res.end('not found'); }
  let rel;
  try { rel = decodeURIComponent((m[2] || '/').slice(1)); } catch { res.writeHead(400); return res.end(); }
  if (ext && ext.only && rel !== ext.only) { res.writeHead(404); return res.end('not found'); }
  let file = path.resolve(root, rel);
  if (file !== root && !within(root, file)) { res.writeHead(403); return res.end(); }
  fs.stat(file, (err, st) => {
    if (!err && st.isDirectory()) {
      if (!url.pathname.endsWith('/')) { res.writeHead(302, { Location: `${url.pathname}/` }); return res.end(); }
      file = path.join(file, 'index.html');
      try { st = fs.statSync(file); } catch (e) { err = e; }
    }
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('not found'); }
    if (!fsops.realInside(root, file)) { res.writeHead(403); return res.end(); }
    const ext = path.extname(file).toLowerCase();
    let type = VIEW_TYPES[ext];
    if (!type) {
      // code, logs and other text show as text; anything else downloads
      try {
        const fd = fs.openSync(file, 'r');
        const buf = Buffer.alloc(Math.min(8000, st.size));
        fs.readSync(fd, buf, 0, buf.length, 0);
        fs.closeSync(fd);
        type = buf.includes(0) ? 'application/octet-stream' : 'text/plain; charset=utf-8';
      } catch {
        type = 'application/octet-stream';
      }
    }
    const headers = {
      'Content-Type': type,
      'Content-Length': st.size,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    };
    // PDFs need the browser's own viewer, which doesn't run in a sandbox (and a PDF can't script the page).
    if (ext !== '.pdf') headers['Content-Security-Policy'] = `sandbox ${VIEW_SANDBOX}`;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  });
}

function cookieToken(req) {
  const m = /(?:^|;\s*)skiffcode_tkn=([0-9a-f]+)/.exec(req.headers.cookie || '');
  return m && m[1];
}
function tokenOk(t) {
  if (typeof t !== 'string') return false;
  const a = Buffer.from(t);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function authed(req) {
  return tokenOk(cookieToken(req));
}
const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
// Bound to another address on purpose (SKIFFCODE_BIND), SkiffCode can be reached by names we can't know,
// so the Host check is skipped there and only the token protects it.
const CHECK_HOST = /^(127\.\d+\.\d+\.\d+|localhost|::1)$/.test(HOSTNAME);
/**
 * The request names SkiffCode by a loopback host (a DNS-rebinding page would send its own name), and
 * with `origin`, comes from SkiffCode's own page (no cross-site websockets).
 */
function hostOk(req, { origin = false } = {}) {
  const hostname = h => { try { return new URL(`http://${h}`).hostname; } catch { return null; } };
  if (CHECK_HOST && !LOOPBACK_NAMES.has(hostname(req.headers.host))) return false;
  if (!origin || !req.headers.origin) return true;
  try {
    const u = new URL(req.headers.origin);
    return LOOPBACK_NAMES.has(u.hostname) && Number(u.port || 80) === PORT;
  } catch {
    return false;
  }
}

function serveFile(res, file) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404);
      return res.end('not found');
    }
    const headers = {
      'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': file.startsWith(VENDOR) ? 'public, max-age=604800' : 'no-cache',
    };
    if (path.extname(file) === '.html') Object.assign(headers, { 'Content-Security-Policy': "frame-ancestors 'none'", 'X-Frame-Options': 'DENY' });
    res.writeHead(200, headers);
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  });
}

// A stray error (a pipe closed early, a client gone mid-write) shouldn't take the server down.
process.on('uncaughtException', e => console.error('skiffcode: uncaught error (kept running):', e && e.stack || e));
process.on('unhandledRejection', e => console.error('skiffcode: unhandled rejection (kept running):', e && e.stack || e));

const server = http.createServer((req, res) => {
  if (!hostOk(req)) {
    res.writeHead(403);
    return res.end();
  }
  const url = new URL(req.url, 'http://localhost');
  if (url.searchParams.has('tkn')) {
    const t = url.searchParams.get('tkn');
    if (tokenOk(t)) {
      res.writeHead(302, { 'Set-Cookie': `skiffcode_tkn=${TOKEN}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`, Location: '/' });
      return res.end();
    }
  }
  if (url.pathname.startsWith('/view/')) return serveView(req, res, url);
  if (url.pathname === '/manifest.webmanifest' || /^\/icons\/[\w.-]+$/.test(url.pathname)) return serveFile(res, path.join(WEB, url.pathname.slice(1)));
  if (url.pathname === '/api/status') {
    // For the `skiffcode` launcher: is a page open? (token in a header, never in logs)
    if (!tokenOk(req.headers['x-skiffcode-token'])) {
      res.writeHead(403);
      return res.end();
    }
    // A page whose connection died silently (after hibernate) still sits in `clients`: count only those that answer.
    return void Promise.all([...clients].map(c => c.conn.answers(1200))).then(answered => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: VERSION, clients: answered.filter(Boolean).length, pid: process.pid }));
    });
  }
  if (url.pathname === '/api/cli' && req.method === 'POST') {
    if (!tokenOk(req.headers['x-skiffcode-token'])) {
      res.writeHead(403);
      return res.end();
    }
    let body = '';
    req.on('data', d => { body += d; if (body.length > 1e6) req.destroy(); });
    req.on('end', async () => {
      res.setHeader('Content-Type', 'application/json');
      try {
        const { cmd, args } = JSON.parse(body || '{}');
        if (!Object.hasOwn(cli, cmd)) throw new Error(`unknown command: ${cmd}`);
        const result = await cli[cmd](args || {});
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, result, clients: clients.size }));
      } catch (e) {
        res.writeHead(400);
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }
  if (!authed(req)) {
    res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end('<!doctype html><meta charset=utf-8><title>SkiffCode</title><body style="font:14px system-ui;background:#1e1e1e;color:#ccc;padding:40px">Open SkiffCode with the <code>skiffcode</code> command in a terminal.</body>');
  }
  if (url.pathname === '/') return serveFile(res, path.join(WEB, 'index.html'));
  if (url.pathname.startsWith('/custom-sounds/')) {
    let name;
    try { name = decodeURIComponent(url.pathname.slice(15)); } catch { res.writeHead(400); return res.end(); }
    const f = sounds.file(`custom:${name}`);
    if (!f) { res.writeHead(404); return res.end(); }
    return serveFile(res, f);
  }
  const base = url.pathname.startsWith('/vendor/') ? VENDOR : WEB;
  let rel;
  try { rel = decodeURIComponent(url.pathname.replace(/^\/(vendor\/)?/, '')); } catch { res.writeHead(400); return res.end(); }
  const file = path.resolve(base, rel);
  if (!within(base, file)) {
    res.writeHead(403);
    return res.end();
  }
  serveFile(res, file);
});

server.on('upgrade', (req, socket) => {
  if (req.url !== '/ws' || !authed(req) || !hostOk(req, { origin: true })) {
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    return;
  }
  const conn = ws.accept(req, socket);
  if (!conn) return;
  const client = { id: crypto.randomUUID(), conn, terms: new Map(), watched: new Set() };
  clients.add(client);
  conn.on('message', async text => {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    const fn = typeof msg.method === 'string' && Object.hasOwn(api, msg.method) && typeof api[msg.method] === 'function' ? api[msg.method] : null;
    try {
      if (!fn) throw new Error(`Unknown method ${msg.method}`);
      const result = await fn(msg.params || {}, client);
      if (msg.id !== undefined) conn.send(JSON.stringify({ id: msg.id, result: result === undefined ? null : result }));
    } catch (e) {
      if (msg.id !== undefined) conn.send(JSON.stringify({ id: msg.id, error: { message: e.message, code: e.code } }));
    }
  });
  conn.on('binary', buf => {
    // [type=1 input][36-byte session id][data]
    if (buf[0] !== 1 || buf.length < 37) return;
    const id = buf.subarray(1, 37).toString('latin1').trim();
    const c = client.terms.get(id);
    if (c) {
      c.write(buf.subarray(37));
      sessions.userInput(id, buf.subarray(37));
    }
  });
  conn.on('close', () => {
    clients.delete(client);
    sessions.setViewing(client.id, null);
    for (const c of client.terms.values()) c.close();
    for (const abs of client.watched) watcher.remove(abs);
  });
});

// ------------------------------------------------------------------ CLI (`skiffcode new|claude|list`)

/** A session by exact id, unique id prefix (4+ characters) or exact name. */
function findSession(ref) {
  const text = String(ref || '').trim();
  const all = state.sessions;
  let found = all.filter(s => s.id === text);
  if (!found.length && text.length >= 4) found = all.filter(s => s.id.startsWith(text));
  if (!found.length) found = all.filter(s => s.name === text);
  if (!found.length) throw new Error(`No session “${text}”. See: skiffcode list`);
  if (found.length > 1) throw new Error(`Several sessions match “${text}”. Use the id:\n${found.map(s => `  ${s.id.slice(0, 8)}  ${s.name}  ${s.worktreePath}`).join('\n')}`);
  return found[0];
}

/**
 * A prompt from the launcher, with a first line that tells the receiving Claude where it came from.
 * Only the exact id of a known session names a sender. Blank text stays no prompt.
 */
function cliPrompt(prompt, from) {
  if (typeof prompt !== 'string' || !prompt.trim()) return '';
  const sender = typeof from === 'string' && state.sessions.find(s => s.id === from);
  let by = 'sent from a terminal outside a session';
  if (sender) {
    // One line the receiver trusts: a name must not end it early or start a second one.
    let name = String(sender.name).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ').replace(/"/g, "'").replace(/\[/g, '(').replace(/\]/g, ')');
    if (name.length > 80) name = name.slice(0, 79) + '…';
    by = `sent by session "${name}" (${sender.id.slice(0, 8)})`;
  }
  return `[skiffcode CLI prompt, ${by}, not typed by the user]\n\n${prompt}`;
}

function cliStartOptions(model, effort) {
  if (model !== undefined && (typeof model !== 'string' || !/^[^\s\x00-\x1f\x7f-][^\s\x00-\x1f\x7f]*$/.test(model))) throw new Error('--model needs a model name, e.g. opus');
  // WHY: Claude only warns about an unknown level and then runs on its default.
  if (effort !== undefined && !EFFORT_LEVELS.includes(effort)) throw new Error(`--effort must be one of: ${EFFORT_LEVELS.join(', ')}`);
  return { startModel: model, startEffort: effort };
}

/** Why the CLI won't stop or delete this live Claude session without --now, or null. */
function cliBusy(s, now, verb) {
  if (now || s.kind !== 'claude' || sessions.stateOf(s.id) === 'ended') return null;
  const reason = sessions.notRestartableReason(s.id);
  return reason && `“${s.name}” is busy (${reason}). Use --now to ${verb} it anyway.`;
}

// ---- `skiffcode delete --worktree`: no dialog and no undo, so a check that can't be made blocks the removal.

/** Surely not there. A path that can't be looked at (no permission, an I/O error) counts as there. */
function isMissing(p) {
  try { fs.lstatSync(p); return false; } catch (e) { return e.code === 'ENOENT' || e.code === 'ENOTDIR'; }
}

const sessionsAt = p => state.sessions.filter(s => realpath(s.worktreePath) === realpath(p));
const claudeIdOf = s => (s.kind === 'claude' && typeof s.claudeId === 'string' ? s.claudeId.toLowerCase() : null);

/** The one worktree that `target` (a branch name or a path) or `dir` (the launcher's absolute form of it) names, in registered repos only. */
async function findWorktree(target, dir) {
  if (typeof target !== 'string' || !target) throw new Error('Name a worktree: its folder or its branch');
  const paths = new Set([target, dir].filter(x => typeof x === 'string' && path.isAbsolute(x)).map(x => path.resolve(x)));
  const found = new Map();
  const unread = [];
  await pool([...state.repos], 4, async repo => {
    let wts;
    try { wts = await worktreesOf(repo); } catch { unread.push(repo.path); return; }
    for (const w of wts) if (w.branch === target || paths.has(w.path) || paths.has(realpath(w.path))) found.set(w.path, { repo, path: w.path, branch: w.branch });
  });
  const all = [...found.values()];
  if (!all.length) throw new Error(`No worktree “${target}”. Use its folder or its branch, see: skiffcode list${unread.length ? `\nCould not read: ${unread.join(', ')}` : ''}`);
  if (all.length > 1) throw new Error(`Several worktrees match “${target}”. Use the path:\n${all.map(w => `  ${w.path}  (${w.branch || 'no branch'})`).join('\n')}`);
  return all[0];
}

/** What git status sees in a worktree, and what it can't: { changes, hidden, submodules }. Throws when git can't tell. */
async function worktreeFiles(repoPath, p) {
  const at = ['rev-parse', '--path-format=absolute'];
  const [top, common] = (await git.git(p, [...at, '--show-toplevel', '--git-common-dir'])).split('\n');
  const own = (await git.git(repoPath, [...at, '--git-common-dir'])).trim();
  // Without its .git file, a worktree inside another repo's folder would report that repo's status
  if (realpath(top) !== realpath(p) || realpath(common) !== realpath(own)) throw new Error('the folder is not this worktree any more');
  const s = await git.status(p);
  const entries = (await git.git(p, ['ls-files', '-v', '-s', '-z'])).split('\0').filter(Boolean).map(e => ({ tag: e[0], mode: e.slice(2, 8), path: e.slice(e.indexOf('\t') + 1) }));
  return {
    changes: new Set([...s.staged, ...s.changes, ...s.untracked, ...s.conflicts].map(f => f.path)).size,
    // assume-unchanged (lower case) and skip-worktree (S): git removes these files without a word about their edits
    hidden: entries.filter(e => /[a-zS]/.test(e.tag) && !isMissing(path.join(p, e.path))).length,
    submodules: entries.some(e => e.mode === '160000'),
  };
}

/** Saved Claude conversations of a folder that can be deleted by id. */
const conversationIdsOf = p => history.listConversations(p, claudeDirs(), new Map(), Infinity).map(x => x.id).filter(id => id.length === 36);

const CONVERSATION_BLOCKS = { running: 'a session in another worktree runs it', live: 'Claude runs it outside SkiffCode', active: 'it was used in the last two minutes' };
/** Map id -> why it can't be deleted now. own: the worktree's sessions, which count as stopped by us. */
function blockedConversations(ids, own) {
  const dirs = claudeDirs();
  const live = history.liveConversations(dirs);
  // Until we stop it, the live process is most likely our own session's. The check after the stop finds any other.
  for (const s of own) if (sessions.stateOf(s.id) !== 'ended' && live.has(claudeIdOf(s))) live.set(claudeIdOf(s), false);
  const stopped = new Set(own.map(claudeIdOf));
  const holders = new Map([...claudeHolders()].map(([id, list]) => [id, list.filter(s => !own.some(o => o.id === s.id))]));
  const out = new Map();
  for (const id of ids) {
    const reason = conversationBlock(id.toLowerCase(), { live, holders, activeAt: history.conversationFootprint(dirs, id).activeAt, stopped });
    if (reason) out.set(id, CONVERSATION_BLOCKS[reason]);
  }
  return out;
}

/** The answer of deleteWorktree, for a description, a success and a refusal alike. */
const removalResult = () => ({
  worktree: null, repo: null, branch: null, sha: null, missing: false,
  changes: null, unpushed: null, merged: null, sessions: [], conversations: [], ignoredTotal: null, ignored: [],
  removed: false, branchResult: null, sessionsStopped: [], conversationsDeleted: [], blockers: [], errors: [],
});

/** Facts about a worktree and every reason not to remove it now. Changes nothing. afterStop: its sessions were just stopped. */
async function removalPlan(repo, p, { from, now, withBranch, withConversations }, afterStop) {
  const plan = { ...removalResult(), worktree: p, repo: repo.path };
  const block = reason => void plan.blockers.push(reason);
  const w = (await worktreesOf(repo)).find(x => x.path === p);
  if (!w) { block('git does not list it any more'); return plan; }
  plan.branch = w.branch || null;
  plan.sha = w.head || null;
  if (w.isMain) { block(w.folder ? 'it is a plain folder, not a git worktree' : 'it is the main checkout of its repository'); return plan; }
  const own = sessionsAt(p);
  plan.sessions = own.map(s => ({ id: s.id, name: s.name, kind: s.kind, state: sessions.stateOf(s.id) }));
  if (own.some(s => s.id === from)) block('the calling session runs in it');
  if (w.locked) block('it is locked (git worktree unlock)');
  for (const s of own) {
    if (afterStop && sessions.stateOf(s.id) !== 'ended') block(`“${s.name}” started again`);
    const busy = cliBusy(s, now, 'stop');
    if (busy) block(busy);
  }

  plan.missing = isMissing(p);
  if (plan.missing) plan.ignoredTotal = 0;
  else {
    try {
      const f = await worktreeFiles(repo.path, p);
      plan.changes = f.changes;
      if (f.changes) block(`${f.changes} uncommitted or untracked file${f.changes === 1 ? '' : 's'}`);
      if (f.hidden) block(`git ignores edits in ${f.hidden} file${f.hidden === 1 ? '' : 's'} (assume-unchanged or skip-worktree, see: git ls-files -v)`);
      if (f.submodules) block('it has submodules, and git only removes those by force');
    } catch (e) { block(`its git status could not be read: ${e.message}`); }
    const real = realpath(p);
    const inside = [...new Set([...knownRoots, ...state.repos.map(r => r.path)])].filter(x => realpath(x) !== real && within(real, realpath(x)) && !isMissing(x));
    for (const x of inside) block(`another worktree or repository is inside it: ${x}`);
    try {
      const names = (await git.git(p, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'])).split('\0').filter(Boolean);
      plan.ignoredTotal = names.length;
      plan.ignored = names.slice(0, 20);
    } catch { /* stays null: unknown */ }
  }

  if (w.branch) {
    // Read before the merge check: a branch that moves during it no longer has this sha when it is deleted
    plan.sha = (await git.git(repo.path, ['rev-parse', '--verify', '--quiet', `refs/heads/${w.branch}`]).catch(() => '')).trim() || null;
    plan.branchResult = 'kept';
    const bases = [];
    for (const b of await mergeCandidates(repo.path, p, w.branch)) {
      // A bare sha recorded as the base keeps no commit alive
      if ((await git.git(repo.path, ['rev-parse', '--symbolic-full-name', b]).catch(() => '')).startsWith('refs/')) bases.push(b);
    }
    plan.merged = await git.mergedInto(repo.path, w.branch, bases).catch(() => null);
    if (withBranch && !(plan.merged && plan.sha)) block(`branch ${w.branch} (${plan.sha || 'no commit yet'}) is not proven merged${bases.length ? ` into ${bases.join(' or ')}` : ''}`);
  } else {
    const kept = await git.git(repo.path, ['for-each-ref', '--count=1', '--contains', w.head, '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags']).catch(() => '');
    if (!kept.trim()) block(`its commit ${w.head} is on no branch, remote branch or tag`);
    if (withBranch) block('it has no branch to delete (detached HEAD)');
  }
  if (plan.sha) plan.unpushed = await git.git(repo.path, ['rev-list', '--count', plan.sha, '--not', '--remotes']).then(Number, () => null);

  plan.conversations = conversationIdsOf(p);
  if (withConversations) for (const [id, why] of blockedConversations(plan.conversations, own)) block(`conversation ${id} can’t be deleted: ${why}`);
  return plan;
}

/** Commands from the `skiffcode` launcher, for scripts and Claude skills. */
const cli = {
  /** Worktree for <branch> in the repo at <dir> (created if needed) + a Claude session in it. */
  async new({ dir, branch, base, name, prompt, from, model, effort, claude = true, show = true }) {
    const start = cliStartOptions(model, effort);
    if (!claude && (model || effort)) throw new Error('--model and --effort need a Claude session: leave out --no-claude');
    if (!dir || !branch) throw new Error('usage: skiffcode new <repo-dir> <branch> [-b|--base <ref>] [--name <session name>] [--prompt <text>]');
    const repo = await addRepo(dir);
    broadcast('state', snapshot());
    if (repo.kind === 'folder') throw new Error(`${repo.path} isn’t a git repository, so it has no branches. Use: skiffcode claude ${repo.path}`);
    const b = String(branch).trim();
    const wts = await worktreesOf(repo);
    let wt = wts.find(w => w.branch === b);
    let created = false;
    if (!wt) {
      const local = await git.git(repo.path, ['rev-parse', '--verify', '--quiet', `refs/heads/${b}`]).then(() => true, () => false);
      const remote = !local && (await git.baseRefs(repo.path).catch(() => [])).find(r => r.replace(/^[^/]+\//, '') === b && r !== b);
      const res = local || remote
        ? await api['worktrees.create']({ repo: repo.path, branch: remote || b, ...(remote ? { newBranch: b, base: remote, track: true } : {}), startClaude: false })
        : await (async () => {
          const from = (base && String(base).trim()) || (await git.defaultBase(repo.path));
          // A remote base (origin/develop) is fetched first, so the branch starts from its latest commit.
          const rm = (await git.remoteNames(repo.path)).find(n => from.startsWith(n + '/'));
          if (rm) await git.git(repo.path, ['fetch', '--quiet', rm, `${from.slice(rm.length + 1)}:refs/remotes/${from}`]).catch(() => {});
          if (!(await git.refExists(repo.path, from))) throw new Error(`Base branch not found: ${from}`);
          return api['worktrees.create']({ repo: repo.path, newBranch: b, base: from, startClaude: false });
        })();
      wt = { path: res.path, branch: res.branch };
      created = true;
    }
    let session = null;
    if (claude) session = await sessions.create({ kind: 'claude', repoPath: repo.path, worktreePath: wt.path, branch: wt.branch, name, prompt: cliPrompt(prompt, from), ...start, ...TERM_SIZE });
    if (show) broadcast('open.worktree', { path: wt.path, repo: repo.path, session: session && session.id });
    return { repo: repo.path, worktree: wt.path, branch: wt.branch, created, session: session && { id: session.id, name: session.name } };
  },
  /** A new Claude session in an existing worktree (or repo folder). */
  async claude({ dir, name, prompt, from, model, effort, show = true }) {
    const start = cliStartOptions(model, effort);
    if (!dir) throw new Error('usage: skiffcode claude <worktree-dir> [--name <session name>] [--prompt <text>]');
    const repo = await addRepo(dir);
    const root = rootOf(realpath(dir));
    const wt = (await worktreesOf(repo)).find(w => w.path === root) || { path: root };
    const session = await sessions.create({ kind: 'claude', repoPath: repo.path, worktreePath: wt.path, branch: wt.branch, name, prompt: cliPrompt(prompt, from), ...start, ...TERM_SIZE });
    if (show) broadcast('open.worktree', { path: wt.path, repo: repo.path, session: session.id });
    return { repo: repo.path, worktree: wt.path, branch: wt.branch, session: { id: session.id, name: session.name } };
  },
  /** Stops a session (the conversation stays resumable). A busy Claude session only with `now`. */
  async stop({ session, now }) {
    const s = findSession(session);
    if (sessions.stateOf(s.id) === 'ended') return { id: s.id, name: s.name, stopped: false };
    const busy = cliBusy(s, now, 'stop');
    if (busy) throw new Error(busy);
    await sessions.stop(s.id);
    return { id: s.id, name: s.name, stopped: true };
  },
  /**
   * Restarts a Claude session when it is free (or at once with `now`), or starts an ended one again.
   * With `fresh`, that start begins a new conversation in the same session.
   */
  async restart({ session, now, prompt, fresh, from, model, effort }) {
    const start = cliStartOptions(model, effort);
    const s = findSession(session);
    const text = cliPrompt(prompt, from);
    if (s.kind !== 'claude' && text) throw new Error('Only a Claude session takes a prompt');
    if (s.kind !== 'claude' && fresh) throw new Error('Only a Claude session has a conversation to start fresh');
    if (s.kind !== 'claude' && (model || effort)) throw new Error('Only a Claude session takes a model or an effort level');
    if (sessions.stateOf(s.id) === 'ended') {
      sessions.setNextPrompt(s.id, text);
      sessions.setStartOptions(s.id, start);
      if (fresh) sessions.setFreshStart(s.id);
      await sessions.resume(s.id, TERM_SIZE.cols, TERM_SIZE.rows);
      return { id: s.id, name: s.name, started: true, fresh: !!fresh };
    }
    if (s.kind !== 'claude') throw new Error('Only a Claude session can restart');
    const r = await sessions.restartWhenFree(s.id, TERM_SIZE.cols, TERM_SIZE.rows, { now: !!now, prompt: text, fresh: !!fresh, ...start });
    return { ...r, id: s.id, name: s.name, fresh: !!fresh };
  },
  /**
   * Deletes a session and its saved Claude conversation for good. Without `confirm: true` it only
   * describes the session (and `busy`: why it won't go without `now`), so a caller that forgets the flag deletes nothing.
   */
  async delete({ session, confirm, now }) {
    const s = findSession(session);
    const busy = cliBusy(s, now, 'delete');
    if (confirm !== true) return { id: s.id, name: s.name, kind: s.kind, worktree: s.worktreePath, state: sessions.stateOf(s.id), confirm: true, busy: busy || undefined };
    if (busy) throw new Error(busy);
    const cid = s.kind === 'claude' ? s.claudeId : null;
    const { deleted } = await api['sessions.purge']({ id: s.id });
    console.log(`skiffcode: deleted session ${s.id} “${s.name}” (${s.kind}) in ${s.worktreePath}, Claude conversation ${cid || 'none'}, ${deleted.length} paths`);
    return { id: s.id, name: s.name, kind: s.kind, deleted: deleted.length };
  },
  /**
   * Removes a worktree that has nothing to lose, and on request its merged branch and its saved conversations.
   * Without `confirm: true` it only describes the worktree and lists what blocks the removal.
   */
  async deleteWorktree({ target, dir, from, confirm, now, branch, conversations }) {
    const opts = { from, now: now === true, withBranch: branch === true, withConversations: conversations === true };
    let repo, p, res;
    try {
      ({ repo, path: p } = await findWorktree(target, dir));
      res = await removalPlan(repo, p, opts);
    } catch (e) {
      return { ...removalResult(), blockers: [e.message] };
    }
    if (confirm !== true || res.blockers.length) return res;

    const stopped = [];
    const attempt = async (what, fn) => { try { await fn(); } catch (e) { res.errors.push(`${what}: ${e.message}`); } };
    try {
      const own = sessionsAt(p);
      for (const s of own) {
        if (sessions.stateOf(s.id) === 'ended') continue;
        stopped.push({ id: s.id, name: s.name });
        await sessions.stop(s.id);
      }
      // Again, now that nothing of ours writes there: a session may have left a file or a commit on its way out
      const was = res.branch;
      res = await removalPlan(repo, p, opts, true);
      if (res.branch !== was) res.blockers.push(`it switched from ${was || 'no branch'} to ${res.branch || 'no branch'} meanwhile`);
      if (res.blockers.length) return res;

      try {
        await git.removeWorktree(repo.path, p, 0);
      } catch (e) {
        // Git checks first, so a refusal changes nothing. But after a file it can't delete it has already dropped the worktree.
        const listed = await git.listWorktrees(repo.path).then(l => l.some(x => x.path === p), () => true);
        res.errors.push(listed ? `git did not remove the worktree: ${e.message}` : `git dropped the worktree but could not delete all of ${p}: ${e.message}`);
        if (!listed) broadcast('worktrees.changed', { repo: repo.path });
        return res;
      }
      res.removed = true;

      for (const id of new Set([...own, ...sessionsAt(p)].map(s => s.id))) await attempt(`session ${id} was not removed`, () => sessions.forget(id));
      await attempt('SkiffCode’s saved data of the worktree was not removed', () => forgetWorktree(repo.path, p));
      if (opts.withBranch) await attempt(`branch ${res.branch} was kept`, async () => {
        const sha = (await git.git(repo.path, ['rev-parse', '--verify', '--quiet', `refs/heads/${res.branch}`]).catch(() => '')).trim();
        if (sha !== res.sha) throw new Error(`it changed after the check (was ${res.sha}, now ${sha || 'gone'})`);
        await git.deleteBranch(repo.path, res.branch, true); // -d would accept "merged into its own upstream"; the merge is proven above
        res.branchResult = 'deleted';
        logBranchDeleted(repo.path, res.branch, sha, `${res.merged.how} into ${res.merged.base}`);
      });
      if (opts.withConversations && res.conversations.length) await attempt('conversations were kept', () => {
        // No await from this check to the delete, so nothing can start one of them in between
        const blocked = blockedConversations(res.conversations, own);
        for (const [id, why] of blocked) res.errors.push(`conversation ${id} was kept: ${why}`);
        for (const r of history.deleteConversations(claudeDirs(), res.conversations.filter(id => !blocked.has(id)), [p])) {
          if (r.error) res.errors.push(`conversation ${r.id} was not deleted completely: ${r.error}`);
          else res.conversationsDeleted.push(r.id);
        }
      });
      broadcast('worktrees.changed', { repo: repo.path });
      return res;
    } catch (e) {
      res.errors.push(e.message);
      return res;
    } finally {
      res.sessionsStopped = stopped;
      console.log(`skiffcode: CLI ${res.removed ? 'removed' : 'did not remove'} worktree ${p}, branch ${res.branch || 'none'} (${res.sha || 'no commit'}, ${res.branchResult || 'none'}), sessions stopped: ${stopped.map(s => `${s.id} “${s.name}”`).join(', ') || 'none'}, conversations deleted: ${res.conversationsDeleted.join(', ') || 'none'}`);
    }
  },
  /** Repos, worktrees and sessions, for scripts. A running Claude session has its context use, when known. */
  async list() {
    const listed = s => {
      const running = s.kind === 'claude' && s.state !== 'ended';
      return {
        id: s.id, kind: s.kind, name: s.name, state: s.state,
        contextPct: running && typeof s.contextPct === 'number' ? s.contextPct : undefined,
        model: running ? s.modelId : undefined, effort: running ? s.effort : undefined,
        startModel: s.startModel, startEffort: s.startEffort,
      };
    };
    const out = [];
    for (const r of state.repos) {
      const wts = await worktreesOf(r).catch(() => []);
      out.push({ repo: r.path, name: r.name, worktrees: wts.map(w => ({ path: w.path, branch: w.branch, sessions: sessions.list().filter(s => s.worktreePath === w.path).map(listed) })) });
    }
    return out;
  },
};

// ------------------------------------------------------------------ inbox (`skiffcode <dir>`)

const INBOX = path.join(HOME, 'inbox');
fs.mkdirSync(INBOX, { recursive: true, mode: 0o700 });
let draining = false;
let drainAgain = false;
async function drainInbox() {
  if (draining) { drainAgain = true; return; }
  draining = true;
  try {
    do {
      drainAgain = false;
      for (const f of fs.readdirSync(INBOX).filter(f => f.endsWith('.path')).sort()) {
        const full = path.join(INBOX, f);
        const text = fs.readFileSync(full, 'utf8');
        if (!text.endsWith('\n')) continue; // still being written: the write's own event brings us back
        fs.rmSync(full, { force: true });
        const dir = text.trim();
        try {
          const repo = await addRepo(dir);
          broadcast('open.worktree', { path: realpath(dir), repo: repo.path });
        } catch (e) {
          broadcast('toast', { kind: 'error', text: e.message });
        }
      }
    } while (drainAgain);
  } catch { /* ignore */ } finally {
    draining = false;
  }
}
fs.watch(INBOX, () => void drainInbox());
void drainInbox();

server.listen(PORT, HOSTNAME, () => {
  fs.writeFileSync(PID_FILE, String(process.pid));
  // The token goes only to a terminal: `skiffcode` sends this output to server.log.
  if (process.stdout.isTTY) console.log(`SkiffCode ${VERSION} on http://localhost:${PORT}/?tkn=${TOKEN}`);
  else console.log(`SkiffCode ${VERSION} on http://localhost:${PORT}/ (token in ${TOKEN_FILE})`);
});
server.on('error', e => {
  console.error(`skiffcode: cannot listen on ${HOSTNAME}:${PORT}: ${e.message}`);
  process.exit(1);
});

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => {
  // Sessions keep running in their terminal hosts; just stop serving.
  sessions.dispose();
  server.close();
  try { if (fs.readFileSync(PID_FILE, 'utf8').trim() === String(process.pid)) fs.rmSync(PID_FILE); } catch { /* gone */ }
  process.exit(0);
});
module.exports = { api, state, sessions, server };
