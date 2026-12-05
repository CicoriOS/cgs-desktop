import { Database } from "bun:sqlite";

const [file, sql, encoded] = process.argv.slice(2);
const db = new Database(file, { readonly: true });
try {
  // The broker restricts SQL to reads. SQLite is also explicitly read-only and extension loading stays disabled.
  db.exec("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF;");
  const rows = [];
  let bytes = 0;
  for (const row of db.query(sql).iterate(...JSON.parse(encoded))) {
    const item = JSON.stringify(row, (_, value) => typeof value === "bigint" ? String(value) : value);
    bytes += item.length;
    if (rows.length === 1000 || bytes > 1024 * 1024) throw new Error("SQLite result exceeds the plugin limit");
    rows.push(item);
  }
  process.stdout.write(`[${rows.join(",")}]\n`);
} finally {
  db.close();
}
