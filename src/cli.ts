#!/usr/bin/env node
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { analyze, type Config, type Model } from './analyze.ts';
import { drawBreaks, drawMap } from './draw.ts';
import { fix, title, type Lang } from './i18n.ts';
import { githubReport, jsonReport, plain, textReport } from './report.ts';
import { problems, toSvg, type Scene } from './scene.ts';

const HELP = `codebase-to-diagram finds where the layers of a repository no longer agree, and draws the break.

  c2d check [path]            compare frontend, API, database and Compose; exit 1 on a break
  c2d draw  [path] -o out.svg draw the breaks (or the whole map when nothing is broken)
  c2d map   [path] -o out.svg draw screens, API areas and tables
  c2d explain <id> [path]     show the evidence for one finding
  c2d accept [path]           record today's findings, so that check only fails on new ones

Options
  -o, --out <file>      where to write the drawing (default c2d.svg)
      --svg <file>      with check: also write the drawing
      --json [x.json]   machine-readable result, to stdout when no file is given
      --format <kind>   text (default) or github
      --strict          warnings also fail the check
      --lang <en|vi>    language of messages and drawings
  -v, --version         print the version
  -h, --help            print this help

Exit codes: 0 no breaks, 1 breaks found, 2 the tool could not run.
Nothing in the repository is executed, and nothing is sent anywhere.`;

const BASELINE = 'c2d.baseline.json', CONFIG = 'c2d.config.json';
class Usage extends Error {}

/** Writes through a temporary file, so an interrupted run never leaves half a drawing. */
function save(file: string, data: string): void {
  const path = resolve(file); mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(tmp, data, { flag: 'wx', mode: 0o600 });
  try { renameSync(tmp, path); } catch (error) { unlinkSync(tmp); throw error; }
}
function readJson<T>(file: string): T | null {
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isFile()) throw new Usage(`${file} must be a regular JSON file`);
  try { return JSON.parse(readFileSync(file, 'utf8')) as T; } catch { throw new Usage(`Cannot read valid JSON from ${file}`); }
}
function config(root: string): Config {
  const c = readJson<Config>(join(root, CONFIG)) ?? {};
  const list = (v: unknown) => v === undefined || (Array.isArray(v) && v.every((x) => typeof x === 'string'));
  if (!list(c.exclude) || !list(c.ignore)) throw new Usage(`${CONFIG}: "exclude" and "ignore" must be lists of strings`);
  if (c.proxy !== undefined && (typeof c.proxy !== 'object' || c.proxy === null || !Object.entries(c.proxy).every(([k, v]) => k.startsWith('/') && typeof v === 'string'))) throw new Usage(`${CONFIG}: "proxy" must map a path prefix to its replacement, for example {"/api": ""}`);
  return c;
}
function draw(scene: Scene, file: string): void {
  const bad = problems(scene); if (bad.length) process.stderr.write(`c2d: the drawing has ${bad.length} layout problem(s), please report this: ${plain(bad[0])}\n`);
  save(file, toSvg(scene));
}

async function main(argv: string[]): Promise<number> {
  // `--json` may stand alone, which parseArgs cannot express.
  const args = argv.flatMap((a, i) => (a === '--json' && (argv[i + 1] === undefined || (argv[i + 1].startsWith('-') && argv[i + 1] !== '-') || !/\.json$|^-$/.test(argv[i + 1])) ? ['--json=-'] : [a]));
  let parsed; try {
    parsed = parseArgs({ args, allowPositionals: true, options: { out: { type: 'string', short: 'o' }, svg: { type: 'string' }, json: { type: 'string' }, format: { type: 'string', default: 'text' }, strict: { type: 'boolean' }, lang: { type: 'string', default: 'en' }, version: { type: 'boolean', short: 'v' }, help: { type: 'boolean', short: 'h' } } });
  } catch (e) { throw new Usage((e as Error).message); }
  const { values: v, positionals } = parsed;
  if (v.version) { process.stdout.write(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version + '\n'); return 0; }
  if (v.help || !positionals.length) { process.stdout.write(HELP + '\n'); return v.help ? 0 : 2; }
  if (v.lang !== 'en' && v.lang !== 'vi') throw new Usage('--lang must be en or vi');
  if (v.format !== 'text' && v.format !== 'github') throw new Usage('--format must be text or github');
  const lang: Lang = v.lang; const [command, ...rest] = positionals;
  if (!['check', 'draw', 'map', 'explain', 'accept'].includes(command)) throw new Usage(`unknown command "${command}"`);
  const wanted = command === 'explain' ? rest.shift() : undefined; if (command === 'explain' && !wanted) throw new Usage('explain needs a finding id');
  if (rest.length > 1) throw new Usage(`unexpected argument "${rest[1]}"`);
  const root = resolve(rest[0] ?? '.'); if (!existsSync(root) || !statSync(root).isDirectory()) throw new Usage(`${root} is not a directory`);

  const m: Model = await analyze(root, config(root));
  if (!m.coverage.files) throw new Usage(`${root} has no source files this tool can read`);
  if (command === 'accept') {
    save(join(root, BASELINE), JSON.stringify({ version: 1, accepted: m.findings.map((f) => ({ id: f.id, title: title(f, 'en') })).sort((a, b) => a.id.localeCompare(b.id)) }, null, 2) + '\n');
    process.stdout.write(`${BASELINE}: ${m.findings.length}\n`); return 0;
  }
  const accepted = new Set((readJson<{ accepted?: { id: string }[] }>(join(root, BASELINE))?.accepted ?? []).map((a) => a.id));
  if (command === 'explain') {
    const f = m.findings.find((x) => x.id === wanted); if (!f) throw new Usage(`no finding ${wanted} in ${root}`);
    // Use the same evidence as the report. A source line can contain unrelated credentials.
    const field = (value: string) => plain(value).replace(/[\r\n\t]/g, ' ');
    const line = (k: string, e: { at: { file: string; line: number }; text: string }) =>
      `${k} ${field(e.at.file)}:${e.at.line}\n    ${field(e.text)}`;
    process.stdout.write([field(title(f, lang)), ...f.wants.map((w) => line('wants', w)), ...f.has.map((h) => line('found', h)), ...f.routes.map((r) => `route ${field(r)}`), ...f.screens.map((s) => `screen ${field(s)}`), field(fix(f, lang) ?? '')].filter(Boolean).join('\n') + '\n'); return 0;
  }
  if (command === 'draw' || command === 'map') { const file = v.out ?? 'c2d.svg'; draw(command === 'map' ? drawMap(m, lang) : drawBreaks(m, lang), file); process.stdout.write(file + '\n'); return 0; }

  const before = m.findings.length; m.findings = m.findings.filter((f) => !accepted.has(f.id));
  const drawing = v.svg ?? v.out; if (drawing) draw(drawBreaks(m, lang), drawing);
  const json = v.json !== undefined ? jsonReport(m, lang) : null;
  if (json && v.json !== '-') save(v.json!, json);
  if (json && v.json === '-') process.stdout.write(json);
  else process.stdout.write(v.format === 'github' ? githubReport(m, lang) : textReport(m, lang, !!process.stdout.isTTY && !process.env.NO_COLOR, before - m.findings.length));
  return m.findings.some((f) => f.level === 'error' || v.strict) ? 1 : 0;
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e: Error) => {
  process.stderr.write(e instanceof Usage ? `c2d: ${plain(e.message)}\nRun "c2d --help" for usage.\n` : `c2d: ${plain(e.stack ?? e.message)}\n`); process.exitCode = 2;
});
