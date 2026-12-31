#!/usr/bin/env node
/**
 * A new database, made by the migrations, must have every table and column that
 * schema/schema.js declares. A column that only the schema has works for nobody
 * who upgrades, and nothing says so until a query names it.
 *
 *   node scripts/auto-migrate.mjs && node scripts/check-schema-columns.mjs
 *
 * Reads DATABASE_URL. Changes nothing.
 */
import { is } from 'drizzle-orm';
import { PgTable, getTableConfig } from 'drizzle-orm/pg-core';
import postgres from 'postgres';
import * as schema from '../schema/schema.js';

const sql = postgres(process.env.DATABASE_URL, { max: 1 });
const rows = await sql`SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema()`;
const [{ vectors }] = await sql`SELECT count(*)::int AS vectors FROM pg_extension WHERE extname = 'vector'`;
await sql.end();

const present = new Set(rows.map((row) => `${row.table_name}.${row.column_name}`));
// The migrations leave out a table with embeddings when the database has no pgvector.
const needsVectors = (table) => table.columns.some((column) => column.getSQLType().startsWith('vector'));
const tables = Object.values(schema).filter((value) => is(value, PgTable)).map(getTableConfig);
const missing = tables.filter((table) => vectors > 0 || !needsVectors(table)).flatMap((table) => table.columns.map((column) => `${table.name}.${column.name}`)).filter((name) => !present.has(name));

if (tables.length === 0 || missing.length > 0) {
  console.error(`The migrations do not create: ${missing.join(', ') || 'anything, no table was found in schema/schema.js'}`);
  console.error('Add a migration in drizzle/ (npm run db:generate), then run npm run db:migrate.');
  process.exit(1);
}
console.log(`the migrations create every column of the ${tables.length} tables in schema/schema.js`);
