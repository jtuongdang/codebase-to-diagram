import type { Syn } from './syntax.ts';

/** Text whose value is known, with the source offset it was written at. */
export interface Lit { lit: string; at?: Syn; off?: number }
/** A value the analysis cannot know. `ref` means it depends on a parameter of `fn`. */
export interface Hole { hole: string; segment?: boolean; /** The value when it is a constant but may be sent as a parameter. */ text?: string; ref?: { fn: Syn } }
export type Part = Lit | Hole;
export type Sym = Part[];

export const isLit = (p: Part): p is Lit => 'lit' in p;
export const lit = (s: string, at?: Syn, off?: number): Sym => [{ lit: s, at, off }];
export const hole = (name: string, extra: Partial<Hole> = {}): Sym => [{ hole: name.replace(/\s+/g, ' ').slice(0, 40), ...extra }];

const LIMIT = 24;
/** Every combination of the alternatives, or a single unknown when there are too many to be useful. */
export function concat(...lists: Sym[][]): Sym[] {
  let out: Sym[] = [[]];
  for (const list of lists) {
    if (out.length * list.length > LIMIT) { out = out.map((o) => [...o, ...hole('…')]).slice(0, LIMIT); continue; }
    out = out.flatMap((o) => list.map((s) => [...o, ...s]));
  }
  return out;
}
export function union(...lists: Sym[][]): Sym[] {
  const seen = new Map<string, Sym>();
  for (const s of lists.flat()) { const k = key(s); if (!seen.has(k)) seen.set(k, s); }
  return [...seen.values()].slice(0, LIMIT);
}
export const key = (s: Sym): string => s.map((p) => (isLit(p) ? p.lit : `{${p.ref ? '^' : ''}${p.hole}}`)).join('');
export const show = (s: Sym): string => s.map((p) => (isLit(p) ? p.lit : `{${p.hole}}`)).join('');
/** Keeps an interpolated value apart from the text around it. */
export const parameter = (name: string, value: Sym[]): Sym => { const text = value.length === 1 ? known(value[0]) : null; return hole(name, text === null ? {} : { text }); };
/** The text if it is fully known. */
export const known = (s: Sym): string | null => (s.every(isLit) ? s.map((p) => (p as Lit).lit).join('') : null);
export const literalText = (s: Sym): string => s.filter(isLit).map((p) => p.lit).join('');
export const refs = (s: Sym): Syn[] => [...new Set(s.flatMap((p) => (!isLit(p) && p.ref ? [p.ref.fn] : [])))];
