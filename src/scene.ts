/** A drawing before it becomes SVG. Everything has a measured size, so a layout can be checked by arithmetic. */
export interface Box { id: string; x: number; y: number; w: number; h: number; look: 'solid' | 'ghost' | 'plain' }
export interface Text { x: number; y: number; s: string; size: number; font: 'mono' | 'sans'; look: 'ink' | 'muted' | 'red' | 'head'; bold?: boolean; anchor?: 'start' | 'middle' | 'end'; in?: string; full?: string }
export interface Link { pts: [number, number][]; look: 'line' | 'red'; from: string; to: string; width?: number; arrow?: boolean; curve?: boolean }
export interface Mark { x: number; y: number }
export interface Scene { w: number; h: number; title: string; desc: string; boxes: Box[]; texts: Text[]; links: Link[]; marks: Mark[]; rules: { x1: number; x2: number; y: number }[] }

const wide = (c: number) => (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe6f) || (c >= 0xff00 && c <= 0xff60) || c >= 0x1f000;
/**
 * Upper bound for a line of text in any of the fallback fonts. Monospaced families all sit at 0.60-0.602 em.
 * The sans figures follow the widest common family, so real text is never wider than measured.
 */
export function measure(s: string, size: number, font: 'mono' | 'sans', bold = false): number {
  let em = 0; for (const ch of s.normalize('NFC')) em += advance(ch, font);
  return em * size * (bold && font === 'sans' ? 1.09 : 1);
}
const known = { mono: new Map<string, number>(), sans: new Map<string, number>() };
function advance(ch: string, font: 'mono' | 'sans'): number {
  let em = known[font].get(ch); if (em !== undefined) return em;
  const c = ch.codePointAt(0)!; const b = ch.normalize('NFD')[0];
  em = /\p{M}/u.test(ch) ? 0 : wide(c) ? 1.05 : font === 'mono' ? 0.6025
    : /[mwMW@%]/.test(b) ? 1 : /[A-Z]/.test(b) ? 0.78 : /[iljI.,:;|!'()[\] ]/.test(b) ? 0.4 : /[frt/-]/.test(b) ? 0.42 : /[0-9]/.test(b) ? 0.64 : 0.635;
  known[font].set(ch, em); return em;
}
/** How many leading characters fit. */
function fitting(chars: string[], max: number, size: number, font: 'mono' | 'sans', bold: boolean): number {
  const limit = max / (size * (bold && font === 'sans' ? 1.09 : 1)); let em = 0, n = 0;
  while (n < chars.length && (em += advance(chars[n], font)) <= limit) n++;
  return n;
}
/** Keeps both ends of an identifier, because the end is what tells two paths apart. */
export function shorten(s: string, max: number, size: number, font: 'mono' | 'sans' = 'mono', bold = false): string {
  if (measure(s, size, font, bold) <= max) return s;
  const chars = [...s.normalize('NFC')]; const room = max - measure('…', size, font, bold); if (room <= 0) return '…';
  const head = fitting(chars, room * 0.4, size, font, bold); const front = chars.slice(0, head).join('');
  const back = [...chars].reverse(); const tail = Math.min(chars.length - head, fitting(back, room - measure(front, size, font, bold), size, font, bold));
  // A combining mark must not become the first character after the ellipsis.
  let end = back.slice(0, tail).reverse(); while (end.length && /\p{M}/u.test(end[0])) end = end.slice(1);
  return front + '…' + end.join('');
}
/** Breaks after a separator when it can; the last line is shortened if the text still does not fit. */
export function wrap(s: string, max: number, size: number, lines: number, font: 'mono' | 'sans' = 'mono', bold = false): string[] {
  const out: string[] = []; let rest = [...s.normalize('NFC')];
  while (out.length < lines - 1) {
    const n = fitting(rest, max, size, font, bold); if (n >= rest.length) break;
    let cut = Math.max(1, n); for (let i = n; i > n * 0.45; i--) if (/[/._\s|-]/.test(rest[i - 1])) { cut = i; break; }
    out.push(rest.slice(0, cut).join('').trimEnd()); rest = rest.slice(cut); while (rest.length && /\s/.test(rest[0])) rest.shift();
  }
  out.push(shorten(rest.join(''), max, size, font, bold));
  return out;
}
const extent = (t: Text) => { const w = measure(t.s, t.size, t.font, t.bold); const x = t.anchor === 'middle' ? t.x - w / 2 : t.anchor === 'end' ? t.x - w : t.x; return { x, y: t.y - t.size * 0.8, w, h: t.size * 1.05 }; };
type R = { x: number; y: number; w: number; h: number };
const hits = (a: R, b: R, pad = 0) => a.x < b.x + b.w - pad && b.x < a.x + a.w - pad && a.y < b.y + b.h - pad && b.y < a.y + a.h - pad;

/** Everything that would make the drawing hard to read. An empty list is the condition for writing the file. */
export function problems(s: Scene): string[] {
  const out: string[] = []; const page: R = { x: 0, y: 0, w: s.w, h: s.h };
  const inside = (a: R, b: R) => a.x >= b.x - 0.01 && a.y >= b.y - 0.01 && a.x + a.w <= b.x + b.w + 0.01 && a.y + a.h <= b.y + b.h + 0.01;
  s.boxes.forEach((b, i) => { if (!inside(b, page)) out.push(`box ${b.id} leaves the page`); for (const o of s.boxes.slice(i + 1)) if (hits(b, o)) out.push(`boxes ${b.id} and ${o.id} overlap`); });
  const ts = s.texts.map((t) => ({ t, r: extent(t) }));
  ts.forEach(({ t, r }, i) => {
    if (!inside(r, page)) out.push(`text "${t.s}" leaves the page`);
    const home = t.in && s.boxes.find((b) => b.id === t.in); if (home && !inside(r, home)) out.push(`text "${t.s}" leaves box ${home.id}`);
    if (!home) for (const b of s.boxes) if (hits(r, b)) out.push(`text "${t.s}" runs into box ${b.id}`);
    for (const o of ts.slice(i + 1)) if (hits(r, o.r, 0.5)) out.push(`texts "${t.s}" and "${o.t.s}" overlap`);
  });
  for (const l of s.links) for (let i = 1; i < l.pts.length; i++) {
    const [x1, y1] = l.pts[i - 1], [x2, y2] = l.pts[i]; const r: R = { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1) || 0.1, h: Math.abs(y2 - y1) || 0.1 };
    for (const b of s.boxes) if (b.id !== l.from && b.id !== l.to && hits(r, b)) out.push(`link ${l.from} to ${l.to} crosses box ${b.id}`);
    if (!l.curve) for (const { t, r: q } of ts) if (hits(r, q)) out.push(`link ${l.from} to ${l.to} crosses text "${t.s}"`);
  }
  return out;
}

