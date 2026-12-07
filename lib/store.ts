/*
 * Browser persistence (client-side only).
 *
 * localStorage keys (prefixed):
 *   settings  – user settings (see DEFAULT_SETTINGS in extractor.js)
 *   rows      – [{ id, clipId, capturedAt, data: {col: value}, cols: [col...], source }]
 *   lastText  – last clipboard text seen (so a reload doesn't re-import it)
 *   stats     – { lastCaptureAt, lastCaptureCount }
 *   project   – { id, name, createdAt, savedAt, dirty, closed }
 *   draft     – text in the admin panel's "Test & explain" box
 *
 * Saved projects ("Projects" list) live in IndexedDB.
 * Changes made in another tab are broadcast through the `storage` event.
 */
import { normalizeSettings, rowKey } from './extractor.ts';
import * as Sync from './sync.ts';
import type { SyncOutcome } from './sync.ts';
import type { Project, ProjectDoc, ProjectSummary, Row, RowData, Settings, SettingsInput, ViewPrefs } from './types.ts';

/** Group by Platform and total Credit automatically; phones show a table. */
export const DEFAULT_VIEW: ViewPrefs = { groupBy: 'auto', sumBy: 'auto', mobileView: 'table' };

/** Store keys that change: listeners get one of these. */
export type StoreKey = 'settings' | 'rows' | 'project' | 'lastText' | 'library' | 'stats' | 'draft' | 'libraryVersion' | 'view';

const PREFIX = 'clipboard-extractor:';
const MAX_ROWS = 5000;
const MAX_SOURCE = 2000;
const listeners = new Set<(key: StoreKey) => void>();
const isBrowser = typeof window !== 'undefined';

// In-memory fallback when localStorage is unavailable (private mode, blocked storage).
const memory: Record<string, unknown> = {};
function read<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(PREFIX + key);
    return raw == null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return key in memory ? (memory[key] as T) : fallback;
  }
}
function write(key: string, value: unknown): void {
  memory[key] = value;
  try {
    window.localStorage.setItem(PREFIX + key, JSON.stringify(value));
  } catch (e) {
    if (e instanceof Error && e.name === 'QuotaExceededError') throw new Error('Browser storage is full: export and clear some rows.');
  }
}
const emit = (key: StoreKey): void => listeners.forEach((fn) => fn(key));

export const uid = (): string => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

/** Column names of a stored row, in extraction order. */
export function columnsOfRow(row: Pick<Row, 'data' | 'cols'>): string[] {
  const keys = Object.keys(row.data);
  const order = row.cols;
  if (!Array.isArray(order)) return keys;
  return order.filter((k) => k in row.data).concat(keys.filter((k) => !order.includes(k)));
}

/** Union of all columns of several rows, in order of first appearance. */
export function columnsOf(list: Pick<Row, 'data' | 'cols'>[]): string[] {
  const cols: string[] = [];
  const seen = new Set<string>();
  for (const r of list) for (const k of columnsOfRow(r)) if (!seen.has(k)) seen.add(k), cols.push(k);
  return cols;
}

const Store = {
  MAX_ROWS,

  getSettings(): Settings {
    return normalizeSettings(read<SettingsInput | null>('settings', null));
  },
  saveSettings(settings: SettingsInput): void {
    write('settings', normalizeSettings(settings));
    emit('settings');
  },

  getRows(): Row[] {
    const rows = read<Row[]>('rows', []);
    return Array.isArray(rows) ? rows : [];
  },
  /** Replace all rows. Marks the project as having unsaved changes unless `dirty: false`. */
  setRows(rows: Row[], { dirty = true }: { dirty?: boolean } = {}): void {
    write('rows', rows.slice(-MAX_ROWS));
    emit('rows');
    const p = Store.getProject();
    if (p.dirty !== dirty) Store.setProject(Object.assign(p, { dirty }));
  },

  getProject(): Project {
    const p = read<Partial<Project> | null>('project', null);
    return Object.assign({ id: null, name: 'Untitled project', createdAt: Date.now(), savedAt: null, dirty: false, closed: false }, p || {});
  },
  setProject(project: Project): void {
    write('project', project);
    emit('project');
  },

  /** Table view choices: group by, total, phone layout. */
  getView(): ViewPrefs {
    const v = read<Partial<ViewPrefs> | null>('view', null);
    return { ...DEFAULT_VIEW, ...(v || {}) };
  },
  setView(view: ViewPrefs): void {
    write('view', view);
    emit('view');
  },

  getDraft(): string | null {
    return read<string | null>('draft', null);
  },
  setDraft(text: string): void {
    write('draft', String(text).slice(0, 100000));
  },

  /** Append extracted rows (output of extract()); returns the rows actually added. */
  addRows(dataRows: RowData[], opts: { source?: string; dedupe?: boolean } = {}): Row[] {
    if (!dataRows.length) return [];
    const rows = Store.getRows();
    const existing = opts.dedupe ? new Set(rows.map((r) => rowKey(r.data))) : null;
    const clipId = uid();
    const now = Date.now();
    const added: Row[] = [];
    for (const data of dataRows) {
      if (existing) {
        const k = rowKey(data);
        if (existing.has(k)) continue;
        existing.add(k);
      }
      added.push({
        id: uid(),
        clipId,
        capturedAt: now,
        data,
        cols: Object.keys(data),
        source: opts.source ? String(opts.source).slice(0, MAX_SOURCE) : '',
      });
    }
    if (added.length) {
      Store.setRows(rows.concat(added));
      write('stats', { lastCaptureAt: now, lastCaptureCount: added.length });
    }
    return added;
  },

  getLastText(): string {
    return read<string>('lastText', '');
  },
  setLastText(text: string): void {
    write('lastText', String(text).slice(0, 100000));
    emit('lastText');
  },

  /** Subscribe to changes (this tab or other tabs). fn(key); returns an unsubscribe function. */
  onChange(fn: (key: StoreKey) => void): () => void {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  },
};

