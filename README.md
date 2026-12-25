# SkiffCode

A light, Orca-style workspace for **repos → git worktrees → Claude Code sessions**: a code editor, terminals and VS Code-style git in one app window. It runs next to your repos (on Linux, or in WSL on Windows) and opens as a browser app window.

<img src="docs/sidebar.png" width="300" align="right" alt="SkiffCode sidebar: active sessions, worktrees and subagents">

**Claude sessions**
- Several Claude sessions and shells per worktree; they keep running when you close the window, restart SkiffCode or reboot (they resume where they left off)
- Name sessions when you start them; names stay in sync with Claude both ways (rename here, or `/rename` in Claude)
- Drag sessions in the sidebar to reorder them within a worktree, and worktrees to reorder them under their repo
- **Active panel**: every session waiting for you or working; one click opens it
- **Working together** panel: Claude sessions that message each other, grouped across repos; one click opens one
- At a glance: orange Claude icon while working, a zigzag while a command it started runs, ❓ / 🛡 when it needs you
- **Alerts** for questions, permission prompts and finished work: a sound per alert (built-in or your own file, with volume) and desktop notifications
- **Subagents** counted on their session; click to list them with their type
- **Resume past conversations**, including ones started elsewhere (a terminal, Orca): pick from the worktree's list or paste `claude --resume <id>`
- **Delete a session for good**: its Claude conversation goes too, so it's gone from `/resume`; removing a worktree or folder can do the same for all of its conversations
- **Claude sessions manager**: every saved conversation by repo, worktree and folder, with search, filters, suggested cleanups (missing folders, empty, idle), select all and bulk delete
- **Claude usage** (5-hour / weekly, time to reset) in the status bar, with a refresh button
- **Restart Claude** (session menu, or “Restart all Claude sessions…” in the palette) to pick up a Claude update: the conversation continues, and a session that is working or has a draft restarts when it is free
- **Saved Claude logins**: switch every session to another login or org in one click; a `/login` in any session can be saved too, and saved logins stay up to date while they are in use

**Repos and git**
- Repos, git worktrees and plain folders in groups, in your own order, with your own icon and color
- **Instant switching**: each worktree keeps its own tabs, splits, terminals and bottom panel
- New worktree from any base branch with your branch name, or one command: `skiffcode new`
- Stage, discard, commit, push / pull (Ctrl/Shift+click selects several changed files), editable diffs, review vs base; commits expand to their files; a History pane below lists the whole branch log
- **Stash** all, tracked or staged changes, or just the files you pick, with an optional message; a Stashes section lists every stash with its files and diffs, and applies, pops or drops it
- **Remove a worktree** with “Remove + delete branch”: it knows squash, rebase and origin-only merges, and a deleted branch can be restored from its toast
- Plain folders work too (no git); `git init` there and git features turn on; the add dialog can make a new folder first

**Editor and app**
- Monaco editor with syntax colors for ~80 languages and F12 go-to-definition; Ctrl+/ and Alt+Shift+A comment lines, also in `.env`, ignore files and Dockerfiles; quick open and search
- **Split panes** like VS Code: split right or down, nested, up to 8 panes; drop a tab on a pane's edge to split that way; pin tabs to keep them left; the bottom panel takes up to 5 side by side
- **Drag and drop** like VS Code: files from Explorer into a folder (copied in) or onto a Claude session (attached); from the Files panel onto a folder (moved), an editor pane (opened) or a session (`@path`)
- **Viewers**: images and PDFs open in a tab; HTML pages (and SVG) get a live preview to the side that reloads as files change
- **Paths in terminals are links**, Claude’s output included: an HTML report opens in your browser on click, or as a preview inside SkiffCode on Ctrl+click; code opens in the editor at its line; right-click for more. Works with Linux, `C:\…` and `\\wsl.localhost\…` paths
- **Reveal in file manager**: right-click a file or folder in the Files panel, or a path in a terminal, to see it in Explorer (WSL) or your desktop's file manager
- **Select several files and folders** in the Files panel with Ctrl+click and Shift+click, then delete them together (right-click or the Delete key)
- **Web pages in a tab**: Ctrl+click a link in a terminal or the editor to open it inside SkiffCode (a plain click in a terminal opens your browser), or the globe button for a new tab where you type a web address or paste a file path; sites that refuse to be embedded get an “Open in your browser” button
- Terminals: select and right-click to copy, right-click to paste; Ctrl+C copies a selection, Ctrl+V pastes
- Panel background colors, your own font for terminals and the editor, comfortable or compact sidebar, idle worktrees unload to save memory

<br clear="right">

## Runs on

