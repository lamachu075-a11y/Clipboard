/*
 * Saved projects, shared between every browser that holds the same key.
 *
 *   node server/sync.js
 *
 * The app keeps its projects in IndexedDB, which is per browser, per profile,
 * per machine - so a project saved on a laptop does not exist on a phone, and
 * clearing site data destroys it with no copy anywhere. This is the copy
 * somewhere else.
 *
 * WHO SEES WHAT. clip.gltools.pro is public and has no accounts, so "sync"
 * without an answer to that question means every visitor on the internet
 * sharing one library. The answer here is a capability: a workspace key, held
 * by the browser and sent with every request. Whoever has the key shares the
 * library; whoever does not sees nothing and cannot enumerate anything.
 *
 * The key is never stored. What is stored is sha256(key), so a copy of this
 * database is not a list of keys to anybody's projects - the same reason the
 * ledger stores a hash of a refresh token rather than the token.
 *
 * DELETES ARE TOMBSTONES, and that is not tidiness. Without them a project
 * deleted on one device is restored by the next device that pushes, because a
 * device that never heard about the delete still has the project and no reason
 * not to send it. The tombstone is what makes a delete stick.
 */

import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.CLIP_SYNC_PORT || 8788);
const HOST = process.env.CLIP_SYNC_HOST || '127.0.0.1';
const DATA_DIR = process.env.CLIP_SYNC_DATA || path.join(here, '..', 'data');
const DB_PATH = process.env.CLIP_SYNC_DB || path.join(DATA_DIR, 'clip-sync.db');

// A key shorter than this is not a secret, it is a guess away from being one.
const MIN_KEY = 16;
// One project, as JSON. 5000 rows is the app's own ceiling; this is generous
// against that and still small enough that a runaway client cannot fill a disk.
const MAX_BODY = 8 * 1024 * 1024;
// Per workspace, so one key cannot be used to store a library without end.
const MAX_PROJECTS = Number(process.env.CLIP_SYNC_MAX_PROJECTS || 500);
// How long a tombstone is kept. Past this, a device that has been offline
// longer than this and still holds the project would restore it - which is
// why this is generous rather than tidy.
const TOMBSTONE_DAYS = Number(process.env.CLIP_SYNC_TOMBSTONE_DAYS || 180);

