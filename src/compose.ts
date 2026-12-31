import { posix } from 'node:path';
import { isAlias, isMap, isScalar, isSeq, LineCounter, parseDocument, type Node as YNode } from 'yaml';
import type { Tree } from './files.ts';
import type { Loc } from './js.ts';

export interface Service {
  name: string; at: Loc; project: string; image: string | null;
  /** Directory whose code runs in this container, when the build says so. */
  code: string | null;
  env: Map<string, { value: string | null; at: Loc }>; envUnknown: string | null;
  needs: { on: string; condition: string; at: Loc }[]; names: Set<string>; healthcheck: boolean; mounts: { from: string; at: Loc }[];
}
export interface Compose { services: Service[]; notes: { at: Loc; text: string }[]; files: string[] }

export function readCompose(tree: Tree): Compose {
  const out: Compose = { services: [], notes: [], files: [] };
  for (const f of tree.files) {
    if (!/(^|\/)(docker-)?compose[^/]*\.ya?ml$/.test(f)) continue;
    const lines = new LineCounter(); const doc = parseDocument(tree.read(f), { lineCounter: lines, merge: true, maxAliasCount: 100 } as Parameters<typeof parseDocument>[1]);
    if (doc.errors.length) { out.notes.push({ at: { file: f, line: 1 }, text: doc.errors[0].message.split('\n')[0] }); continue; }
    let data: any; try { data = doc.toJS({ maxAliasCount: 100 }); } catch (e) { out.notes.push({ at: { file: f, line: 1 }, text: (e as Error).message }); continue; }
    if (!data?.services || typeof data.services !== 'object') continue;
    out.files.push(f);
    const project = posix.dirname(f);
    const at = (...path: (string | number)[]): Loc => {
      let n: YNode | null | undefined = doc.contents as YNode; let line = 1;
      for (const p of path) {
        while (isAlias(n)) n = n.resolve(doc);
        if (isMap(n)) { const pair = n.items.find((i) => isScalar(i.key) && String(i.key.value) === String(p)); if (!pair) break; const k = pair.key as YNode; if (k.range) line = lines.linePos(k.range[0]).line; n = pair.value as YNode; }
        else if (isSeq(n)) { n = n.items[Number(p)] as YNode; if (n?.range) line = lines.linePos(n.range[0]).line; }
        else break;
      }
      return { file: f, line };
    };
    for (const [name, raw] of Object.entries<any>(data.services)) {
      const s = raw ?? {}; let svc = out.services.find((x) => x.project === project && x.name === name);
      if (!svc) { svc = { name, at: at('services', name), project, image: null, code: null, env: new Map(), envUnknown: null, needs: [], names: new Set([name]), healthcheck: false, mounts: [] }; out.services.push(svc); }
      if (s.image) svc.image = String(s.image);
      if (s.extends) svc.envUnknown = 'extends another service';
      if (s.build) {
        const ctx = typeof s.build === 'string' ? s.build : s.build.context ?? '.'; const df = typeof s.build === 'object' && s.build.dockerfile ? String(s.build.dockerfile) : 'Dockerfile';
        const dir = posix.normalize(posix.join(project, String(ctx))); const file = posix.normalize(posix.join(dir, df)); const own = posix.dirname(file);
        // A shared context with one Dockerfile per app: the app lives next to its Dockerfile.
        svc.code = own.startsWith(dir === '.' ? '' : dir) && tree.files.some((x) => x.startsWith(own === '.' ? '' : own + '/') && /\.(cs|java|py|[cm]?[jt]sx?|go)$/.test(x)) ? own : dir;
        if (tree.has(file)) for (const [i, l] of tree.read(file).split('\n').entries()) { const m = /^\s*ENV\s+(.*)$/i.exec(l); if (m) for (const k of m[1].matchAll(/(?:^|\s)([A-Za-z_]\w*)(?:=|\s)/g)) if (!svc.env.has(k[1])) svc.env.set(k[1], { value: null, at: { file, line: i + 1 } }); }
      }
      if (Array.isArray(s.environment)) s.environment.forEach((e: unknown, i: number) => { const [k, ...v] = String(e).split('='); svc!.env.set(k, { value: v.length ? v.join('=') : null, at: at('services', name, 'environment', i) }); });
      else for (const [k, v] of Object.entries<any>(s.environment ?? {})) svc.env.set(k, { value: v == null ? null : String(v), at: at('services', name, 'environment', k) });
      for (const e of [s.env_file ?? []].flat()) {
        const p = posix.normalize(posix.join(project, String(e?.path ?? e))); const sample = [p + '.example', p + '.sample', p + '.template'].find((x) => tree.has(x));
        if (sample) for (const [i, l] of tree.read(sample).split('\n').entries()) { const m = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=/.exec(l); if (m && !svc.env.has(m[1])) svc.env.set(m[1], { value: null, at: { file: sample, line: i + 1 } }); }
        svc.envUnknown = `${posix.basename(p)} is not read`;
      }
      if (Array.isArray(s.depends_on)) s.depends_on.forEach((d: unknown, i: number) => svc!.needs.push({ on: String(d), condition: 'service_started', at: at('services', name, 'depends_on', i) }));
      else for (const [d, v] of Object.entries<any>(s.depends_on ?? {})) svc.needs.push({ on: d, condition: v?.condition ?? 'service_started', at: at('services', name, 'depends_on', d) });
      for (const n of [s.container_name, s.hostname]) if (n) svc.names.add(String(n));
      for (const n of Object.values<any>(Array.isArray(s.networks) ? {} : s.networks ?? {})) for (const a of n?.aliases ?? []) svc.names.add(String(a));
      for (const h of Array.isArray(s.extra_hosts) ? s.extra_hosts : Object.keys(s.extra_hosts ?? {})) svc.names.add(String(h).split(/[:=]/)[0]);
      for (const l of s.links ?? []) svc.names.add(String(l).split(':').at(-1)!);
      if (s.healthcheck && !s.healthcheck.disable) svc.healthcheck = true;
      (s.volumes ?? []).forEach((v: any, i: number) => { const src = typeof v === 'string' ? v.split(':')[0] : v?.type === 'bind' ? v.source : null; if (src && /^\.{1,2}(\/|$)/.test(src)) svc!.mounts.push({ from: posix.normalize(posix.join(project, src)), at: at('services', name, 'volumes', i) }); });
    }
  }
  for (const s of out.services) if (!s.code && s.image) { const twin = out.services.find((o) => o !== s && o.project === s.project && o.code && o.image === s.image); if (twin) s.code = twin.code; }
  return out;
}

/** Host names mentioned in a connection string or URL. Values with variables in the host are skipped. */
export function hostsIn(value: string): string[] {
  const v = value.replace(/\$\{\w+:?-([^{}]*)\}/g, '$1').replace(/\$\{[^}]*\}|\$\w+/g, '\0'); const out: string[] = [];
  for (const m of v.matchAll(/[a-z][a-z0-9+.-]*:\/\/(?:[^/@\s]*@)?([^/:?#\s,;"']+)/gi)) out.push(m[1]);
  for (const m of v.matchAll(/(?:^|[;\s])(?:Host|Server|Data Source|Address)\s*=\s*(?:tcp:)?([^;,:\s]+)/gi)) out.push(m[1]);
  const bare = /^([A-Za-z][\w.-]*):(\d{2,5})(?:$|[,/])/.exec(v); if (bare) out.push(bare[1]);
  return [...new Set(out)].filter((h) => !h.includes('\0') && /^[A-Za-z][\w-]*$/.test(h) && !/^(localhost|host|gateway)$/i.test(h));
}
