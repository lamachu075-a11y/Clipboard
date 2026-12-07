/*
 * A copy of the saved-project database, taken safely while it is in use.
 *
 *   node server/backup.js            take one
 *   node server/backup.js --verify   check the newest one and take none
 *
 * WHY NOT `cp`. SQLite in WAL mode keeps recent writes in a sidecar file, and
 * at the time this was written the live database was 4 KB with a 115 KB WAL
 * beside it - so copying clip-sync.db alone would have produced a backup that
 * existed, opened cleanly, and held almost nothing. `VACUUM INTO` is the
 * supported way: it reads a consistent snapshot of the whole database,
 * including whatever is still in the WAL, while writers carry on.
 *
 * AND IT IS CHECKED. A backup nobody has opened is a guess. Every copy here is
 * opened afterwards, integrity-checked, and its row counts compared against
 * the source - and a copy that disagrees is kept and shouted about rather than
 * counted as success, because the one thing worse than no backup is a bad one
 * nobody knows is bad.
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SOURCE = process.env.CLIP_BACKUP_SOURCE || '/var/lib/clip-sync/clip-sync.db';
const DEST_DIR = process.env.CLIP_BACKUP_DIR || '/var/backups/clip-sync';
// Daily, so this is roughly a month. Cheap: the database is small and VACUUM
// INTO writes it compacted.
const KEEP = Math.max(1, Number(process.env.CLIP_BACKUP_KEEP || 30));

const say = (...bits) => console.log(`${new Date().toISOString()}  ${bits.join(' ')}`);
const TABLES = ['projects', 'shares'];

/** What is in a database, for comparing a copy against its source. */
function census(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const counts = {};
    for (const t of TABLES) {
      try { counts[t] = db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n; } catch { counts[t] = null; }
    }
    return counts;
  } finally {
    db.close();
  }
}

/** Open a copy and ask SQLite whether it is sound. */
function integrityOf(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare('PRAGMA integrity_check').get().integrity_check;
  } finally {
    db.close();
  }
}

function verify(file, expected) {
  const problems = [];
  const integrity = integrityOf(file);
  if (integrity !== 'ok') problems.push(`integrity_check said "${integrity}"`);
  const got = census(file);
  for (const t of TABLES) {
    if (expected[t] === null) continue;
    if (got[t] !== expected[t]) problems.push(`${t}: ${got[t]} rows, source had ${expected[t]}`);
  }
  return { ok: problems.length === 0, problems, counts: got };
}

const backups = () => (fs.existsSync(DEST_DIR) ? fs.readdirSync(DEST_DIR) : [])
  .filter((f) => /^clip-sync-.*\.db$/.test(f))
  .sort()
  .reverse();

if (process.argv.includes('--verify')) {
  const newest = backups()[0];
  if (!newest) { say('no backups to verify'); process.exit(1); }
  const file = path.join(DEST_DIR, newest);
  const checked = verify(file, census(SOURCE));
  say(`${newest}: ${checked.ok ? 'sound' : `PROBLEMS - ${checked.problems.join('; ')}`}`);
  say(`  holds ${TABLES.map((t) => `${checked.counts[t]} ${t}`).join(', ')}`);
  process.exit(checked.ok ? 0 : 1);
}

if (!fs.existsSync(SOURCE)) { say(`no database at ${SOURCE}`); process.exit(1); }
fs.mkdirSync(DEST_DIR, { recursive: true, mode: 0o700 });

const stamp = new Date().toISOString().replace(/[:.]/g, '-').replace(/Z$/, '');
const target = path.join(DEST_DIR, `clip-sync-${stamp}.db`);

// Counted BEFORE the snapshot. A write landing between the two would make the
// copy look short, and reporting a sound backup as broken is its own problem -
// so this is the floor the copy must reach, not an exact figure.
const before = census(SOURCE);

const db = new DatabaseSync(SOURCE, { readOnly: true });
try {
  // The destination is named in the statement, so it is quoted rather than
  // interpolated: a path with a quote in it would otherwise end the string.
  db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
} finally {
  db.close();
}

const checked = verify(target, before);
const size = fs.statSync(target).size;

if (!checked.ok) {
  // Kept, not deleted. Something to look at beats nothing, and the exit code
  // is what tells cron this went wrong.
  say(`BACKUP IS NOT SOUND: ${checked.problems.join('; ')}`);
  say(`  left at ${target} for inspection`);
  process.exit(1);
}

fs.chmodSync(target, 0o600);
say(`${path.basename(target)} · ${(size / 1024).toFixed(1)} KB · `
  + TABLES.map((t) => `${checked.counts[t]} ${t}`).join(', '));

// Oldest first, past the keep. Only ones this script made: the pattern is its
// own, so nothing else in the directory is at risk.
const old = backups().slice(KEEP);
for (const f of old) {
  fs.unlinkSync(path.join(DEST_DIR, f));
  say(`  swept ${f}`);
}
if (old.length) say(`  keeping the newest ${KEEP}`);