/* --------------------------------- storage -------------------------------- */

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA busy_timeout = 5000');
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA synchronous = NORMAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS projects (
    workspace   TEXT NOT NULL,
    id          TEXT NOT NULL,
    name        TEXT NOT NULL DEFAULT '',
    created_at  INTEGER NOT NULL DEFAULT 0,
    -- The app's own savedAt, and the whole of the conflict rule: a push older
    -- than what is here is refused rather than applied. Last write wins, and
    -- "last" is the client's clock because it is the client that edited.
    saved_at    INTEGER NOT NULL DEFAULT 0,
    row_count   INTEGER NOT NULL DEFAULT 0,
    doc         TEXT NOT NULL,
    -- When this row was last touched HERE. Pulls are "everything since", and
    -- that has to be the server's clock: client clocks disagree, and a device
    -- an hour behind would never see its own pushes come back.
    updated_at  INTEGER NOT NULL,
    deleted_at  INTEGER,
    PRIMARY KEY (workspace, id)
  );
  CREATE INDEX IF NOT EXISTS idx_projects_since ON projects(workspace, updated_at);

  -- One project, handed to somebody who has no workspace key.
  --
  -- A share is a capability of its own and deliberately narrower than the
  -- workspace key: it opens ONE project, read-only, and revoking it takes that
  -- back without touching anything else. Giving somebody the workspace key to
  -- show them one table would hand over the whole library and every project
  -- added to it afterwards.
  CREATE TABLE IF NOT EXISTS shares (
    id          TEXT PRIMARY KEY,
    workspace   TEXT NOT NULL,
    project_id  TEXT NOT NULL,
    -- sha256 of the secret, never the secret. The id is public - it travels in
    -- the path - and the secret is what proves the holder was given the link.
    secret_hash TEXT NOT NULL,
    label       TEXT NOT NULL DEFAULT '',
    created_at  INTEGER NOT NULL,
    revoked_at  INTEGER,
    opened_at   INTEGER,
    opens       INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_shares_workspace ON shares(workspace, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_shares_project ON shares(workspace, project_id);
`);

const nowMs = () => Date.now();
const sha256 = (value) => crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
const workspaceOf = (key) => sha256(key);

/* ---------------------------------- http ---------------------------------- */

const json = (res, status, body) => {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      // Refused as it arrives rather than after it has all been held in memory.
      if (size > MAX_BODY) { reject(Object.assign(new Error('That project is too large.'), { status: 413 })); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('That was not JSON.'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

/**
 * The workspace this request belongs to, or null.
 *
 * A header, never the query string: a key in a URL ends up in access logs, in
 * Referer headers on the way out, and in whatever a browser syncs about the
 * tabs you have open.
 */
function workspaceFor(req) {
  const key = String(req.headers['x-workspace-key'] || '').trim();
  if (key.length < MIN_KEY) return null;
  return workspaceOf(key);
}

const summaryOf = (row) => ({
  id: row.id,
  name: row.name,
  createdAt: row.created_at,
  savedAt: row.saved_at,
  rowCount: row.row_count,
});

/* --------------------------------- routes --------------------------------- */

const routes = [
  // `open` means no workspace key. Health says the service is up and nothing
  // about anybody's projects; a share is authenticated by its own secret, so
  // demanding a workspace key for it would defeat the whole point.
  ['GET', /^\/api\/health$/, () => ({ ok: true, at: new Date().toISOString() }), { open: true }],

  // Everything that has changed since a moment, which is how a client catches
  // up without asking for projects it already has. Tombstones come back in the
  // same answer - a delete is a change like any other.
  ['GET', /^\/api\/projects$/, (ctx) => {
    const since = Number(ctx.query.since || 0) || 0;
    const rows = db.prepare(
      'SELECT * FROM projects WHERE workspace = ? AND updated_at > ? ORDER BY updated_at',
    ).all(ctx.workspace, since);
    return {
      now: nowMs(),
      projects: rows.filter((r) => !r.deleted_at).map(summaryOf),
      deleted: rows.filter((r) => r.deleted_at).map((r) => ({ id: r.id, deletedAt: r.deleted_at })),
    };
  }],

  ['GET', /^\/api\/projects\/([^/]+)$/, (ctx) => {
    const row = db.prepare('SELECT * FROM projects WHERE workspace = ? AND id = ?')
      .get(ctx.workspace, ctx.params[0]);
    if (!row) throw Object.assign(new Error('No such project.'), { status: 404 });
    if (row.deleted_at) throw Object.assign(new Error('That project was deleted.'), { status: 410 });
    return { project: JSON.parse(row.doc), savedAt: row.saved_at };
  }],

  ['PUT', /^\/api\/projects\/([^/]+)$/, (ctx) => {
    const id = ctx.params[0];
    const doc = ctx.body && ctx.body.project;
    if (!doc || typeof doc !== 'object') throw Object.assign(new Error('Send the project as `project`.'), { status: 400 });
    if (String(doc.id) !== id) throw Object.assign(new Error('The project id does not match the address.'), { status: 400 });

    const savedAt = Number(doc.savedAt) || 0;
    if (!savedAt) throw Object.assign(new Error('A project needs a savedAt.'), { status: 400 });

    const held = db.prepare('SELECT saved_at, deleted_at FROM projects WHERE workspace = ? AND id = ?')
      .get(ctx.workspace, id);

    // Older than what is here: refused rather than applied, and said rather
    // than swallowed, so a client can tell "mine was stale" from "it worked".
    if (held && Number(held.saved_at) > savedAt) {
      return { status: 409, stored: true, savedAt: Number(held.saved_at), why: 'a newer version is already saved' };
    }
    // Deleted elsewhere, and this push predates the delete. Honoured, or every
    // device that was offline would resurrect what somebody removed.
    if (held && held.deleted_at && Number(held.deleted_at) > savedAt) {
      return { status: 409, deleted: true, deletedAt: Number(held.deleted_at), why: 'it was deleted elsewhere' };
    }

    if (!held) {
      const count = db.prepare('SELECT COUNT(*) AS n FROM projects WHERE workspace = ? AND deleted_at IS NULL')
        .get(ctx.workspace).n;
      if (count >= MAX_PROJECTS) {
        throw Object.assign(new Error(`This workspace already holds ${MAX_PROJECTS} projects.`), { status: 507 });
      }
    }

    const at = nowMs();
    db.prepare(`
      INSERT INTO projects (workspace, id, name, created_at, saved_at, row_count, doc, updated_at, deleted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(workspace, id) DO UPDATE SET
        name = excluded.name, created_at = excluded.created_at, saved_at = excluded.saved_at,
        row_count = excluded.row_count, doc = excluded.doc, updated_at = excluded.updated_at,
        deleted_at = NULL
    `).run(
      ctx.workspace, id, String(doc.name || ''), Number(doc.createdAt) || 0, savedAt,
      Array.isArray(doc.rows) ? doc.rows.length : Number(doc.rowCount) || 0,
      JSON.stringify(doc), at,
    );
    return { saved: true, savedAt, updatedAt: at };
  }],

  /* ------------------------------- sharing -------------------------------- */

  // Make a link for one project. The secret is returned ONCE and never stored:
  // what is kept is its hash, so a copy of this database does not open
  // anybody's shares.
  ['POST', /^\/api\/shares$/, (ctx) => {
    const projectId = String((ctx.body && ctx.body.projectId) || '');
    if (!projectId) throw Object.assign(new Error('Send the project id as `projectId`.'), { status: 400 });

    const row = db.prepare('SELECT name, deleted_at FROM projects WHERE workspace = ? AND id = ?')
      .get(ctx.workspace, projectId);
    if (!row || row.deleted_at) throw Object.assign(new Error('No such project.'), { status: 404 });

    const id = crypto.randomBytes(9).toString('base64url');
    const secret = crypto.randomBytes(32).toString('base64url');
    db.prepare(`
      INSERT INTO shares (id, workspace, project_id, secret_hash, label, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, ctx.workspace, projectId, sha256(secret), String(row.name || ''), nowMs());

    // One string to pass on, because two things to copy is one thing to lose.
    return { shareId: id, secret, code: `${id}.${secret}`, projectId, name: row.name };
  }],

  // Every share this workspace has handed out, so one can be taken back.
  ['GET', /^\/api\/shares$/, (ctx) => ({
    shares: db.prepare(`
      SELECT id, project_id, label, created_at, revoked_at, opened_at, opens
      FROM shares WHERE workspace = ? ORDER BY created_at DESC
    `).all(ctx.workspace).map((r) => ({
      shareId: r.id,
      projectId: r.project_id,
      name: r.label,
      createdAt: r.created_at,
      revokedAt: r.revoked_at,
      openedAt: r.opened_at,
      opens: r.opens,
      // Never the hash either: it is not a secret, but it is not a client's
      // business and publishing one is the start of an offline attack.
    })),
  })],

  ['DELETE', /^\/api\/shares\/([^/]+)$/, (ctx) => {
    const done = db.prepare('UPDATE shares SET revoked_at = ? WHERE workspace = ? AND id = ? AND revoked_at IS NULL')
      .run(nowMs(), ctx.workspace, ctx.params[0]);
    if (!done.changes) throw Object.assign(new Error('No such share.'), { status: 404 });
    return { revoked: true };
  }],

  /**
   * Open a shared project - the one route that needs no workspace key.
   *
   * The secret arrives in a header, never the path, because the holder got it
   * in a URL FRAGMENT: browsers do not send fragments to servers, so the link
   * can be pasted anywhere without the secret reaching an access log, a proxy
   * or a Referer header on the way out.
   *
   * Read-only, and that is the whole contract: there is no route that writes
   * through a share, so a link cannot be used to change or delete anything.
   */
  ['GET', /^\/api\/shares\/([^/]+)\/project$/, (ctx) => {
    const secret = String(ctx.headers['x-share-secret'] || '');
    const share = db.prepare('SELECT * FROM shares WHERE id = ?').get(ctx.params[0]);

    // One answer for "no such share" and "wrong secret". Telling them apart
    // would turn the id into something worth enumerating.
    const wrong = Object.assign(new Error('That link is not valid.'), { status: 404 });
    if (!share || !secret) throw wrong;
    const given = Buffer.from(sha256(secret), 'hex');
    const held = Buffer.from(share.secret_hash, 'hex');
    if (given.length !== held.length || !crypto.timingSafeEqual(given, held)) throw wrong;

    if (share.revoked_at) throw Object.assign(new Error('That link has been revoked.'), { status: 410 });

    const row = db.prepare('SELECT * FROM projects WHERE workspace = ? AND id = ?')
      .get(share.workspace, share.project_id);
    if (!row || row.deleted_at) throw Object.assign(new Error('That project no longer exists.'), { status: 410 });

    db.prepare('UPDATE shares SET opened_at = ?, opens = opens + 1 WHERE id = ?').run(nowMs(), share.id);
    // The project as it stands now, not as it was when the link was made: a
    // link to a table that silently stopped matching the table would be worse
    // than no link.
    return { project: JSON.parse(row.doc), sharedAt: share.created_at, readOnly: true };
  }, { open: true }],

  ['DELETE', /^\/api\/projects\/([^/]+)$/, (ctx) => {
    const id = ctx.params[0];
    const at = nowMs();
    // A tombstone, not a removal. The doc goes - it is the bulk and nobody
    // wants it back - but the row stays so the delete can travel.
    const done = db.prepare(`
      UPDATE projects SET deleted_at = ?, updated_at = ?, doc = '{}', row_count = 0
      WHERE workspace = ? AND id = ?
    `).run(at, at, ctx.workspace, id);
    if (!done.changes) {
      // Never seen here, but it is being deleted somewhere - so the tombstone
      // is recorded anyway. Otherwise a device holding it pushes it back.
      db.prepare(`
        INSERT INTO projects (workspace, id, name, created_at, saved_at, row_count, doc, updated_at, deleted_at)
        VALUES (?, ?, '', 0, 0, 0, '{}', ?, ?)
      `).run(ctx.workspace, id, at, at);
    }
    return { deleted: true, deletedAt: at };
  }],
];

