/*
 * Saved projects, shared between every browser that holds the same key.
 *
 * IndexedDB stays exactly where it was and keeps doing what it did: it is the
 * local copy, and the app works with no network and no key at all. This adds a
 * second copy somewhere else, and the rule between them is simple enough to
 * hold in your head:
 *
 *   the newer savedAt wins, and a delete is newer than the save it deletes.
 *
 * That is last-write-wins, and it is worth being plain that this is a choice
 * with a cost: two devices editing ONE project means the later save replaces
 * the earlier one entirely, rather than the two being merged. For projects
 * that are edited in one place at a time - which is what these are - that is
 * the behaviour people expect. Row-level merging would be a different feature.
 *
 * The key is a capability, not a password: it identifies a workspace rather
 * than a person, anybody holding it shares the library, and the server stores
 * only its hash. It is sent in a header and never in a URL, because a key in a
 * URL ends up in logs and in Referer headers on the way out.
 */

import type { ProjectDoc, ProjectSummary } from './types.ts';

const KEY_STORAGE = 'clipboard-extractor:workspaceKey';
const MARK_STORAGE = 'clipboard-extractor:syncedAt';

/** The server's own minimum. Repeated here so the field can say so as you type. */
export const MIN_KEY = 16;

const isBrowser = typeof window !== 'undefined';

/**
 * Where the sync service is.
 *
 * Same origin in the ordinary case - the app is served from clip.gltools.pro
 * and the service answers under /api on the same name - so nothing here needs
 * configuring for the deployment it was built for. The override exists for
 * running the app on localhost against a service somewhere else.
 */
export const syncBase = (): string => {
  if (!isBrowser) return '';
  const override = window.localStorage?.getItem('clipboard-extractor:syncBase');
  return (override || '').replace(/\/+$/, '');
};

export const getKey = (): string => {
  if (!isBrowser) return '';
  try { return window.localStorage.getItem(KEY_STORAGE) || ''; } catch { return ''; }
};

export const setKey = (key: string): void => {
  if (!isBrowser) return;
  const trimmed = String(key || '').trim();
  try {
    if (trimmed) window.localStorage.setItem(KEY_STORAGE, trimmed);
    else window.localStorage.removeItem(KEY_STORAGE);
    // A different key is a different library, so nothing known about the last
    // one applies. Without this, switching keys would pull "everything since"
    // a mark that belongs to somebody else's workspace and quietly sync
    // nothing.
    window.localStorage.removeItem(MARK_STORAGE);
  } catch { /* storage blocked: it simply will not be remembered */ }
};

export const isOn = (): boolean => getKey().length >= MIN_KEY;

/**
 * A workspace key nobody has to think of.
 *
 * Sharing a table needs one, because a share lives on the server and the
 * server scopes everything by workspace - but somebody who wants to send a
 * friend a link has no reason to know that word exists. So pressing Share
 * makes one if there is none, and it is still a real key: it can be read out
 * of Settings and typed into another browser to share the whole library.
 */
export function newKey(): string {
  const bytes = new Uint8Array(24);
  if (isBrowser && window.crypto) window.crypto.getRandomValues(bytes);
  else for (let at = 0; at < bytes.length; at++) bytes[at] = Math.floor(Math.random() * 256);
  return btoa(String.fromCharCode(...bytes)).replace(/[+/=]/g, '').slice(0, 32);
}

const mark = (): number => {
  if (!isBrowser) return 0;
  try { return Number(window.localStorage.getItem(MARK_STORAGE)) || 0; } catch { return 0; }
};
const setMark = (at: number): void => {
  if (!isBrowser) return;
  try { window.localStorage.setItem(MARK_STORAGE, String(at)); } catch { /* as above */ }
};

/** Everything this module can report, so the UI never invents its own words. */
export interface SyncOutcome {
  ok: boolean;
  /** Why not, in words fit to show somebody. */
  error?: string;
  pulled?: number;
  pushed?: number;
  deleted?: number;
}

export class SyncError extends Error {
  status: number;

