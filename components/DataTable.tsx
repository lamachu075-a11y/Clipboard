'use client';

import { useEffect, useRef, useState } from 'react';
import type { Row } from '../lib/types.ts';
import { formatNumber, splitOf, splitText } from '../lib/summary.ts';
import type { Group } from '../lib/summary.ts';
import { columnsOf } from '../lib/store.ts';
import { fmtTime } from '../lib/projectio.ts';

function CellValue({ value }: { value: string }) {
  if (/^(https?:\/\/|www\.)\S+$/i.test(value)) {
    const href = /^www\./i.test(value) ? 'https://' + value : value;
    return (
      <a href={href} target="_blank" rel="noopener noreferrer">
        {value}
      </a>
    );
  }
  if (/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(value)) return <a href={'mailto:' + value}>{value}</a>;
  return value;
}

export interface SortState {
  /** Column name, or '__time' for the capture time. */
  col: string;
  dir: 'asc' | 'desc';
}

interface DataTableProps {
  /** All rows (decide the columns). */
  rows: Row[];
  /** Visible rows, sorted. */
  list: Row[];
  keepSource: boolean;
  sort: SortState;
  onSort: (col: string) => void;
  onEdit: (id: string, col: string, value: string) => void;
  onDelete: (id: string) => void;
  onExplain: (source: string) => void;
  /** Set (or clear, with '') a row's remark. */
  onRemark: (id: string, remark: string) => void;
  /** Remarks used before, offered while typing. */
  remarkOptions: string[];
  /** Set (or clear, with '') a row's label - the thing rows are totalled by. */
  onLabel: (id: string, label: string) => void;
  /** Labels used before, offered while typing. */
  labelOptions: string[];
  /** Change it to highlight every row (e.g. after opening a project). */
  highlightToken: number;
  /** Column the rows are grouped by ('' for none) and its groups. */
  groupBy: string;
  groups: Group[];
  /** Column that is totalled ('' for none) and the total of all visible rows. */
  sumBy: string;
  total: number;
  /**
   * Show each total's labelled and unlabelled parts beside it. Decided by the
   * summary (off when nothing is labelled, or when the grouping is the label),
   * so the table and the chips above it never disagree.
   */
  split: boolean;
}

