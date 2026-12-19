// Operator commands. Usage: node dist/src/cli.js <command> [options]
//   migrate  [--db path]                 apply pending schema migrations and print the version
//   seed     [--db path]                 seed the fictional sites into an empty database
//   backup   [--db path] [--dir path]    write a consistent copy and its manifest
//   verify   <backup.db>                 check a backup against its manifest (exit 1 on problems)
//   status   [--db path]                 schema version, row counts and job queue

import path from 'node:path';
import { openDb, schemaVersion, SCHEMA_VERSION } from './server/db.js';
import { Service } from './server/service.js';
import { seed, seedShowcase } from './server/seed.js';
import { createBackup, verifyBackupFile } from './server/admin.js';
import { reconcileDirty } from './server/rollups.js';

const [cmd, ...rest] = process.argv.slice(2);
const opt = (name: string, dflt?: string) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : dflt;
};
const dbPath = opt('db', process.env.EG_DB ?? './data/enterprisegrid.db')!;

function main(): number {
  switch (cmd) {
    case 'migrate': {
      const db = openDb(dbPath);
      console.log(`${dbPath}: schema version ${schemaVersion(db)} (this build expects ${SCHEMA_VERSION})`);
      return 0;
    }
    case 'seed': {
      const svc = new Service(openDb(dbPath));
      if ((svc.one('SELECT count(*) AS n FROM site') as any).n) {
        console.error(`${dbPath} already has data; seed only fills an empty database`);
        return 1;
      }
      const s = seed(svc);
      seedShowcase(svc, s);
      while (reconcileDirty(svc, 5000).remaining > 0);
      console.log(`seeded ${dbPath}. Simulator token (Riverbend): ${s.sourceTokens['sim-rvb-01']}`);
      return 0;
    }
    case 'backup': {
      const svc = new Service(openDb(dbPath));
      const admin = svc.one("SELECT user_id FROM membership WHERE role = 'admin' ORDER BY user_id LIMIT 1") as any;
      const site = svc.one("SELECT site_id FROM membership WHERE role = 'admin' ORDER BY user_id LIMIT 1") as any;
      if (!admin) {
        console.error('no admin in this database');
        return 1;
      }
      const b = createBackup(svc, { userId: admin.user_id, requestId: 'cli' }, site.site_id, path.resolve(opt('dir', process.env.EG_BACKUP_DIR ?? './backups')!));
      console.log(JSON.stringify(b, null, 2));
      return 0;
    }
    case 'verify': {
      const file = rest[0];
      if (!file) {
        console.error('usage: verify <backup.db>');
        return 2;
      }
      const res = verifyBackupFile(file, file.replace(/\.db$/, '.manifest.json'));
      console.log(JSON.stringify(res, null, 2));
      return res.ok ? 0 : 1;
    }
    case 'status': {
      const svc = new Service(openDb(dbPath, { readOnly: true }));
      const n = (t: string) => (svc.one(`SELECT count(*) AS n FROM ${t}`) as any).n;
      console.log(JSON.stringify({ db: dbPath, schemaVersion: schemaVersion(svc.db), sites: n('site'), orders: n('work_order'), samples: n('sample'), jobs: svc.jobs.stats() }, null, 2));
      return 0;
    }
    default:
      console.log('commands: migrate | seed | backup | verify <file> | status   (options: --db path, --dir path)');
      return cmd ? 2 : 0;
  }
}
process.exitCode = main();
