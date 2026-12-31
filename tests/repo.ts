import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after } from 'node:test';
import { analyze, type Config, type Finding, type Model } from '../src/analyze.ts';

const made: string[] = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

export type Files = Record<string, string>;
export function repo(files: Files, from?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'c2d-')); made.push(dir);
  if (from) cpSync(from, dir, { recursive: true });
  for (const [p, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), text); }
  return dir;
}
export const scan = (files: Files, config?: Config): Promise<Model> => analyze(repo(files), config);
export const rules = (m: Model): string[] => m.findings.map((f) => `${f.rule}:${label(f)}`).sort();
const label = (f: Finding) => (f.rule.startsWith('route') || f.rule.startsWith('proxy') ? f.data.call : f.data.table && f.rule === 'column-missing' ? `${f.data.table}.${f.data.name}` : f.data.name);
export const calls = (m: Model): string[] => m.calls.map((c) => `${c.path} ${c.status}`).sort();
export const routes = (m: Model): string[] => m.routes.map((r) => r.label).sort();

/** A minimal ASP.NET API, for tests about the calling side. */
export const api = (...maps: string[]): string => `var app = WebApplication.CreateBuilder(args).Build();\n${maps.join('\n')}\napp.Run();\n`;