| | |
|---|---|
| **Windows** | in **WSL** (where Claude Code runs); opens as an Edge app window, with Windows notifications and a Start menu entry |
| **Linux** | natively; opens in Chrome / Chromium / Edge as an app window (or any browser), notifications via `notify-send`, sounds via PipeWire / PulseAudio |
| **macOS** | natively; tested in CI on GitHub's macOS runners, not yet tried by hand on a Mac; same install command (needs Node.js 18+, git and the Xcode Command Line Tools); opens as a Chrome / Edge / Brave app window, and `SkiffCode` is added to `~/Applications`; no account switching yet; started from the app, macOS may ask for access to Documents, Desktop and Downloads the first time |

## Install

Needs Node.js 18+, python3, git and Claude Code. In WSL or your Linux terminal:

```bash
curl -fsSL https://raw.githubusercontent.com/ykim-xr/skiffcode/main/install.sh | bash
skiffcode ~/code/my-repo
```

Optional: `sudo apt install ripgrep` for faster search.

| Command | |
|---|---|
| `skiffcode [dir]` | open SkiffCode (and add / show a repo or folder) |
| `skiffcode new <repo> <branch> [-b <base>] --name <session> [--prompt <text>]` | worktree for the branch (created if needed, from `<base>`, e.g. `origin/develop`, fetched first) + a named Claude session in it |
| `skiffcode claude <worktree> --name <session> [--prompt <text>]` | another Claude session in a worktree or folder |
| `skiffcode list [--json]` | repos, worktrees and sessions, with the context a running Claude session has used (`ctx`); `--json` also has its model and effort |
| `skiffcode stop <session> [--now]` | stop one session (a busy Claude session only with `--now`); `<session>` is a name, an id or an id prefix (see `list`; in a session, `$SKIFFCODE_SESSION_ID`) |
| `skiffcode restart <session> [--now] [--fresh] [--prompt <text>]` | restart a Claude session when it is free (`--now`: at once), or start a stopped one again; `--fresh` starts a new conversation in the same session; the prompt is sent once after the start |
| `skiffcode delete <session> [--now] [--yes]` | stop a session, remove it and delete its Claude conversation for good; asks first (`--yes`: don't ask); a busy Claude session only with `--now` |
| `skiffcode delete --worktree <path\|branch> [--branch] [--conversations] [--now] [--yes] [--json]` | remove a worktree, only if nothing in it would be lost (git-ignored files do go); `--yes` does it, without it you only see what would happen; `--branch` also deletes its branch if it is merged, `--conversations` its saved Claude conversations |
| `skiffcode update` | update to the latest version; sessions keep running |
| `skiffcode status` · `stop` · `restart` · `logs` · `version` | manage the server |
| `~/.local/share/skiffcode/src/uninstall.sh` | uninstall (`--purge` also removes settings) |

`new` and `claude` also take `--prompt -` (prompt from stdin), `--no-claude`, `--no-show` and `--json`, so scripts and Claude skills can set up workspaces. `new`, `claude` and `restart` take `--model <model>` and `--effort <level>`: they are kept with the session and used at each start. A restart keeps the session's last effort level. A prompt from the CLI starts with a line saying so, and which session sent it.

## Keys

Defaults; change or switch them off in Settings → Keyboard shortcuts. F12 · Shift+F12, Alt+1–9 and terminal copy/paste are fixed.

| | |
|---|---|
| Ctrl+P · Ctrl+Shift+P | open a file · all commands |
| Ctrl+Alt+J · Ctrl+Alt+K | jump to a session · next session that needs you |
| Ctrl+Alt+N · Ctrl+\` | new Claude session · new shell |
| Ctrl+Shift+\` | bottom panel |
| Ctrl+Shift+F · E · G | search · files · source control |
| Ctrl+Alt+D | review changes vs base |
| F12 · Shift+F12 | go to definition · references |
| Ctrl+/ · Alt+Shift+A | toggle line comment · block comment |

On macOS, ⌘ takes the place of Ctrl, and the Control key belongs to the terminal (⌃C always interrupts). Different there: new shell ⌃\`, bottom panel ⌃⇧\`, review ⌘⌥R, next / previous tab ⌘⇧] · ⌘⇧[, worktrees ⌘1–9.

## How it works

A dependency-free Node server (127.0.0.1 only, token-protected) serves the UI and keeps each session in its own terminal host, so sessions outlive the window and the server. Claude runs as plain `claude` with a hooks and status-line file passed via `--settings`: your `~/.claude` settings are never edited, and your own status line still runs. Data lives in `~/.local/share/skiffcode`.

Tests: `node test/api.test.js` and `node test/ui.test.js` (Playwright). `node test/stress.js` runs the UI tests in parallel on a slowed CPU, to catch timing races.

## License

MIT
