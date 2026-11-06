import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readDataset, writeDataset} from '../api-worker/data.mjs';

function database(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec('CREATE TABLE dataset (id INTEGER PRIMARY KEY, payload TEXT NOT NULL, updated_at TEXT NOT NULL)');
  const metrics = {writes: 0};
  const db = {
    prepare(query) {
      const statement = values => ({
        bind: (...args) => statement(args),
        all: async () => ({results: sql.prepare(query).all(...values)}),
        run() {
          const result = sql.prepare(query).run(...values);
          return {meta: {rows_written: Number(result.changes)}};
        }
      });
      return statement([]);
    },
    async batch(statements) {
      sql.exec('BEGIN');
      try {
        const results = statements.map(s => s.run());
        sql.exec('COMMIT');
        metrics.writes = results.reduce((n, r) => n + r.meta.rows_written, 0);
        return results;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    }
  };
  return {db, sql, metrics};
}

test('unchanged sync, changed pull timestamp and partial changes keep the same complete dataset', async t => {
  const {db, metrics} = database(t);
  const raw = {pull: '05/11/2026 20:00', body: 'x'.repeat(500000)};
  await writeDataset(db, raw);
  const chunks = metrics.writes;
  assert.equal(chunks, 72);
  await writeDataset(db, raw);
  assert.equal(metrics.writes, 0);
  const refreshed = {...raw, pull: '05/11/2026 20:30'};
  await writeDataset(db, refreshed);
  assert.equal(metrics.writes, 1);
  assert.deepEqual(await readDataset(db), refreshed);
  const changed = {...refreshed, body: raw.body.slice(0, 20000) + 'y' + raw.body.slice(20001)};
  await writeDataset(db, changed);
  assert.equal(metrics.writes, 1);
  assert.deepEqual(await readDataset(db), changed);
  // Baseline DELETE + INSERT de los mismos 72 fragmentos: 144 filas por sync.
  console.log(JSON.stringify({fixture: '500000 chars', baselineWritesPerRefresh: chunks * 2,
    optimizedTimestampRefreshWrites: 1, unchangedWrites: 0}));
});

test('a shorter dataset removes stale tails and an empty object remains valid', async t => {
  const {db, sql} = database(t);
  await writeDataset(db, {body: 'x'.repeat(30000)});
  await writeDataset(db, {O: [], L: [], C: [], dict: {}});
  assert.deepEqual(await readDataset(db), {O: [], L: [], C: [], dict: {}});
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM dataset').get().n, 1);
  await writeDataset(db, {});
  assert.deepEqual(await readDataset(db), {});
});

test('a failure rolls back the whole snapshot and a retry replaces it completely', async t => {
  const {db, sql} = database(t);
  const previous = {body: 'x'.repeat(30000)};
  await writeDataset(db, previous);
  sql.exec(`CREATE TRIGGER fail_dataset BEFORE UPDATE ON dataset WHEN NEW.id=1
    BEGIN SELECT RAISE(ABORT, 'simulated failure'); END`);
  const next = {body: 'y'.repeat(15000)};
  await assert.rejects(writeDataset(db, next), /simulated failure/);
  assert.deepEqual(await readDataset(db), previous);
  sql.exec('DROP TRIGGER fail_dataset');
  await writeDataset(db, next);
  assert.deepEqual(await readDataset(db), next);
});
