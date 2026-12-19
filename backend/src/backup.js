// Nightly backup: consistent copy of the database + the ad files, keeps the last 14 days.
// Usage: node src/backup.js <data-dir> <backup-dir>
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [dataDir = '/var/lib/routecast', backupDir = '/var/backups/routecast'] = process.argv.slice(2);
fs.mkdirSync(backupDir, { recursive: true });
const stamp = new Date().toISOString().slice(0, 10);

const dbOut = path.join(backupDir, `routecast-db-${stamp}.sqlite`);
fs.rmSync(dbOut, { force: true });
const db = new DatabaseSync(path.join(dataDir, 'routecast.db'));
db.exec(`VACUUM INTO '${dbOut.replace(/'/g, "''")}'`);
db.close();
execFileSync('gzip', ['-f', dbOut]);

const mediaOut = path.join(backupDir, `routecast-media-${stamp}.tar.gz`);
execFileSync('tar', ['-czf', mediaOut, '-C', dataDir, 'media', ...(fs.existsSync(path.join(dataDir, 'docs')) ? ['docs'] : [])]);

const keep = 14 * 86400 * 1000;
for (const f of fs.readdirSync(backupDir)) {
  const p = path.join(backupDir, f);
  if (/^routecast-(db|media)-/.test(f) && Date.now() - fs.statSync(p).mtimeMs > keep) fs.rmSync(p);
}
console.log(`backup ok: ${dbOut}.gz, ${mediaOut}`);
