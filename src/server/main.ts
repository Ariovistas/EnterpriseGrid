import { openDb } from './db.js';
import { Service } from './service.js';
import { seed, seedShowcase } from './seed.js';
import { createApp } from './app.js';
import { reconcileDirty } from './rollups.js';
import { tick } from './worker.js';
import { randomUUID } from 'node:crypto';

const port = Number(process.env.PORT ?? 8790);
const host = process.env.HOST ?? '127.0.0.1';

// Fresh in-memory database each start, seeded with two fictional sites.
// Set EG_DB=./data/enterprisegrid.db to keep data between runs.
const dbPath = process.env.EG_DB ?? ':memory:';
const db = openDb(dbPath);
const svc = new Service(db);
const fresh = !(db.prepare('SELECT count(*) AS n FROM site').get() as { n: number }).n;
let token = process.env.EG_SIM_TOKEN;
if (fresh) {
  const t0 = Date.now();
  const s = seed(svc);
  seedShowcase(svc, s, { hours: Number(process.env.EG_SEED_HOURS ?? 24), days: Number(process.env.EG_SEED_DAYS ?? 21) });
  token = s.sourceTokens['sim-rvb-01'];
  while (reconcileDirty(svc, 5000).remaining > 0);
  console.log(`Seeded fictional sites in ${Date.now() - t0} ms.`);
}

const app = createApp(svc, { simulatorToken: token });
// The labeled simulator adds one reading per channel every 10 seconds.
if (token && process.env.EG_SIMULATOR !== 'off') setInterval(() => app.locals.simTick(), 10_000).unref();
// Background jobs (planner, rollups, retention, journal pruning, exports) in this process.
const owner = `worker-${randomUUID().slice(0, 8)}`;
if (process.env.EG_WORKER !== 'off') {
  setInterval(() => {
    try {
      tick(svc, owner);
    } catch (e) {
      console.error('worker tick failed:', e);
    }
  }, 5_000).unref();
}

const server = app.listen(port, host, () => {
  console.log(`EnterpriseGrid on http://${host}:${port}/  (data: ${dbPath === ':memory:' ? 'in memory, reset on restart' : dbPath})`);
  if (fresh) console.log(`Simulator source token for POST /api/v1/ingest (labeled simulator, Riverbend): ${token}`);
  console.log('Advisory only: simulated telemetry, no equipment control.');
});
const stop = () => server.close(() => process.exit(0));
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