  constructor(message: string, status = 0) {
    super(message);
    this.name = 'SyncError';
    this.status = status;
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const key = getKey();
  if (key.length < MIN_KEY) throw new SyncError('No workspace key is set.', 401);

  let response: Response;
  try {
    response = await fetch(`${syncBase()}${path}`, {
      method,
      headers: {
        'x-workspace-key': key,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    // Offline, or the service is down. Not an error worth shouting about: the
    // local copy is intact and the next sync will carry whatever is pending.
    throw new SyncError('Could not reach the sync service.', 0);
  }

  let payload: Record<string, unknown> = {};
  try { payload = (await response.json()) as Record<string, unknown>; } catch { /* some answers carry none */ }
  if (!response.ok) {
    throw new SyncError(String(payload.error || `The sync service answered ${response.status}.`), response.status);
  }
  return payload as T;
}

interface PullAnswer {
  now: number;
  projects: ProjectSummary[];
  deleted: { id: string; deletedAt: number }[];
}

/** One project, whole, from the server. */
export const fetchProject = (id: string): Promise<{ project: ProjectDoc }> =>
  call<{ project: ProjectDoc }>('GET', `/api/projects/${encodeURIComponent(id)}`);

/** What has changed since this browser last looked. */
export const fetchChanges = (since = mark()): Promise<PullAnswer> =>
  call<PullAnswer>('GET', `/api/projects?since=${encodeURIComponent(String(since))}`);

/**
 * Send one project up.
 *
 * A 409 is not a failure to report: it means the server holds something newer,
 * or the project was deleted elsewhere, and in both cases the server is right
 * and this copy is stale. It is answered by pulling, which the caller does
 * anyway.
 */
export async function pushProject(doc: ProjectDoc): Promise<'saved' | 'stale'> {
  try {
    await call('PUT', `/api/projects/${encodeURIComponent(doc.id)}`, { project: doc });
    return 'saved';
  } catch (error) {
    if (error instanceof SyncError && error.status === 409) return 'stale';
    throw error;
  }
}

export async function deleteProject(id: string): Promise<void> {
  await call('DELETE', `/api/projects/${encodeURIComponent(id)}`);
}

/** Remember how far this browser has caught up. */
export const rememberMark = (at: number): void => setMark(at);
export const lastSyncedAt = (): number => mark();

/* ------------------------------- sharing ---------------------------------- */

/*
 * One project, handed to somebody who has no workspace key.
 *
 * Deliberately narrower than the key: a share opens ONE project, read-only,
 * and revoking it takes that back without touching anything else. Handing
 * somebody the workspace key to show them one table would give them the whole
 * library and everything added to it afterwards.
 *
 * The secret travels in the URL FRAGMENT. Browsers never send a fragment to a
 * server, so the link can be pasted into a chat, an email or a ticket without
 * the secret reaching an access log, a proxy, or a Referer header on the way
 * out. The page reads it in JavaScript and sends it as a header.
 */

export interface MadeShare {
  shareId: string;
  secret: string;
  /** The one string to pass on: two things to copy is one thing to lose. */
  code: string;
  projectId: string;
  name: string;
}

export interface ShareRecord {
  shareId: string;
  projectId: string;
  name: string;
  createdAt: number;
  revokedAt: number | null;
  openedAt: number | null;
  opens: number;
}

/** A share for one project. The secret comes back once and is never stored. */
export const createShare = (projectId: string): Promise<MadeShare> =>
  call<MadeShare>('POST', '/api/shares', { projectId });

export const listShares = (): Promise<{ shares: ShareRecord[] }> =>
  call<{ shares: ShareRecord[] }>('GET', '/api/shares');

export const revokeShare = (shareId: string): Promise<void> =>
  call<void>('DELETE', `/api/shares/${encodeURIComponent(shareId)}`);

/** Where a shared table is shown: a page of its own, not the app. */
// With a trailing slash, matching next.config.ts. Without it the server
// answers 308 to /shared/ and the link anybody clicks takes an extra hop for
// no reason - fragments survive a redirect, but the hop is avoidable.
export const SHARED_PATH = '/shared/';

/**
 * The link to pass on, with the secret in the fragment.
 *
 * It points at the read-only view rather than at the app. Opening somebody
 * else's project INSIDE the app asked the visitor about their own unsaved
 * rows, offered to replace their extraction rules, and overwrote their table -
 * which is no way to treat somebody who followed a link to look at something.
 */
export function shareLink(code: string): string {
  if (!isBrowser) return `${SHARED_PATH}#share=${code}`;
  const base = (process.env.NEXT_PUBLIC_BASE_PATH as string) || '';
  return `${window.location.origin}${base}${SHARED_PATH}#share=${code}`;
}

/**
 * Open a shared project.
 *
 * No workspace key is involved, which is the whole point - the recipient does
 * not have one and must not need one. The code is `shareId.secret`, which is
 * what both the link and the paste box carry.
 */
export async function openShared(code: string): Promise<ProjectDoc> {
  const trimmed = String(code || '').trim();
  // A pasted link rather than a bare code: take the fragment out of it.
  const fromLink = trimmed.includes('#share=') ? trimmed.split('#share=')[1] : trimmed;
  const at = fromLink.indexOf('.');
  if (at < 1) throw new SyncError('That does not look like a share code.', 400);

  const shareId = fromLink.slice(0, at);
  const secret = fromLink.slice(at + 1);
  if (!shareId || !secret) throw new SyncError('That does not look like a share code.', 400);

  let response: Response;
  try {
    response = await fetch(`${syncBase()}/api/shares/${encodeURIComponent(shareId)}/project`, {
      headers: { 'x-share-secret': secret },
    });
  } catch {
    throw new SyncError('Could not reach the sync service.', 0);
  }

  let payload: Record<string, unknown> = {};
  try { payload = (await response.json()) as Record<string, unknown>; } catch { /* some answers carry none */ }
  if (!response.ok) throw new SyncError(String(payload.error || 'That link is not valid.'), response.status);
  return payload.project as ProjectDoc;
}

/**
 * A share code sitting in this page's address, if there is one.
 *
 * Read once and then cleared from the address bar, so the secret does not sit
 * in history or get copied out of the URL by somebody sharing their screen.
 */
export function shareCodeInUrl(): string {
  if (!isBrowser) return '';
  const hash = window.location.hash || '';
  if (!hash.startsWith('#share=')) return '';
  const code = hash.slice('#share='.length);
  try {
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  } catch { /* an address that will not be rewritten is not worth failing over */ }
  return code;
}
