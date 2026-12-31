import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type Lang = 'typescript' | 'tsx' | 'c-sharp' | 'java' | 'python';

export interface Source { path: string; text: string; lang: Lang; root: Syn; lines: number[] }

/** A plain-object syntax node. The WASM tree is released as soon as it has been copied. */
export class Syn {
  type: string; start: number; end: number; field: string | null; named: boolean;
  children: Syn[] = []; parent: Syn | null; src: Source;
  constructor(type: string, start: number, end: number, field: string | null, named: boolean, parent: Syn | null, src: Source) {
    this.type = type; this.start = start; this.end = end; this.field = field; this.named = named; this.parent = parent; this.src = src;
  }
  get text(): string { return this.src.text.slice(this.start, this.end); }
  get line(): number { return lineAt(this.src.lines, this.start); }
  get kids(): Syn[] { return this.children.filter((c) => c.named && c.type !== 'comment'); }
  f(name: string): Syn | null { return this.children.find((c) => c.field === name) ?? null; }
  kid(...types: string[]): Syn | null { return this.children.find((c) => types.includes(c.type)) ?? null; }
  /** Depth-first descendants of the given types, in source order. */
  all(...types: string[]): Syn[] {
    const want = new Set(types); const out: Syn[] = []; const stack: Syn[] = [this];
    while (stack.length) {
      const n = stack.pop()!;
      if (want.has(n.type)) out.push(n);
      for (let i = n.children.length - 1; i >= 0; i--) stack.push(n.children[i]);
    }
    return out;
  }
  up(...types: string[]): Syn | null {
    let n = this.parent;
    while (n && !types.includes(n.type)) n = n.parent;
    return n;
  }
  within(other: Syn): boolean { return this.src === other.src && this.start >= other.start && this.end <= other.end; }
}

export function lineStarts(text: string): number[] {
  const out = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) out.push(i + 1);
  return out;
}
export function lineAt(starts: number[], offset: number): number {
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= offset) lo = mid; else hi = mid - 1; }
  return lo + 1;
}

const require = createRequire(import.meta.url);
type TS = typeof import('@vscode/tree-sitter-wasm');
let runtime: Promise<{ api: TS; dir: string }> | null = null;
const parsers = new Map<Lang, Promise<InstanceType<TS['Parser']>>>();

function boot() {
  return runtime ??= (async () => {
    const main = require.resolve('@vscode/tree-sitter-wasm');
    const api = require('@vscode/tree-sitter-wasm') as TS;
    const dir = dirname(main);
    await api.Parser.init({ locateFile: () => join(dir, 'tree-sitter.wasm') });
    return { api, dir };
  })();
}
function parserFor(lang: Lang) {
  let p = parsers.get(lang);
  if (!p) {
    p = boot().then(async ({ api, dir }) => {
      const parser = new api.Parser();
      parser.setLanguage(await api.Language.load(readFileSync(join(dir, `tree-sitter-${lang}.wasm`))));
      return parser;
    });
    parsers.set(lang, p);
  }
  return p;
}

export async function parseSource(path: string, text: string, lang: Lang): Promise<Source> {
  const parser = await parserFor(lang);
  const tree = parser.parse(text);
  if (!tree) throw new Error(`cannot parse ${path}`);
  const src = { path, text, lang, lines: lineStarts(text) } as Source;
  const cur = tree.walk();
  const make = (parent: Syn | null) => new Syn(cur.nodeType, cur.startIndex, cur.endIndex, cur.currentFieldName, cur.nodeIsNamed, parent, src);
  src.root = make(null);
  let at: Syn = src.root;
  // Iterative walk: deeply nested generated code must not overflow the stack.
  walk: for (;;) {
    if (cur.gotoFirstChild()) { const n = make(at); at.children.push(n); at = n; continue; }
    for (;;) {
      if (cur.gotoNextSibling()) { const p = at.parent!; const n = make(p); p.children.push(n); at = n; break; }
      if (!cur.gotoParent()) break walk;
      at = at.parent!;
    }
  }
  cur.delete(); tree.delete();
  return src;
}
