import type { Tree } from './files.ts';
import { isTest } from './files.ts';
import type { Schema } from './sql.ts';

/**
 * Schemas declared through an ORM. Table names are read so that a query is not accused of using a missing
 * table; columns stay open, because naming conventions decide them outside the file.
 */
export function ormTables(tree: Tree, schema: Schema): void {
  const known = (name: string, file: string, line: number) => {
    if (schema.table(name)) return;
    schema.tables.set(schema.key(name), { name, at: { file, line }, columns: new Map(), dropped: new Map(), open: 'declared through an ORM', view: false });
  };
  const snapshot = tree.files.some((f) => /ModelSnapshot\.cs$/.test(f));
  // Attributes may sit in a different project from the DbContext, so C# is read in two passes.
  const files = [...tree.files.filter((f) => /\.cs$/.test(f) && !isTest(f) && /\[Table\(/.test(tree.read(f))), ...tree.files];
  for (const f of files) {
    if (!/\.(cs|java|kt|py|[cm]?[jt]s|prisma|rb|xml|ya?ml)$/.test(f) || isTest(f)) continue;
    const t = tree.read(f); const line = (i: number) => t.slice(0, i).split('\n').length;
    const each = (re: RegExp, use: (m: RegExpExecArray) => void) => { for (let m; (m = re.exec(t));) use(m); };
    const names = (re: RegExp) => each(re, (m) => known(m[1], f, line(m.index)));
    if (/\.cs$/.test(f)) {
      names(/\[Table\(\s*"([^"]+)"/g); each(/\[Table\(\s*"([^"]+)"[^\]]*\](?:\s*\[[^\]]*\])*[^;{]*?\b(?:class|record)\s+(\w+)/g, (m) => { if (!schema.entities.has(m[2])) schema.entities.set(m[2], m[1]); }); names(/\.ToTable\(\s*"([^"]+)"/g); names(/migrationBuilder\.CreateTable\(\s*name:\s*"([^"]+)"/g);
      if (!snapshot) each(/\bDbSet<(\w+)>\s+(\w+)/g, (m) => { if (!schema.entities.has(m[1])) schema.unread.push({ at: { file: f, line: line(m.index) }, what: 'EF Core model without a migration snapshot' }); });
    } else if (/\.(java|kt)$/.test(f)) {
      names(/@Table\([^)]*\bname\s*=\s*"([^"]+)"/g);
      each(/@Entity\b(?![\s\S]{0,300}@Table\([^)]*name)/g, (m) => schema.unread.push({ at: { file: f, line: line(m.index) }, what: 'JPA entity with an implicit table name' }));
    } else if (/\.py$/.test(f)) {
      names(/__tablename__\s*=\s*["'](\w+)["']/g); names(/op\.create_table\(\s*["'](\w+)["']/g); names(/\bdb_table\s*=\s*["'](\w+)["']/g);
      each(/class\s+\w+\(\s*(?:models\.Model|SQLModel\s*,\s*table=True)/g, (m) => schema.unread.push({ at: { file: f, line: line(m.index) }, what: 'ORM model with an implicit table name' }));
    } else if (/\.prisma$/.test(f)) {
      each(/^\s*model\s+(\w+)\s*\{([\s\S]*?)^\s*\}/gm, (m) => known(/@@map\("([^"]+)"\)/.exec(m[2])?.[1] ?? m[1], f, line(m.index)));
    } else if (/\.(xml|ya?ml)$/.test(f)) {
      if (/databaseChangeLog/.test(t)) schema.unread.push({ at: { file: f, line: 1 }, what: 'Liquibase changelog' });
    } else if (/\.rb$/.test(f)) names(/\bcreate_table\s+[:"'](\w+)/g);
    else {
      names(/\b(?:pgTable|createTable)\(\s*["'`](\w+)["'`]/g); names(/@Entity\(\s*(?:\{\s*name:\s*)?["'`](\w+)["'`]/g);
      each(/@Entity\(\s*\)|sequelize\.define\(|\bextends Model\b/g, (m) => schema.unread.push({ at: { file: f, line: line(m.index) }, what: 'ORM model with an implicit table name' }));
    }
  }
}
