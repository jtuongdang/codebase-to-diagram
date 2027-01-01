import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'bin', 'obj', 'target', 'vendor', 'coverage', '.next', '.nuxt', '.venv', 'venv', '__pycache__', '.c2d', '.idea', '.vs']);
/** Tests call wrong URLs and query missing columns on purpose. */
const TEST = /(^|\/)(__tests__|__mocks__|tests?|e2e|spec|cypress|playwright|[^/]*\.?(Unit|Integration)?Tests?)\/|\.(test|spec|stories)\.[cm]?[jt]sx?$|(^|\/)test_[^/]*\.py$|(Tests?|IT)\.(cs|java)$/;
const MAX = 1_500_000;

export interface Tree { root: string; files: string[]; read(path: string): string; skipped: { path: string; why: string }[]; has(path: string): boolean }

export function isTest(path: string): boolean { return TEST.test(path); }

/** SQL Server Management Studio saves scripts as UTF-16. */
export function decode(b: Buffer): string {
  const text = b[0] === 0xff && b[1] === 0xfe ? b.toString('utf16le') : b[0] === 0xfe && b[1] === 0xff ? Buffer.from(b.subarray(0, b.length & ~1)).swap16().toString('utf16le') : b.toString('utf8');
  return text.replace(/^\uFEFF/, '');
}

/** Lists the repository. Only names are listed for `.env` files; their contents are never read. */
export function openTree(root: string, exclude: string[] = []): Tree {
  root = realpathSync(root);
  const skipped: Tree['skipped'] = [];
  let names: string[] | null = null;
  try {
    // fsmonitor is the one setting that lets a repository run a program during ls-files.
    names = execFileSync('git', ['-c', 'core.fsmonitor=false', '-C', root, 'ls-files', '-co', '--exclude-standard', '-z'], { maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString().split('\0').filter(Boolean);
  } catch { /* not a git checkout */ }
  if (!names?.length) {
    names = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(join(dir, e.name)); }
        else if (e.isFile()) names!.push(relative(root, join(dir, e.name)).split(sep).join('/'));
      }
    };
    walk(root);
  }
  const drop = exclude.map((x) => x.replace(/^\.\//, '').replace(/\/+$/, ''));
  const files = [...new Set(names)].filter((n) => {
    if (n.split('/').some((p) => SKIP_DIRS.has(p))) return false;
    if (drop.some((d) => n === d || n.startsWith(d + '/'))) return false;
    try {
      const st = lstatSync(join(root, n));
      if (!st.isFile()) { if (st.isSymbolicLink()) skipped.push({ path: n, why: 'symlink' }); return false; }
      if (st.size > MAX) { if (/\.(cs|java|py|[cm]?[jt]sx?|sql)$/.test(n)) skipped.push({ path: n, why: 'too large' }); return false; }
      return true;
    } catch { return false; }
  }).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const set = new Set(files); const cache = new Map<string, string>();
  return {
    root, files, skipped, has: (p) => set.has(posix.normalize(p)),
    read(p) {
      p = posix.normalize(p);
      if (!set.has(p)) throw new Error('file outside the scan');
      if (/(^|\/)\.env(\.(?!example$|sample$|template$)[^/]*)?$/.test(p)) throw new Error('refusing to read ' + p);
      let t = cache.get(p);
      if (t === undefined) { t = decode(readFileSync(join(root, p))); cache.set(p, t); }
      return t;
    },
  };
}
