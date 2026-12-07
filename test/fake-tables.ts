/**
 * An in-memory stand-in for the project tables client that knows the real schema: it parses the CREATE TABLE statements in
 * migrations/ and throws on a table or a column the migrations do not define, so a write the schema cannot take fails the test.
 * Upsert merges the given columns into the row with the same conflict target, as the gateway does; query takes an equality filter.
 */
import { readdirSync, readFileSync } from "node:fs";

type Row = Record<string, unknown>;

function loadSchema(): Map<string, { columns: Set<string>; pk: string[] }> {
  const dir = new URL("../migrations/", import.meta.url);
  const out = new Map<string, { columns: Set<string>; pk: string[] }>();
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".up.sql")).sort()) {
    const sql = readFileSync(new URL(f, dir), "utf8").replace(/--.*$/gm, "");
    for (const m of sql.matchAll(/CREATE TABLE (\w+) \(([\s\S]*?)\n\);/g)) {
      const columns = new Set<string>();
      let pk: string[] = [];
      for (const raw of (m[2] ?? "").split("\n")) {
        const line = raw.trim().replace(/,$/, "");
        const composite = /^PRIMARY KEY \(([^)]+)\)/.exec(line);
        if (composite) { pk = (composite[1] ?? "").split(",").map((c) => c.trim()); continue; }
        const col = /^(\w+)\s+\w+/.exec(line);
        if (col) {
          columns.add(col[1] ?? "");
          if (/PRIMARY KEY/.test(line)) pk = [col[1] ?? ""];
        }
      }
      out.set(m[1] ?? "", { columns, pk });
    }
  }
  return out;
}

const SCHEMA = loadSchema();
export const SCHEMA_TABLES: ReadonlyArray<string> = [...SCHEMA.keys()];

export class FakeTables {
  readonly data = new Map<string, Row[]>();
  readonly writes: Array<{ table: string; values: Row }> = [];
  failOn: string | undefined;

  constructor() {
    for (const t of SCHEMA.keys()) this.data.set(t, []);
  }

  private table(name: string): { rows: Row[]; columns: Set<string>; pk: string[] } {
    const s = SCHEMA.get(name);
    if (s === undefined) throw new Error(`no such table in migrations: ${name}`);
    return { rows: this.data.get(name) ?? [], columns: s.columns, pk: s.pk };
  }

  async upsert(name: string, row: Row, opts: { conflictTarget: string[] }): Promise<{ rowCount: number }> {
    if (this.failOn === name) throw new Error(`injected failure on ${name}`);
    const t = this.table(name);
    for (const c of Object.keys(row)) if (!t.columns.has(c)) throw new Error(`no such column ${name}.${c}`);
    if (JSON.stringify([...opts.conflictTarget].sort()) !== JSON.stringify([...t.pk].sort())) {
      throw new Error(`conflictTarget ${opts.conflictTarget.join(",")} is not the primary key of ${name} (${t.pk.join(",")})`);
    }
    for (const c of t.pk) if (row[c] === undefined) throw new Error(`primary key column ${name}.${c} missing`);
    this.writes.push({ table: name, values: { ...row } });
    const hit = t.rows.find((r) => t.pk.every((c) => r[c] === row[c]));
    if (hit !== undefined) Object.assign(hit, row);
    else t.rows.push({ ...row });
    return { rowCount: 1 };
  }

  async query(name: string, filter: Row = {}, opts: { limit?: number } = {}): Promise<{ rows: Row[] }> {
    const t = this.table(name);
    const rows = t.rows.filter((r) => Object.entries(filter).every(([k, v]) => r[k] === v));
    return { rows: opts.limit === undefined ? rows : rows.slice(0, opts.limit) };
  }

  rows(name: string): Row[] { return this.data.get(name) ?? []; }
}