const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? '' : 's'}`;

/** Sort key and editing key for the Remarks column. */
export const REMARK = '__remark';

/** The same, for the Label column. */
export const LABEL = '__label';

/**
 * A row's label: shown as a chip, or a "+ Label" button; click to type.
 *
 * The same shape as a remark and a different thing. A remark is prose nobody
 * adds up; a label is what rows are grouped and subtotalled BY, which is why
 * it reads as a chip rather than as text and why it has its own column.
 */
function LabelCell({ label, editing, onStart, onDone }: { label: string; editing: boolean; onStart: () => void; onDone: (value: string | null) => void }) {
  if (editing) {
    return (
      <td className="label-cell editing" data-label="Label">
        <input
          autoFocus
          list="labelOptions"
          defaultValue={label}
          maxLength={60}
          placeholder="e.g. Monday, batch 2"
          aria-label="Label"
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
            if (e.key === 'Escape') {
              e.currentTarget.dataset.cancel = '1';
              e.currentTarget.blur();
            }
          }}
          onBlur={(e) => onDone(e.currentTarget.dataset.cancel ? null : e.currentTarget.value.trim())}
        />
      </td>
    );
  }
  return (
    <td className={'label-cell' + (label ? ' has-label' : '')} data-label="Label">
      {label ? (
        <button className="label-chip" title="Edit label" onClick={onStart}>
          {label}
        </button>
      ) : (
        <button className="label-add" title="Label this row so it is totalled with others" aria-label="Add label" onClick={onStart}>
          ＋ <span>Label</span>
        </button>
      )}
    </td>
  );
}

/** A row's remark: shown as text, or a "+ Remark" button; click to type. */
function RemarkCell({ remark, editing, onStart, onDone }: { remark: string; editing: boolean; onStart: () => void; onDone: (value: string | null) => void }) {
  if (editing) {
    return (
      <td className="remark editing" data-label="Remarks">
        <input
          autoFocus
          list="remarkOptions"
          defaultValue={remark}
          maxLength={500}
          placeholder="e.g. paid, pending, refund"
          aria-label="Remark"
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
            if (e.key === 'Escape') {
              e.currentTarget.dataset.cancel = '1';
              e.currentTarget.blur();
            }
          }}
          onBlur={(e) => onDone(e.currentTarget.dataset.cancel ? null : e.currentTarget.value.trim())}
        />
      </td>
    );
  }
  return (
    <td className={'remark' + (remark ? ' has-remark' : '')} data-label="Remarks">
      {remark ? (
        <button className="remark-text" title="Edit remark" onClick={onStart}>
          {remark}
        </button>
      ) : (
        <button className="remark-add" title="Add a remark to this row" aria-label="Add remark" onClick={onStart}>
          ＋ <span>Remark</span>
        </button>
      )}
    </td>
  );
}

/**
 * The rows table: one section per group (e.g. per platform) with subtotals, and a grand
 * total. On phones the same markup can be shown as cards (see globals.css).
 */
export default function DataTable({
  rows,
  list,
  keepSource,
  sort,
  onSort,
  onEdit,
  onDelete,
  onExplain,
  onRemark,
  remarkOptions,
  onLabel,
  labelOptions,
  highlightToken,
  groupBy,
  groups,
  sumBy,
  split,
  total,
}: DataTableProps) {
  const cols = columnsOf(rows);
  const [editing, setEditing] = useState<{ id: string; col: string } | null>(null);
  // Rows not seen in the previous render get a short highlight.
  const known = useRef<Set<string> | null>(null);
  const token = useRef(highlightToken);
  const [fresh, setFresh] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    const ids = rows.map((r) => r.id);
    if (known.current === null) known.current = new Set(ids);
    if (token.current !== highlightToken) {
      token.current = highlightToken;
      known.current = new Set();
    }
    const seen = known.current;
    const added = ids.filter((id) => !seen.has(id));
    known.current = new Set(ids);
    if (added.length) {
      setFresh(new Set(added));
      const t = setTimeout(() => setFresh(new Set()), 2000);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [rows, highlightToken]);

  const th = (label: string, key?: string | null, extra = '') => {
    if (!key) return <th className={('nosort ' + extra).trim()}>{label}</th>;
    return (
      <th data-sort={sort.col === key ? sort.dir : undefined} onClick={() => onSort(key)}>
        {label}
      </th>
    );
  };

  // Rows from the same capture share a shade.
  let lastClip: string | null = null;
  let alt = false;
  const renderRow = (r: Row, i: number) => {
    if (r.clipId !== lastClip) (alt = !alt), (lastClip = r.clipId);
    return (
        <tr key={r.id} data-id={r.id} className={[alt ? 'alt' : '', fresh.has(r.id) ? 'fresh' : ''].join(' ').trim() || undefined}>
          <td className="meta num">{i + 1}</td>
          <td className="meta time">{fmtTime(r.capturedAt)}</td>
          {cols.map((c) => {
            const isEditing = editing && editing.id === r.id && editing.col === c;
            const value = r.data[c];
            if (isEditing) {
              return (
                <td key={c} className="cell editing" data-label={c}>
                  <input
                    autoFocus
                    defaultValue={value ?? ''}
                    aria-label={`Edit ${c}`}
                    onFocus={(e) => e.target.select()}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') e.currentTarget.blur();
                      if (e.key === 'Escape') {
                        e.currentTarget.dataset.cancel = '1';
                        e.currentTarget.blur();
                      }
                    }}
                    onBlur={(e) => {
                      if (!e.currentTarget.dataset.cancel) onEdit(r.id, c, e.currentTarget.value.trim());
                      setEditing(null);
                    }}
                  />
                </td>
              );
            }
            return (
              <td
                key={c}
                className="cell"
                data-label={c}
                tabIndex={0}
                title="Double-click to edit"
                onDoubleClick={(e) => {
                  e.preventDefault();
                  setEditing({ id: r.id, col: c });
                }}
                onKeyDown={(e) => e.key === 'Enter' && setEditing({ id: r.id, col: c })}
              >
                {value != null ? <CellValue value={String(value)} /> : null}
              </td>
            );
          })}
          <LabelCell
            label={r.label || ''}
            editing={!!editing && editing.id === r.id && editing.col === LABEL}
            onStart={() => setEditing({ id: r.id, col: LABEL })}
            onDone={(value) => {
              setEditing(null);
              if (value !== null && value !== (r.label || '')) onLabel(r.id, value);
            }}
          />
          <RemarkCell
            remark={r.remark || ''}
            editing={!!editing && editing.id === r.id && editing.col === REMARK}
            onStart={() => setEditing({ id: r.id, col: REMARK })}
            onDone={(value) => {
              if (value !== null && value !== (r.remark || '')) onRemark(r.id, value);
              setEditing(null);
            }}
          />
          {keepSource ? (
            <td className="source" data-label="Source" title={r.source || ''}>
              {r.source || ''}
            </td>
          ) : null}
          <td className="actions">
            {r.source ? (
              <button className="icon info" title="Explain how this row was extracted" aria-label="Explain extraction" onClick={() => onExplain(r.source)}>
                ?
              </button>
            ) : null}
            <button className="icon" title="Delete row" aria-label="Delete row" onClick={() => onDelete(r.id)}>
              ✕
            </button>
          </td>
        </tr>
    );
  };

  const span = 4 + cols.length + (keepSource ? 1 : 0);
  const totalRow = (label: string, value: number, className: string, parts = '') => (
    <tr className={className}>
      <td className="meta num" />
      <td className="meta total-label">
        {label}
        {parts ? <span className="split-note">{parts}</span> : null}
      </td>
      {cols.map((c, ci) => (
        // The first column also carries the label, for the phone table (which hides # and Captured).
        <td
          key={c}
          className={(c === sumBy ? 'cell total-value' : 'cell no-total') + (ci === 0 ? ' first-col' : '')}
          data-label={c}
          data-total-label={ci === 0 && c !== sumBy ? label : undefined}
        >
          {c === sumBy ? formatNumber(value) : ''}
        </td>
      ))}
      <td className="label-cell no-total" />
      <td className="remark no-total" />
      {keepSource ? <td className="source" /> : null}
      <td className="actions" />
    </tr>
  );
  const grouped = !!groupBy && groups.length > 0;

  return (
    <>
      <datalist id="labelOptions">
        {labelOptions.map((o) => (
          <option key={o} value={o} />
        ))}
      </datalist>
      <datalist id="remarkOptions">
        {remarkOptions.map((o) => (
          <option key={o} value={o} />
        ))}
      </datalist>
    <table id="table">
      <thead>
        <tr>
          {th('#', null, 'col-num')}
          <th className="col-time" data-sort={sort.col === '__time' ? sort.dir : undefined} onClick={() => onSort('__time')}>
            Captured
          </th>
          {cols.map((c) => (
            <th key={c} data-sort={sort.col === c ? sort.dir : undefined} onClick={() => onSort(c)}>
              {c}
            </th>
          ))}
          <th className="label-col" data-sort={sort.col === LABEL ? sort.dir : undefined} onClick={() => onSort(LABEL)}>
            Label
          </th>
          <th className="remark-col" data-sort={sort.col === REMARK ? sort.dir : undefined} onClick={() => onSort(REMARK)}>
            Remarks
          </th>
          {keepSource ? th('Source text', null, 'source-col') : null}
          {th('')}
        </tr>
      </thead>
      {grouped ? (
        groups.map((g) => (
          <tbody key={'group:' + g.key} className="group">
            <tr className="group-head">
              <th colSpan={span} scope="rowgroup">
                <span className="group-name">
                  {groupBy}: <b>{g.label}</b>
                </span>
                <span className="group-meta">
                  {plural(g.rows.length, 'row')}
                  {sumBy ? ` · ${sumBy} ${formatNumber(g.total)}` : ''}
                  {split ? ` · ${splitText(g, true)}` : ''}
                </span>
              </th>
            </tr>
            {g.rows.map((r, i) => renderRow(r, i))}
            {sumBy ? totalRow(`Total ${g.label}`, g.total, 'subtotal', splitText(g, split)) : null}
          </tbody>
        ))
      ) : (
        <tbody>{list.map((r, i) => renderRow(r, i))}</tbody>
      )}
      {sumBy ? (
        <tfoot>
          {totalRow(
            grouped ? `All (${plural(list.length, 'row')})` : `Total (${plural(list.length, 'row')})`,
            total,
            'grand-total',
            // From the rows on screen, so hiding a group changes this the same
            // way it changes the total it sits beside.
            splitText(splitOf(list, sumBy), split)
          )}
        </tfoot>
      ) : null}
    </table>
    </>
  );
}
