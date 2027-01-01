import type { Finding, Model } from './analyze.ts';

export type Lang = 'en' | 'vi';
type T = [en: string, vi: string];
const pick = (lang: Lang, t: T) => t[lang === 'vi' ? 1 : 0];
const fill = (s: string, d: Record<string, string>) => s.replace(/\{(\w+)\}/g, (_, k) => d[k] ?? '');

const TITLE: Record<Finding['rule'], T> = {
  'route-missing': ['{call} has no matching route', '{call} không khớp route nào'],
  'route-method': ['{path} exists, but not for {verb}', '{path} có tồn tại nhưng không nhận {verb}'],
  'route-unhandled': ['Nothing in the backend mentions "{word}" from {call}', 'Backend không nhắc tới "{word}" trong {call} ở đâu cả'],
  'proxy-mismatch': ['{call} works through {ok} but not through {no}', '{call} chạy qua {ok} nhưng hỏng khi qua {no}'],
  'table-missing': ['Table {name} does not exist', 'Bảng {name} không tồn tại'],
  'column-missing': ['Column {full} does not exist', 'Cột {full} không tồn tại'],
  'insert-width': ['INSERT into {name} supplies {count} values for {width} columns', 'INSERT vào {name} đưa {count} giá trị cho {width} cột'],
  'env-missing': ['{service} needs {name} to start, but Compose does not set it', '{service} cần {name} để khởi động nhưng Compose không khai báo'],
  'host-missing': ['{service} connects to "{name}", which is not a service', '{service} kết nối tới "{name}" nhưng không có service này'],
  'depends-missing': ['{service} depends on "{name}", which is not a service', '{service} phụ thuộc "{name}" nhưng không có service này'],
};
const BREAK: Record<Finding['rule'], T> = {
  'route-missing': ['404', '404'], 'route-method': ['405', '405'], 'route-unhandled': ['unhandled?', 'chưa xử lý?'], 'proxy-mismatch': ['proxy', 'proxy'],
  'table-missing': ['no table', 'thiếu bảng'], 'column-missing': ['no column', 'thiếu cột'], 'insert-width': ['too many', 'dư giá trị'], 'env-missing': ['not set', 'chưa đặt'], 'host-missing': ['no host', 'sai host'], 'depends-missing': ['no service', 'thiếu service'],
};
const data = (f: Finding) => ({ ...f.data, full: f.data.table ? `${f.data.table}.${f.data.name}` : f.data.name });
export const title = (f: Finding, lang: Lang): string => fill(pick(lang, TITLE[f.rule]), data(f));
export const breakLabel = (f: Finding, lang: Lang): string => pick(lang, BREAK[f.rule]);
export function fix(f: Finding, lang: Lang): string | null {
  if (f.rule === 'route-method') return fill(pick(lang, ['That path accepts {allowed}.', 'Đường dẫn này nhận {allowed}.']), f.data);
  const moved = f.has.find((h) => h.text.startsWith('renamed to '));
  if (moved) return fill(pick(lang, ['It was renamed to {to} at {at}.', 'Đã đổi tên thành {to} tại {at}.']), { to: moved.text.slice(11), at: `${moved.at.file}:${moved.at.line}` });
  const gone = f.has.find((h) => h.text.startsWith('DROP '));
  if (gone) return fill(pick(lang, ['It was removed at {at}.', 'Đã bị xóa tại {at}.']), { at: `${gone.at.file}:${gone.at.line}` });
  if (f.hint) return fill(pick(lang, ['Closest match: {hint}', 'Gần đúng nhất: {hint}']), { hint: f.hint });
  return null;
}
export const WHY: Record<string, T> = {
  word: ['a fixed word meets a route parameter, which may or may not be meant', 'một từ cố định khớp với tham số của route, chưa rõ có chủ ý không'],
  dynamic: ['part of the URL is only known at run time', 'một phần URL chỉ biết khi chạy'], proxy: ['a proxy rewrite could not be read', 'không đọc được quy tắc rewrite của proxy'],
  dispatch: ['the backend dispatches this prefix by itself', 'backend tự điều phối tiền tố này'], foreign: ['handled by a framework this tool does not read', 'do một framework công cụ chưa đọc được xử lý'],
  base: ['the base address is configured outside the repository', 'địa chỉ gốc được cấu hình ngoài repo'], 'no-backend': ['no API was found in this repository', 'không thấy API nào trong repo'],
};
/** Reasons recorded by the SQL reader, which also appear in the JSON output as they are. */
const SQL_VI: Record<string, string> = {
  'one of its tables or columns could not be pinned down': 'có bảng hoặc cột chưa xác định được', 'this SQL is assembled at run time': 'câu SQL được ghép khi chạy', 'this statement has a form the checker does not know': 'dạng câu lệnh chưa hỗ trợ',
  'the database is neither PostgreSQL nor SQL Server': 'database không phải PostgreSQL hay SQL Server', 'the repository mixes SQL dialects': 'repo dùng lẫn nhiều loại SQL', 'part of this SQL is added at run time': 'một phần câu SQL được ghép thêm khi chạy', 'no schema was found in this repository': 'không thấy schema trong repo',
};
export const sqlWhy = (w: string, lang: Lang): string => (lang === 'vi' ? SQL_VI[w] ?? w : w);
export const why = (w: string | undefined, lang: Lang): string => (w?.startsWith('prefix ') ? fill(pick(lang, ['something outside the repository seems to strip {p}; set "proxy" in c2d.config.json', 'có vẻ thứ gì đó ngoài repo cắt {p}; hãy đặt "proxy" trong c2d.config.json']), { p: w.slice(7) }) : WHY[w ?? ''] ? pick(lang, WHY[w!]) : w ?? '');