const esc = (s: string) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '\ufffd').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const n = (v: number) => String(Math.round(v * 100) / 100);

export function toSvg(s: Scene): string {
  const o: string[] = [];
  o.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n(s.w)} ${n(s.h)}" width="${n(s.w)}" height="${n(s.h)}" role="img" aria-labelledby="c2d-title c2d-desc">`);
  o.push(`<title id="c2d-title">${esc(s.title)}</title><desc id="c2d-desc">${esc(s.desc)}</desc>`);
  o.push(`<style>
.p{fill:#fff}.solid{fill:#fff;stroke:#59636e}.plain{fill:#f6f8fa;stroke:#d1d9e0}.ghost{fill:#fff5f5;stroke:#cf222e;stroke-dasharray:5 4}
.ink{fill:#1f2328}.muted,.head{fill:#59636e}.red{fill:#cf222e}.line{fill:none;stroke:#8c959f}.lred{fill:none;stroke:#cf222e}.rule{stroke:#d1d9e0}.a{fill:#8c959f}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,"DejaVu Sans Mono","Liberation Mono",monospace}.sans{font-family:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif}.b{font-weight:600}.head{letter-spacing:.04em}
@media (prefers-color-scheme:dark){.p{fill:#0d1117}.solid{fill:#0d1117;stroke:#9198a1}.plain{fill:#151b23;stroke:#3d444d}.ghost{fill:#25171c;stroke:#ff7b72}.ink{fill:#f0f6fc}.muted,.head{fill:#9198a1}.red{fill:#ff7b72}.line{stroke:#656c76}.lred{stroke:#ff7b72}.rule{stroke:#3d444d}.a{fill:#656c76}}
</style>`);
  o.push(`<rect class="p" width="${n(s.w)}" height="${n(s.h)}"/>`);
  for (const r of s.rules) o.push(`<line class="rule" x1="${n(r.x1)}" x2="${n(r.x2)}" y1="${n(r.y)}" y2="${n(r.y)}"/>`);
  for (const l of s.links) {
    let d: string;
    if (l.curve) { const [[x1, y1], [x2, y2]] = [l.pts[0], l.pts.at(-1)!]; const m = (x1 + x2) / 2; d = `M${n(x1)} ${n(y1)}C${n(m)} ${n(y1)} ${n(m)} ${n(y2)} ${n(x2)} ${n(y2)}`; }
    else d = l.pts.map(([x, y], i) => `${i ? 'L' : 'M'}${n(x)} ${n(y)}`).join('');
    o.push(`<path class="${l.look === 'red' ? 'lred' : 'line'}" stroke-width="${n(l.width ?? 1.5)}" d="${d}"/>`);
    if (l.arrow) { const [x, y] = l.pts.at(-1)!; o.push(`<path class="${l.look === 'red' ? 'red' : 'a'}" d="M${n(x)} ${n(y)}l-8 -4v8z"/>`); }
  }
  for (const m of s.marks) o.push(`<path class="lred" stroke-width="2.5" stroke-linecap="round" d="M${n(m.x - 6)} ${n(m.y - 6)}l12 12m0 -12l-12 12"/>`);
  for (const b of s.boxes) o.push(`<rect class="${b.look}" x="${n(b.x)}" y="${n(b.y)}" width="${n(b.w)}" height="${n(b.h)}" rx="6"/>`);
  for (const t of s.texts) o.push(`<text class="${t.font} ${t.look}${t.bold ? ' b' : ''}" x="${n(t.x)}" y="${n(t.y)}" font-size="${t.size}"${t.anchor && t.anchor !== 'start' ? ` text-anchor="${t.anchor}"` : ''}>${t.full && t.full !== t.s ? `<title>${esc(t.full)}</title>` : ''}${esc(t.s)}</text>`);
  o.push('</svg>');
  return o.join('\n') + '\n';
}
