// Test stand-in for xterm.js: keeps the decoded output in a <pre>.
window.Terminal = class {
  _core = { viewport: { syncScrollArea() {} } };
  constructor(o) { this.o = o; this.options = { ...o }; this.cols = 100; this.rows = 30; this.modes = { bracketedPasteMode: false }; this.text = ''; this.dec = new TextDecoder(); }
  loadAddon(a) { a.activate && a.activate(this); }
  open(el) { this.pre = document.createElement('pre'); this.pre.className = 'stub-term'; this.pre.style.cssText = 'margin:0;color:#ccc;white-space:pre-wrap;height:100%;overflow:auto'; this.pre.tabIndex = 0; el.append(this.pre);
    // like xterm: a program that captures the mouse gets the button presses
    this.pre.addEventListener('mousedown', e => { const m = this.modes.mouseTrackingMode; if (m && m !== 'none') this._d && this._d(`\x1b[<${e.button};1;1M`); });
    // like xterm's textarea: a paste event goes to the terminal as text
    this.pre.addEventListener('paste', e => { const t = e.clipboardData && e.clipboardData.getData('text/plain'); if (t) { e.preventDefault(); this.paste(t); } });
    this.pre.addEventListener('keydown', e => { if (this.kh && this.kh(e) === false) return; if (e.key.length === 1) this._d && this._d(e.key); else if (e.key === 'Enter') this._d && this._d('\r'); e.preventDefault(); }); }
  write(d, cb) {
    const s = typeof d === 'string' ? d : this.dec.decode(d, { stream: true });
    // like xterm: an OSC sequence is consumed, not shown; an unfinished one waits for its terminator.
    // Also like a terminal: the space and carriage return that bash 3.2 (macOS) writes at the right margin
    // leave the line unbroken.
    const all = (this.tail || '') + s;
    const text = all.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/ \r(?=[^\n])/g, '');
    const open = text.search(/\x1b\](?:[^\x07\x1b]|\x1b(?!\\))*$|\x1b$| \r$/);
    this.tail = open < 0 ? '' : text.slice(open);
    this.text += open < 0 ? text : text.slice(0, open);
    this.pre.textContent = this.text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').slice(-20000);
    // like xterm: a cursor-position query is answered while the data is parsed
    for (let i = s.indexOf('\x1b[6n'); i !== -1 && this._d; i = s.indexOf('\x1b[6n', i + 1)) this._d('\x1b[1;1R');
    if (cb) cb();
  }
  reset() { this.text = ''; }
  scrollToBottom() {}
  onData(fn) { this._d = fn; return { dispose() {} }; }
  attachCustomKeyEventHandler(fn) { this.kh = fn; }
  hasSelection() { return !!this._sel; } getSelection() { return this._sel || ''; } clearSelection() { this._sel = ''; } select(text) { this._sel = text; }
  paste(text) { this._d && this._d(this.modes.bracketedPasteMode ? `\x1b[200~${text}\x1b[201~` : text); }
  /** test helper: what a program asks for with ESC[?2004h */
  setBracketedPaste(on) { this.modes.bracketedPasteMode = !!on; }
  focus() { this.pre && this.pre.focus(); } dispose() { this.pre && this.pre.remove(); }
  // the slice of xterm's buffer + link API that SkiffCode's path links use (rows wrap at `cols`)
  registerLinkProvider(p) { (this.providers ||= []).push(p); return { dispose() {} }; }
  get buffer() {
    const cols = this.cols;
    const rows = [];
    for (const l of this.text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '').split('\n')) {
      // one cell per code point; an astral one (emoji) is 2 cells wide: its chars, then an empty cell of width 0
      const cells = [];
      for (const c of l) { const wide = c.codePointAt(0) > 0xffff; cells.push({ c, w: wide ? 2 : 1 }); if (wide) cells.push({ c: '', w: 0 }); }
      if (!cells.length) rows.push({ cells, w: false });
      for (let i = 0; i < cells.length; i += cols) rows.push({ cells: cells.slice(i, i + cols), w: i > 0 });
    }
    return { active: { length: rows.length, getLine: i => rows[i] && { isWrapped: rows[i].w, length: cols, translateToString: () => rows[i].cells.map(c => c.c).join(''), getCell: x => (x < cols ? { getWidth: () => (rows[i].cells[x] ? rows[i].cells[x].w : 1), getChars: () => (rows[i].cells[x] ? rows[i].cells[x].c : '') } : undefined) } } };
  }
  /** test helper: the links all providers report for buffer row y (1-based) */
  links(y) { return Promise.all((this.providers || []).map(p => new Promise(r => p.provideLinks(y, l => r(l || []))))).then(a => a.flat()); }
};
