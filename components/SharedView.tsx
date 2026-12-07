'use client';

/*
 * Somebody else's table, shown to whoever has the link.
 *
 * This page exists because opening a shared project INSIDE the app was the
 * wrong thing to do to a visitor. That road asked them whether to keep their
 * own unsaved rows, offered to replace the extraction rules in their Admin
 * panel, and then overwrote their table with yours. For a friend who followed
 * a link to look at a table, every one of those is an ambush.
 *
 * So this reads and renders and nothing else. It writes no setting, keeps no
 * row, touches no project, and never reads the clipboard. Close the tab and
 * the visitor's own copy of the app is exactly as they left it.
 *
 * The secret is in the fragment, which browsers do not send to servers - see
 * lib/sync.ts. It is read once and taken out of the address bar with it.
 */

import { useCallback, useEffect, useState } from 'react';
import * as Sync from '../lib/sync.ts';
import { columnsOf } from '../lib/store.ts';
import { csvOf, pdfOf, sortedRows, hasRemarks, hasLabelsOn } from '../lib/projectio.ts';
import { download, safeFileName } from '../lib/files.ts';
import { formatNumber, LABEL_KEY, resolveGroupBy, resolveSumBy, splitText, summarize } from '../lib/summary.ts';
import type { ProjectDoc, Row } from '../lib/types.ts';

const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? '' : 's'}`;

export default function SharedView() {
  const [doc, setDoc] = useState<ProjectDoc | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  const [code, setCode] = useState('');

  const load = useCallback(async (given: string) => {
    setBusy(true);
    setError('');
    try {
      setDoc(await Sync.openShared(given));
    } catch (e) {
      setDoc(null);
      setError(e instanceof Error ? e.message : 'That link is not valid.');
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    const fromUrl = Sync.shareCodeInUrl();
    if (fromUrl) void load(fromUrl);
    else setBusy(false);
  }, [load]);

  /* ------------------------------ no link yet ----------------------------- */

  if (!doc) {
    return (
      <main className="shared">
        <h1>Shared table</h1>
        {busy ? (
          <p className="loading">Opening…</p>
        ) : (
          <>
            {error ? <p className="err">{error}</p> : <p className="muted">Paste the link or code you were given.</p>}
            <div className="sync-row">
              <input
                type="text"
                autoComplete="off"
                spellCheck={false}
                placeholder="Paste a share link or code"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && code.trim()) void load(code);
                }}
              />
              <button className="primary" disabled={!code.trim()} onClick={() => void load(code)}>
                Open
              </button>
            </div>
          </>
        )}
      </main>
    );
  }

  /* -------------------------------- the table ----------------------------- */

  const rows = sortedRows(doc.rows || []);
  const cols = columnsOf(rows);
  // The same grouping the owner sees. A shared table that totalled differently
  // from the one it was shared from would be a different table.
  const groupBy = resolveGroupBy(rows, hasLabelsOn(rows) ? LABEL_KEY : 'auto');
  const sumBy = resolveSumBy(rows, 'auto');
  const summary = summarize(rows, groupBy, sumBy);
  const labels = hasLabelsOn(rows);
  const remarks = hasRemarks(rows);
  const span = 1 + cols.length + (labels ? 1 : 0) + (remarks ? 1 : 0);

  const body = (list: Row[]) =>
    list.map((r) => (
      <tr key={r.id}>
        <td className="muted small">{new Date(r.capturedAt).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })}</td>
        {cols.map((c) => (
          <td key={c} className="cell" data-label={c}>
            {r.data[c] ?? ''}
          </td>
        ))}
        {labels ? (
          <td className="label-cell" data-label="Label">
            {r.label ? <span className="label-chip">{r.label}</span> : null}
          </td>
        ) : null}
        {remarks ? (
          <td className="remark" data-label="Remarks">
            {r.remark || ''}
          </td>
        ) : null}
      </tr>
    ));

  return (
    <main className="shared">
      <div className="shared-head">
        <div>
          <h1>{doc.name}</h1>
          <p className="muted small">
            {plural(rows.length, 'row')}
            {sumBy ? ` · ${sumBy} totals ${formatNumber(summary.total)}` : ''} · shared with you, read-only
          </p>
        </div>
        <div className="row">
          <button
            onClick={() => {
              const { bytes } = pdfOf(doc.name, rows, { groupBy, sumBy });
              download(`${safeFileName(doc.name)}.pdf`, 'application/pdf', bytes);
            }}
          >
            PDF
          </button>
          <button onClick={() => download(`${safeFileName(doc.name)}.csv`, 'text/csv;charset=utf-8', csvOf(rows))}>CSV</button>
        </div>
      </div>

      <div className="table-wrap as-table">
        <table id="table">
          <thead>
            <tr>
              <th>Captured</th>
              {cols.map((c) => (
                <th key={c}>{c}</th>
              ))}
              {labels ? <th className="label-col">Label</th> : null}
              {remarks ? <th className="remark-col">Remarks</th> : null}
            </tr>
          </thead>
          {groupBy && summary.groups.length ? (
            summary.groups.map((g) => (
              <tbody key={g.label}>
                <tr className="group-head">
                  <td colSpan={span}>
                    <b>{g.label}</b> <span className="muted small">{plural(g.rows.length, 'row')}</span>
                  </td>
                </tr>
                {body(g.rows)}
                {sumBy ? (
                  <tr className="subtotal">
                    <td colSpan={span}>
                      Subtotal · {sumBy} <b>{formatNumber(g.total)}</b>
                      {summary.split ? <span className="split-note">{splitText(g, true)}</span> : null}
                    </td>
                  </tr>
                ) : null}
              </tbody>
            ))
          ) : (
            <tbody>{body(rows)}</tbody>
          )}
          {sumBy ? (
            <tfoot>
              <tr className="grand-total">
                <td colSpan={span}>
                  Total · {sumBy} <b>{formatNumber(summary.total)}</b>
                  {summary.split ? <span className="split-note">{splitText(summary, true)}</span> : null}
                </td>
              </tr>
            </tfoot>
          ) : null}
        </table>
      </div>

      <p className="muted small shared-foot">
        This is a read-only copy. Nothing you do here changes the original, and nothing from this page is saved in your
        browser. <a href={Sync.syncBase() || '/'}>Open Clipboard Extractor</a>
      </p>
    </main>
  );
}
