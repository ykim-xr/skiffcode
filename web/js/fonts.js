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

/** WHY: a page can't list the installed fonts, but text in a missing one is as wide as in the font after it. */
export function hasFont(name) {
  const ctx = document.createElement('canvas').getContext('2d');
  const width = font => { ctx.font = `40px ${font}`; return ctx.measureText('The quick brown fox 0O1lI').width; };
  return ['serif', 'sans-serif'].some(other => width(`'${fontName(name)}', ${other}`) !== width(other));
}
export const suggestedFonts = () => SUGGESTED.filter(hasFont);
export const automaticFont = () => TERMINAL.find(hasFont) || 'monospace';
