/*
 * The sync service, against a real HTTP server and a real database.
 *
 *   node server/sync.test.mjs
 *
 * Two of these matter more than the rest, and both are the kind of thing that
 * looks fine in use right up until it is not:
 *
 *   one key must never see another key's projects - the whole privacy model
 *     is that a workspace is a capability, and a leak here is every project
 *     readable by anybody who turns up;
 *   a delete must stick - without tombstones the next device to sync pushes
 *     the project straight back, and a thing you deleted returns by itself.
 */

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CLIP_SYNC_TEST = '1';
process.env.CLIP_SYNC_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-sync-'));

const { server, db, workspaceOf, MIN_KEY } = await import('./sync.js');

let passed = 0;
const failures = [];
const check = (label, condition, detail = '') => {
  if (condition) { passed++; console.log(`  ok  ${label}`); }
  else { failures.push(label); console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`); }
};
const group = (name) => console.log(`\n${name}`);

const PORT = 8795;
await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));
const BASE = `http://127.0.0.1:${PORT}`;

const KEY_A = 'workspace-key-aaaaaaaa';
const KEY_B = 'workspace-key-bbbbbbbb';

const call = async (method, path, { key, body } = {}) => {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(key ? { 'x-workspace-key': key } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let payload = null;
  try { payload = await res.json(); } catch { /* some answers have no body */ }
  return { status: res.status, body: payload };
};

const projectDoc = (id, name, savedAt, rows = 2) => ({
  id, name, createdAt: 1000, savedAt,
  rows: Array.from({ length: rows }, (unused, n) => ({ id: `r${n}`, capturedAt: 1000 + n, data: { Name: `row ${n}` }, cols: ['Name'] })),
  rules: { columns: [] },
});

/* -------------------------------------------------------------------------- */

group('a key is required, and a short one is not a key');
check('health answers without any key', (await call('GET', '/api/health')).status === 200);
check('listing without a key is refused', (await call('GET', '/api/projects')).status === 401);
const short = await call('GET', '/api/projects', { key: 'tooshort' });
check('a key under the minimum is refused', short.status === 401, String(short.status));
check('and it says what the minimum is', /16/.test(short.body.error || ''), short.body.error);
check(`the minimum is ${MIN_KEY}`, MIN_KEY === 16);

group('saving and reading back');
const first = await call('PUT', '/api/projects/p1', { key: KEY_A, body: { project: projectDoc('p1', 'First', 5000) } });
check('a project saves', first.status === 200 && first.body.saved === true, JSON.stringify(first.body));
const listed = await call('GET', '/api/projects', { key: KEY_A });
check('it is listed', listed.body.projects.length === 1 && listed.body.projects[0].id === 'p1');
check('the summary carries the name', listed.body.projects[0].name === 'First');
check('and the row count', listed.body.projects[0].rowCount === 2, String(listed.body.projects[0].rowCount));
check('the list carries no rows', listed.body.projects[0].rows === undefined);
const got = await call('GET', '/api/projects/p1', { key: KEY_A });
check('the whole document comes back', got.body.project.rows.length === 2);
check('with its rules', Boolean(got.body.project.rules));

group('one key never sees another key’s projects');
const bSees = await call('GET', '/api/projects', { key: KEY_B });
check('a different key lists nothing', bSees.body.projects.length === 0, JSON.stringify(bSees.body.projects));
const bGet = await call('GET', '/api/projects/p1', { key: KEY_B });
check('and cannot fetch by id either', bGet.status === 404, String(bGet.status));
await call('PUT', '/api/projects/p1', { key: KEY_B, body: { project: projectDoc('p1', 'B’s own', 6000) } });
const aStill = await call('GET', '/api/projects/p1', { key: KEY_A });
check('the same id under two keys is two projects', aStill.body.project.name === 'First', aStill.body.project.name);

group('the key itself is never stored');
const rows = db.prepare('SELECT * FROM projects').all();
const dump = JSON.stringify(rows);
check('no key appears anywhere in the table', !dump.includes(KEY_A) && !dump.includes(KEY_B));
check('what is stored is the hash', rows.some((r) => r.workspace === workspaceOf(KEY_A)));

group('last write wins, and a stale push is told so');
await call('PUT', '/api/projects/p1', { key: KEY_A, body: { project: projectDoc('p1', 'Second', 7000) } });
const newest = await call('GET', '/api/projects/p1', { key: KEY_A });
check('a newer save replaces the older', newest.body.project.name === 'Second');
const stale = await call('PUT', '/api/projects/p1', { key: KEY_A, body: { project: projectDoc('p1', 'Stale', 6000) } });
check('an older save is refused', stale.status === 409, String(stale.status));
check('and says a newer one is already there', /newer/.test(stale.body.why || ''), stale.body.why);
const unchanged = await call('GET', '/api/projects/p1', { key: KEY_A });
check('the stale one did not overwrite anything', unchanged.body.project.name === 'Second');

group('catching up: only what has changed');
const mark = (await call('GET', '/api/projects', { key: KEY_A })).body.now;
await new Promise((r) => { setTimeout(r, 5); });
const quiet = await call('GET', '/api/projects', { key: KEY_A, });
check('a pull with no `since` returns everything', quiet.body.projects.length === 1);
const nothingNew = await fetch(`${BASE}/api/projects?since=${mark}`, { headers: { 'x-workspace-key': KEY_A } }).then((r) => r.json());
check('a pull since now returns nothing', nothingNew.projects.length === 0 && nothingNew.deleted.length === 0);
await call('PUT', '/api/projects/p2', { key: KEY_A, body: { project: projectDoc('p2', 'Later', 8000) } });
const sinceMark = await fetch(`${BASE}/api/projects?since=${mark}`, { headers: { 'x-workspace-key': KEY_A } }).then((r) => r.json());
check('and after a save, only the new one', sinceMark.projects.length === 1 && sinceMark.projects[0].id === 'p2',
  JSON.stringify(sinceMark.projects.map((p) => p.id)));

group('a delete sticks');
const before = (await call('GET', '/api/projects', { key: KEY_A })).body.now;
const removed = await call('DELETE', '/api/projects/p2', { key: KEY_A });
check('it deletes', removed.status === 200 && removed.body.deleted === true);
const after = await call('GET', '/api/projects', { key: KEY_A });
check('it is gone from the list', !after.body.projects.some((p) => p.id === 'p2'));
check('and comes back as a tombstone', after.body.deleted.some((d) => d.id === 'p2'));
const fetchGone = await call('GET', '/api/projects/p2', { key: KEY_A });
check('fetching it says it was deleted, not that it never existed', fetchGone.status === 410, String(fetchGone.status));
const sinceDelete = await fetch(`${BASE}/api/projects?since=${before}`, { headers: { 'x-workspace-key': KEY_A } }).then((r) => r.json());
check('a device catching up is told about the delete', sinceDelete.deleted.some((d) => d.id === 'p2'));

group('a device that never heard cannot resurrect it');
// Exactly the shape of the bug: this device still holds p2, saved BEFORE the
// delete, and pushes it on its next sync.
const zombie = await call('PUT', '/api/projects/p2', { key: KEY_A, body: { project: projectDoc('p2', 'Later', 8000) } });
check('the stale push is refused', zombie.status === 409, String(zombie.status));
check('and says it was deleted elsewhere', /deleted/.test(zombie.body.why || ''), zombie.body.why);
const stillGone = await call('GET', '/api/projects', { key: KEY_A });
check('it stays deleted', !stillGone.body.projects.some((p) => p.id === 'p2'));

group('but the same project genuinely edited again does come back');
const revived = await call('PUT', '/api/projects/p2', { key: KEY_A, body: { project: projectDoc('p2', 'Edited after the delete', Date.now() + 1000) } });
check('a save newer than the delete is accepted', revived.status === 200 && revived.body.saved === true, JSON.stringify(revived.body));
const backAgain = await call('GET', '/api/projects', { key: KEY_A });
check('and it is listed once more', backAgain.body.projects.some((p) => p.id === 'p2'));
check('with no tombstone left for it', !backAgain.body.deleted.some((d) => d.id === 'p2'));

group('what it refuses');
const mismatched = await call('PUT', '/api/projects/p9', { key: KEY_A, body: { project: projectDoc('different', 'x', 1) } });
check('an id that disagrees with the address', mismatched.status === 400, String(mismatched.status));
const noSaved = await call('PUT', '/api/projects/p9', { key: KEY_A, body: { project: { id: 'p9', name: 'x', rows: [] } } });
check('a project with no savedAt', noSaved.status === 400, String(noSaved.status));
const noBody = await call('PUT', '/api/projects/p9', { key: KEY_A, body: {} });
check('a body with no project in it', noBody.status === 400, String(noBody.status));
check('an unknown address', (await call('GET', '/api/nope', { key: KEY_A })).status === 404);

group('sharing one project with somebody who has no key');
await call('PUT', '/api/projects/shareme', { key: KEY_A, body: { project: projectDoc('shareme', 'For the client', 9000) } });
const made = await call('POST', '/api/shares', { key: KEY_A, body: { projectId: 'shareme' } });
check('a share is created', made.status === 200 && Boolean(made.body.shareId), JSON.stringify(made.body).slice(0, 80));
check('it returns a secret', typeof made.body.secret === 'string' && made.body.secret.length > 20);
check('and one code to pass on', made.body.code === `${made.body.shareId}.${made.body.secret}`);
check('it names the project', made.body.name === 'For the client');

const openShare = (shareId, secret) => fetch(`${BASE}/api/shares/${shareId}/project`, {
  headers: secret ? { 'x-share-secret': secret } : {},
}).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

const opened = await openShare(made.body.shareId, made.body.secret);
check('the holder opens it with NO workspace key at all', opened.status === 200, String(opened.status));
check('and gets the project', opened.body.project.name === 'For the client');
check('with its rows', opened.body.project.rows.length === 2);
check('marked read-only', opened.body.readOnly === true);

group('and nothing else');
const nosy = await fetch(`${BASE}/api/projects`, { headers: { 'x-share-secret': made.body.secret } })
  .then((r) => r.status);
check('a share secret does not list the library', nosy === 401, String(nosy));
const otherProject = await fetch(`${BASE}/api/projects/p1`, { headers: { 'x-share-secret': made.body.secret } })
  .then((r) => r.status);
check('nor open another project', otherProject === 401, String(otherProject));
const writeThrough = await fetch(`${BASE}/api/projects/shareme`, {
  method: 'PUT',
  headers: { 'x-share-secret': made.body.secret, 'content-type': 'application/json' },
  body: JSON.stringify({ project: projectDoc('shareme', 'hacked', 99999) }),
}).then((r) => r.status);
check('and cannot write through the share', writeThrough === 401, String(writeThrough));

group('a wrong secret gives nothing away');
const wrongSecret = await openShare(made.body.shareId, 'not-the-secret-at-all-xxxxxxxxxxxx');
check('a wrong secret is refused', wrongSecret.status === 404, String(wrongSecret.status));
const noSuchShare = await openShare('nosuchshareid', made.body.secret);
check('an unknown share id is refused the same way', noSuchShare.status === 404, String(noSuchShare.status));
check('and with the same words, so an id cannot be probed for',
  wrongSecret.body.error === noSuchShare.body.error, `${wrongSecret.body.error} / ${noSuchShare.body.error}`);
check('no secret at all is refused', (await openShare(made.body.shareId, '')).status === 404);

group('the secret is never stored');
const shareRows = db.prepare('SELECT * FROM shares').all();
check('it does not appear in the table', !JSON.stringify(shareRows).includes(made.body.secret));
check('what is kept is the hash', shareRows.some((r) => r.secret_hash && r.secret_hash.length === 64));

group('taking it back');
const shareList = await call('GET', '/api/shares', { key: KEY_A });
check('the owner can see what they have shared', shareList.body.shares.some((x) => x.shareId === made.body.shareId));
check('including how often it was opened', shareList.body.shares.find((x) => x.shareId === made.body.shareId).opens >= 1);
check('the list never carries the hash', !JSON.stringify(shareList.body).includes('secret'));
const revoked = await call('DELETE', `/api/shares/${made.body.shareId}`, { key: KEY_A });
check('it revokes', revoked.status === 200 && revoked.body.revoked === true);
const afterRevoke = await openShare(made.body.shareId, made.body.secret);
check('and the link stops working', afterRevoke.status === 410, String(afterRevoke.status));
check('saying it was revoked rather than never existing', /revoked/i.test(afterRevoke.body.error || ''), afterRevoke.body.error);

group('a share of a project that is later deleted');
const second = await call('POST', '/api/shares', { key: KEY_A, body: { projectId: 'shareme' } });
check('a second share can be made', second.status === 200);
await call('DELETE', '/api/projects/shareme', { key: KEY_A });
const orphan = await openShare(second.body.shareId, second.body.secret);
check('the link says the project is gone', orphan.status === 410, String(orphan.status));

group('what sharing refuses');
check('a project that does not exist', (await call('POST', '/api/shares', { key: KEY_A, body: { projectId: 'nope' } })).status === 404);
check('no projectId at all', (await call('POST', '/api/shares', { key: KEY_A, body: {} })).status === 400);
check('making a share still needs a workspace key', (await call('POST', '/api/shares', { body: { projectId: 'p1' } })).status === 401);

server.close();
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) { for (const f of failures) console.log(`  - ${f}`); process.exit(1); }
