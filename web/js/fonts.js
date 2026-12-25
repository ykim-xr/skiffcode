// The font of terminals and the editor: the one chosen in Settings, then the usual ones.
import { store } from './store.js';

const FALLBACKS = ['JetBrains Mono', 'Menlo', 'Consolas', 'DejaVu Sans Mono'];
const TERMINAL = ['Cascadia Mono', ...FALLBACKS];
const EDITOR = ['Cascadia Code', ...FALLBACKS];
const SUGGESTED = ['Cascadia Mono', 'Cascadia Code', 'Consolas', 'JetBrains Mono', 'Fira Code', 'Source Code Pro', 'IBM Plex Mono', 'Hack', 'Menlo', 'Monaco', 'SF Mono', 'Ubuntu Mono', 'DejaVu Sans Mono', 'Lucida Console', 'Courier New'];

export const fontName = text => String(text || '').replace(/['"\\,;]/g, '').trim();

function stack(names) {
  const chosen = fontName(store.settings.fontFamily);
  return [...new Set([chosen, ...names].filter(Boolean))].map(n => `'${n}'`).concat('monospace').join(', ');
}
export const terminalFont = () => stack(TERMINAL);
export const editorFont = () => stack(EDITOR);

const ctx = document.createElement('canvas').getContext('2d');

/** WHY: only some browsers list the installed fonts, but text in a missing one is as wide as in the font after it. */
export function hasFont(name) {
  const width = font => { ctx.font = `40px ${font}`; return ctx.measureText('The quick brown fox 0O1lI').width; };
  return ['serif', 'sans-serif'].some(other => width(`'${fontName(name)}', ${other}`) !== width(other));
}
function isFixedWidth(name) {
  ctx.font = `40px '${fontName(name)}', serif`;
  const [narrow, wide] = ['i', 'W'].map(c => ctx.measureText(c).width);
  return Math.abs(narrow - wide) < 0.01;
}

async function installedFonts() {
  if (!window.queryLocalFonts) return [];
  try {
    return [...new Set((await window.queryLocalFonts()).map(f => f.family))];
  } catch (e) {
    if (e.name === 'NotAllowedError' || e.name === 'SecurityError') return [];
    throw e;
  }
}

export async function availableFonts() {
  const installed = await installedFonts();
  if (!installed.length) return { complete: false, names: SUGGESTED.filter(hasFont) };
  return { complete: true, names: installed.filter(isFixedWidth).sort((a, b) => a.localeCompare(b)) };
}
export const automaticFont = () => TERMINAL.find(hasFont) || 'monospace';
