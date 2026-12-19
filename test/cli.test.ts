import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');
const run = (...args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args], { encoding: 'utf8', env: { ...process.env, EG_DB: '' } });

test('cli: migrate, seed, status, backup and verify on a file database', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-cli-'));
  const db = path.join(dir, 'eg.db');
  const m = run('migrate', '--db', db);
  assert.equal(m.status, 0, m.stderr);
  assert.match(m.stdout, /schema version 2/);
  const s = run('seed', '--db', db);
  assert.equal(s.status, 0, s.stderr);
  assert.match(s.stdout, /Simulator token/);
  assert.equal(run('seed', '--db', db).status, 1, 'seed refuses a database that has data');
  const st = JSON.parse(run('status', '--db', db).stdout);
  assert.equal(st.sites, 2);
  assert.ok(st.orders > 20 && st.samples > 1000);
  const b = run('backup', '--db', db, '--dir', path.join(dir, 'bak'));
  assert.equal(b.status, 0, b.stderr);
  const file = path.join(dir, 'bak', JSON.parse(b.stdout).file);
  const v = run('verify', file);
  assert.equal(v.status, 0, v.stdout);
  assert.equal(JSON.parse(v.stdout).ok, true);
  fs.appendFileSync(file, Buffer.from('x'));
  assert.equal(run('verify', file).status, 1);
  assert.equal(run('verify').status, 2);
  assert.equal(run('nonsense').status, 2);
});
