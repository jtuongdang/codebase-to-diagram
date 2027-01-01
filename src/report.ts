import type { Finding, Model } from './analyze.ts';
import { fix, sqlWhy, summary, tally, title, why, type Lang } from './i18n.ts';
import type { Loc } from './js.ts';

/** File names and SQL come from the repository. Control characters could rewrite the reader's terminal. */
export const plain = (s: string): string => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '\ufffd');
const at = (l: Loc) => `${l.file}:${l.line}`;
const L = {
  why: ['expected by', 'nơi cần'], has: ['found', 'đang có'], hits: ['reached from', 'ảnh hưởng'], fix: ['hint', 'gợi ý'], unsure: ['Not certain', 'Chưa chắc chắn'], notes: ['Not read', 'Chưa đọc được'],
  clean: ['No breaks found.', 'Không thấy chỗ đứt nào.'], partly: ['No breaks in the part that could be checked. Most links could not be, see below.', 'Không thấy chỗ đứt trong phần kiểm tra được. Phần lớn liên kết chưa kiểm tra được, xem bên dưới.'], base: ['accepted earlier', 'đã chấp nhận trước đó'],
} as const;
const t = (k: keyof typeof L, lang: Lang) => L[k][lang === 'vi' ? 1 : 0];

export function textReport(m: Model, lang: Lang, color: boolean, accepted = 0): string {
  const c = (code: number, s: string) => (color ? `\u001b[${code}m${s}\u001b[0m` : s); const o: string[] = [];
  for (const f of m.findings) {
    o.push(`${f.level === 'error' ? c(31, '✕') : c(33, '!')} ${c(1, plain(title(f, lang)))}  ${c(2, f.id)}`);
    const row = (k: string, v: string) => o.push(`    ${c(2, k.padEnd(13))} ${plain(v)}`);
    f.wants.slice(0, 5).forEach((w, i) => row(i ? '' : t('why', lang), at(w.at))); if (f.wants.length > 5) row('', `+${f.wants.length - 5}`);
    f.has.filter((h) => h.text !== 'prefix').forEach((h, i) => row(i ? '' : t('has', lang), `${h.text}  ${at(h.at)}`));
    if (f.routes.length) row(t('hits', lang), [...f.routes.slice(0, 3), ...(f.routes.length > 3 ? [`+${f.routes.length - 3}`] : [])].join(', ') + (f.screens.length ? `  ←  ${f.screens.slice(0, 3).join(', ')}` : ''));
    const h = fix(f, lang); if (h) row(t('fix', lang), h);
    o.push('');
  }
  if (!m.findings.length) { const { links, unsure } = tally(m); o.push(unsure > links ? `${c(33, '?')} ${t('partly', lang)}` : `${c(32, '✓')} ${t('clean', lang)}`, ''); }
  o.push(plain(summary(m, lang)) + (accepted ? ` · ${accepted} ${t('base', lang)}` : ''));
  const groups = new Map<string, string[]>();
  for (const x of m.calls) if (x.status === 'unverified') { const k = why(x.why, lang); groups.set(k, [...(groups.get(k) ?? []), `${x.path}  ${at(x.call.at)}`]); }
  for (const q of m.queries) if (q.unsure) { const k = 'SQL: ' + sqlWhy(q.unsure, lang); groups.set(k, [...(groups.get(k) ?? []), at(q.at)]); }
  if (groups.size) { o.push('', c(2, t('unsure', lang) + ':')); for (const [k, v] of groups) o.push(c(2, `  ${v.length} × ${plain(k)}  (${plain(v.slice(0, 2).join('; '))}${v.length > 2 ? '; …' : ''})`)); }
  const notes = m.notes.filter((n) => n.kind !== 'skipped' || n.text !== 'symlink');
  if (notes.length) { o.push('', c(2, t('notes', lang) + ':')); for (const n of notes.slice(0, 6)) o.push(c(2, `  ${plain(`${n.text}  ${at(n.at)}`)}`)); if (notes.length > 6) o.push(c(2, `  +${notes.length - 6}`)); }
  return o.join('\n') + '\n';
}

/** Workflow commands that GitHub turns into annotations on the changed lines. */
export function githubReport(m: Model, lang: Lang): string {
  const p = (s: string) => plain(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A').replace(/:/g, '%3A').replace(/,/g, '%2C'); const d = (s: string) => plain(s).replace(/%/g, '%25').replace(/\n/g, '%0A');
  return m.findings.flatMap((f) => f.wants.slice(0, 5).map((w) => `::${f.level} file=${p(w.at.file)},line=${w.at.line},title=c2d ${p(f.rule)}::${d([title(f, lang), fix(f, lang), ...f.has.slice(0, 1).map((h) => at(h.at))].filter(Boolean).join(' · '))}`)).join('\n') + '\n' + summary(m, lang) + '\n';
}

/** Stable, line-by-line comparable output: no timestamps, no absolute paths, no coordinates. */
export function jsonReport(m: Model, lang: Lang): string {
  const finding = (f: Finding) => ({ id: f.id, rule: f.rule, level: f.level, title: title(f, lang), hint: f.hint, wants: f.wants, has: f.has, routes: f.routes, screens: f.screens });
  return JSON.stringify({
    version: 1, coverage: m.coverage, findings: m.findings.map(finding),
    calls: m.calls.map((c) => ({ request: c.path, at: c.call.at, status: c.status, ...(c.route !== null ? { route: m.routes[c.route].label } : {}), ...(c.why ? { why: c.why } : {}) })),
    routes: m.routes.map((r) => ({ route: r.label, at: r.route.at, prefixes: r.route.trail, callers: r.callers.length, tables: r.tables, ...(r.route.partial ? { partial: r.route.partial } : {}) })),
    tables: [...m.schema.tables.values()].map((x) => ({ name: x.name, at: x.at, columns: [...x.columns.values()].map((c) => c.name), ...(x.open ? { open: x.open } : {}) })).sort((a, b) => a.name.localeCompare(b.name)),
    services: m.compose.services.map((s) => ({ name: s.name, at: s.at, dependsOn: s.needs.map((n) => ({ on: n.on, condition: n.condition })) })), notes: m.notes,
  }, null, 2) + '\n';
}