/* ------------------------------- the server ------------------------------- */

const server = http.createServer(async (req, res) => {
  // The app is served from clip.gltools.pro and this from the same name, so
  // there is nothing cross-origin in the ordinary case. The headers are here
  // for a developer running the app on localhost against this.
  res.setHeader('access-control-allow-origin', req.headers.origin || '*');
  res.setHeader('access-control-allow-headers', 'content-type, x-workspace-key, x-share-secret');
  res.setHeader('access-control-allow-methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('vary', 'origin');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const match = routes.find(([method, pattern]) => method === req.method && pattern.test(url.pathname));
  if (!match) {
    const exists = routes.some(([, pattern]) => pattern.test(url.pathname));
    json(res, exists ? 405 : 404, { error: exists ? 'That method is not allowed here.' : 'No such address.' });
    return;
  }

  const [, pattern, handler, options] = match;
  const open = Boolean(options && options.open);
  const workspace = open ? null : workspaceFor(req);
  if (!open && !workspace) {
    json(res, 401, {
      error: `A workspace key is needed, and it must be at least ${MIN_KEY} characters.`,
      code: 'NO_WORKSPACE_KEY',
    });
    return;
  }

  try {
    const body = (req.method === 'PUT' || req.method === 'POST') ? await readBody(req) : {};
    const result = await handler({
      workspace,
      headers: req.headers,
      params: pattern.exec(url.pathname).slice(1).map(decodeURIComponent),
      query: Object.fromEntries(url.searchParams),
      body,
    });
    const status = result && typeof result.status === 'number' ? result.status : 200;
    if (result && typeof result.status === 'number') delete result.status;
    json(res, status, result);
  } catch (error) {
    const status = error && error.status ? error.status : 500;
    if (status === 500) console.error('[clip-sync]', req.method, url.pathname, error);
    json(res, status, { error: status === 500 ? 'Something went wrong.' : error.message });
  }
});

/** Tombstones past their keep. Hourly, and cheap. */
function sweep() {
  const cutoff = nowMs() - TOMBSTONE_DAYS * 86400000;
  const gone = db.prepare('DELETE FROM projects WHERE deleted_at IS NOT NULL AND deleted_at < ?').run(cutoff);
  if (gone.changes) console.log(`[clip-sync] swept ${gone.changes} tombstone(s) older than ${TOMBSTONE_DAYS} days`);
}

if (process.env.CLIP_SYNC_TEST !== '1') {
  server.listen(PORT, HOST, () => {
    console.log(`clip sync        http://${HOST}:${PORT}`);
    console.log(`database         ${DB_PATH}`);
    console.log(`workspace keys   at least ${MIN_KEY} characters, stored only as a hash`);
  });
  sweep();
  setInterval(sweep, 3600000);
}

export { server, db, workspaceOf, MIN_KEY, MAX_PROJECTS };