const UI = {
  broken: ['Where {name} is broken', 'Chỗ đứt trong {name}'], clean: ['{name}: every checked link holds', '{name}: mọi liên kết đã kiểm tra đều khớp'], partly: ['{name}: no breaks in the part that could be checked', '{name}: không thấy chỗ đứt trong phần kiểm tra được'], map: ['How {name} fits together', '{name} ghép với nhau thế nào'],
  summary: ['{breaks} · {links} links verified · {unsure} not certain', '{breaks} · {links} liên kết đã xác minh · {unsure} chưa chắc chắn'], breaks: ['{n} breaks', '{n} chỗ đứt'], one: ['1 break', '1 chỗ đứt'],
  caller: ['CALLER', 'NƠI GỌI'], api: ['API', 'API'], store: ['DATABASE', 'DATABASE'], runtime: ['CODE', 'MÃ NGUỒN'], target: ['EXPECTED ON THE OTHER SIDE', 'ĐẦU BÊN KIA CẦN CÓ'], screens: ['SCREENS', 'MÀN HÌNH'], tables: ['TABLES', 'BẢNG'], through: ['THROUGH', 'ĐI QUA'],
  exists: ['exists', 'đang có'], changed: ['changed at', 'đổi tại'], missing: ['missing', 'không có'], more: ['+{n} more', '+{n} mục nữa'], moreBreaks: ['+{n} more breaks in the report', '+{n} chỗ đứt nữa trong báo cáo'], routes: ['{n} routes', '{n} route'], calls: ['{n} calls', '{n} lời gọi'], unreached: ['no route in this repo reaches it', 'chưa thấy route nào dùng tới'],
  legend: ['Solid boxes exist. Dashed red boxes are expected by the code but missing.', 'Ô liền là thứ đang có. Ô đỏ nét đứt là thứ code cần nhưng không có.'], hidden: ['{n} lighter links are not drawn.', '{n} liên kết nhẹ hơn không được vẽ.'], legendMap: ['Line weight follows the number of links. Red marks a break.', 'Nét càng đậm càng nhiều liên kết. Màu đỏ là chỗ đứt.'],
} satisfies Record<string, T>;
export const ui = (k: keyof typeof UI, lang: Lang, d: Record<string, string | number> = {}): string => fill(pick(lang, UI[k] as T), Object.fromEntries(Object.entries(d).map(([a, b]) => [a, String(b)])));
export function summary(m: Model, lang: Lang): string {
  const n = m.findings.length; const { links, unsure } = tally(m);
  return ui('summary', lang, { breaks: n === 1 ? ui('one', lang) : ui('breaks', lang, { n }), links, unsure });
}
export function tally(m: Model): { links: number; unsure: number } {
  const c = m.coverage; return { links: c.calls.ok + c.queries - c.unsureQueries - m.queries.filter((q) => q.issues.length && !q.unsure).length, unsure: c.calls.unverified + c.unsureQueries + c.opaqueCalls };
}
