/** Pure helpers that turn stored source into the code shown on map cards (no React, no DOM). */
export type Token = { text: string; kind: 'plain' | 'comment' | 'string' | 'keyword' | 'number' | 'call' | 'tag' };

const KEYWORDS = new Set(('import from export default const let var function return if else for while switch case break continue new class extends implements interface type enum async await try catch finally throw typeof instanceof in of as null undefined true false this void '
  + 'def pass raise with yield lambda and or not is None True False self elif except global nonlocal').split(' '));
const TOKEN = /(\/\/.*|\/\*.*?(?:\*\/|$))|("(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|`(?:\\.|[^`\\])*`?)|(<\/?[A-Za-z][\w.]*)|(\b\d[\w.]*)|([A-Za-z_$][\w$]*)|(\s+|.)/g;
const PYTHON_TOKEN = /(#.*)|("(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?)|(?!)(x)|(\b\d[\w.]*)|([A-Za-z_][\w]*)|(\s+|.)/g;
/** Text formats where words are not code: only strings and comments are coloured. */
const DATA = /\.(css|json|md)$/;

/** Splits one line into coloured tokens. Joining the texts always gives the line back. */
export function highlightLine(line: string, path: string): Token[] {
  const result: Token[] = [], data = DATA.test(path), markup = /\.(tsx|jsx|html)$/.test(path);
  const add = (text: string, kind: Token['kind']) => { const last = result[result.length - 1]; if (last?.kind === kind) last.text += text; else result.push({ text, kind }); };
  for (const match of line.matchAll(path.endsWith('.py') ? PYTHON_TOKEN : TOKEN)) {
    const [text, comment, string, tag, number, word] = match;
    if (comment !== undefined) add(text, 'comment');
    else if (string !== undefined) add(text, 'string');
    else if (tag !== undefined) add(text, markup ? 'tag' : 'plain');
    else if (number !== undefined) add(text, 'number');
    else if (word !== undefined && !data) add(text, KEYWORDS.has(text) ? 'keyword' : line[match.index + text.length] === '(' ? 'call' : 'plain');
    else add(text, 'plain');
  }
  return result;
}

export type CodePreview = { start: number; lines: string[]; total: number };

/** The first meaningful lines of a file: imports, blank lines and leading comments are skipped. */
export function previewLines(content: string, path: string, count = 11): CodePreview {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  let start = 0;
  if (/\.(tsx?|jsx?|mjs|cjs|py)$/.test(path)) {
    let open = false;
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index].trim();
      if (open) { if (/[})]/.test(line)) open = false; continue; }
      if (/^(import|from)\b/.test(line)) { open = /[{(]/.test(line) && !/[})]/.test(line); continue; }
      if (!line || /^(\/\/|\/\*|\*|#|"""|['"]use )/.test(line)) continue;
      start = index;
      break;
    }
  }
  const shown = lines.slice(start, start + count).map(line => line.replace(/\t/g, '  ').slice(0, 160));
  while (shown.length && !shown[shown.length - 1].trim()) shown.pop();
  return { start: start + 1, lines: shown, total: lines.length };
}