/*
 * Saved projects, in IndexedDB (they can be larger than localStorage allows).
 * Document: { id, name, createdAt, savedAt, rowCount, rules, rows }
 */
let dbPromise: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      if (!isBrowser || !window.indexedDB) return reject(new Error('This browser cannot store projects (IndexedDB is unavailable).'));
      const req = window.indexedDB.open('clipboard-extractor', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('projects', { keyPath: 'id' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    dbPromise.catch(() => (dbPromise = null));
  }
  return dbPromise;
}
async function tx<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T> | null): Promise<T | undefined> {
  const conn = await db();
  return new Promise<T | undefined>((resolve, reject) => {
    const t = conn.transaction('projects', mode);
    const req = fn(t.objectStore('projects'));
    t.oncomplete = () => resolve(req ? req.result : undefined);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Storage failed (the disk may be full).'));
  });
}
const libraryChanged = (): void => {
  write('libraryVersion', Date.now()); // lets other tabs know
  emit('library');
};

export const Library = {
  /** Project summaries, newest first (without rows). */
  async list(): Promise<ProjectSummary[]> {
    const all = ((await tx('readonly', (s) => s.getAll())) || []) as ProjectDoc[];
    return all
      .map(({ rows, rules, ...meta }) => Object.assign(meta, { rowCount: meta.rowCount ?? (rows ? rows.length : 0) }))
      .sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
  },
  async get(id: string): Promise<ProjectDoc | undefined> {
    return (await tx('readonly', (s) => s.get(id))) as ProjectDoc | undefined;
  },

  /**
   * Save, here and then everywhere.
   *
   * The local write happens FIRST and is what the caller waits on: a project
   * is saved the moment IndexedDB has it, whether or not a network exists. The
   * push is what makes it appear on the other machines, and a push that fails
   * is not a save that failed - the next sync carries it.
   */
  async put(doc: ProjectDoc): Promise<void> {
    await tx('readwrite', (s) => s.put(doc));
    libraryChanged();
    if (Sync.isOn()) {
      Sync.pushProject(doc).catch(() => {
        // Offline, or refused as stale. Neither is worth interrupting a save
        // for, and Library.sync() settles both when it next runs.
      });
    }
  },

  /**
   * Remove, here and then everywhere.
   *
   * The server keeps a tombstone rather than forgetting the project, which is
   * what stops a device that never heard about this pushing it back.
   */
  async remove(id: string): Promise<void> {
    await tx('readwrite', (s) => s.delete(id));
    libraryChanged();
    if (Sync.isOn()) {
      Sync.deleteProject(id).catch(() => { /* as above */ });
    }
  },

  /**
   * Reconcile this browser with the workspace.
   *
   * Both directions, every time, from the full list rather than from a
   * watermark. The lists are summaries - no rows - so this is small, and the
   * alternative (trusting a watermark for the push side too) gets a project
   * stranded whenever a push failed quietly: the watermark moves on, and
   * nothing ever notices the local copy that was never sent.
   */
  async sync(): Promise<SyncOutcome> {
    if (!Sync.isOn()) return { ok: false, error: 'No workspace key is set.' };

    let changes;
    try {
      changes = await Sync.fetchChanges(0);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Sync failed.' };
    }

    const mine = new Map((await Library.list()).map((it) => [it.id, it]));
    const theirs = new Map(changes.projects.map((it) => [it.id, it]));
    let pulled = 0;
    let pushed = 0;
    let deleted = 0;

    // Deleted elsewhere. Done first, so a project removed on another machine
    // is not briefly pulled back before being removed again.
    for (const gone of changes.deleted) {
      const held = mine.get(gone.id);
      if (!held) continue;
      // Edited here AFTER the delete: that is a new project, not a stale copy,
      // and it goes up rather than being thrown away.
      if ((held.savedAt || 0) > gone.deletedAt) continue;
      await tx('readwrite', (s) => s.delete(gone.id));
      mine.delete(gone.id);
      deleted += 1;
    }

    // Theirs is newer, or we have never seen it.
    for (const [id, remote] of theirs) {
      const held = mine.get(id);
      if (held && (held.savedAt || 0) >= (remote.savedAt || 0)) continue;
      try {
        const { project } = await Sync.fetchProject(id);
        await tx('readwrite', (s) => s.put(project));
        pulled += 1;
      } catch {
        // One project failing to come down must not stop the rest.
      }
    }

    // Ours is newer, or they have never seen it.
    for (const [id, held] of mine) {
      const remote = theirs.get(id);
      if (remote && (remote.savedAt || 0) >= (held.savedAt || 0)) continue;
      const doc = (await tx('readonly', (s) => s.get(id))) as ProjectDoc | undefined;
      if (!doc) continue;
      try {
        if ((await Sync.pushProject(doc)) === 'saved') pushed += 1;
      } catch {
        // As above: the next sync tries again.
      }
    }

    Sync.rememberMark(changes.now);
    if (pulled || deleted) libraryChanged();
    return { ok: true, pulled, pushed, deleted };
  },
};

if (isBrowser) {
  window.addEventListener('storage', (e) => {
    if (!e.key || !e.key.startsWith(PREFIX)) return;
    const key = e.key.slice(PREFIX.length);
    emit(key === 'libraryVersion' ? 'library' : (key as StoreKey));
  });
}

export default Store;
