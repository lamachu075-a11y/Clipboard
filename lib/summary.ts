/*
 * Group rows by a column (e.g. Platform) and total a numeric column (e.g. Credit).
 * Pure functions: used by the table, the PDF report and the tests.
 */
import { columnsOf } from './store.ts';
import type { Row } from './types.ts';

/** Column names that are grouped / totalled automatically when present. */
const AUTO_GROUP = ['platform'];
const AUTO_SUM = ['credit', 'amount', 'total'];

/**
 * The number in a value such as "5555", "5,555", "$1,250.50", "Rs. 300", "-12.5 %";
 * null if it is not a number.
 */
export function numericValue(value: unknown): number | null {
  if (value == null) return null;
  const s = String(value).trim();
  if (!s) return null;
  // Allow a currency symbol/code and spaces around one number.
  const m = /^[^\d+-]{0,4}?\s*([+-]?\d[\d,  ]*(?:\.\d+)?)\s*[^\d]{0,4}$/.exec(s);
  if (!m) return null;
  const n = Number(m[1].replace(/[,  ]/g, ''));
  return Number.isFinite(n) ? n : null;
}

/** Columns where (almost) every filled-in value is a number. */
export function numericColumns(rows: Row[]): string[] {
  return columnsOf(rows).filter((col) => {
    let filled = 0;
    let numbers = 0;
    for (const r of rows) {
      const v = r.data[col];
      if (v == null || v === '') continue;
      filled++;
      if (numericValue(v) !== null) numbers++;
    }
    return filled > 0 && numbers / filled >= 0.8;
  });
}

const findColumn = (cols: string[], wanted: string[]): string => cols.find((c) => wanted.includes(c.toLowerCase())) || '';

/**
 * Grouping by the label somebody put on the rows themselves.
 *
 * A sentinel rather than a column name, because a label is not in `r.data` -
 * it is on the row - and because an extracted column genuinely called "Label"
 * must not silently become this. The `@` cannot appear in a column name: those
 * come from field labels, and the custom-field editor does not allow one.
 */
export const LABEL_KEY = '@label';

/** What a row is grouped by: its own label, or one of its extracted columns. */
export const groupValueOf = (row: Row, groupBy: string): string =>
  String((groupBy === LABEL_KEY ? row.label : row.data[groupBy]) ?? '').trim();

/** True when anybody has labelled anything - exports and pickers ask this. */
export const hasLabels = (rows: Row[]): boolean => rows.some((r) => !!(r.label || '').trim());

/** The column to group by: the chosen one if it exists, a "Platform" column for 'auto', or ''. */
export function resolveGroupBy(rows: Row[], choice: string): string {
  // Asked for by name, and it needs no column to exist - the labels are on the
  // rows. Offered even when nothing is labelled yet, so choosing it and then
  // labelling rows works in that order.
  if (choice === LABEL_KEY) return LABEL_KEY;
  const cols = columnsOf(rows);
  if (choice === 'auto') return findColumn(cols, AUTO_GROUP);
  return cols.find((c) => c.toLowerCase() === choice.toLowerCase()) || '';
}

/** The column to total: the chosen one if numeric, "Credit"/"Amount"/"Total" for 'auto', or ''. */
export function resolveSumBy(rows: Row[], choice: string): string {
  const nums = numericColumns(rows);
  if (choice === 'auto') return findColumn(nums, AUTO_SUM);
  return nums.find((c) => c.toLowerCase() === choice.toLowerCase()) || '';
}

/** A total, and the parts of it that came from labelled and unlabelled rows. */
export interface Split {
  total: number;
  labelled: number;
  unlabelled: number;
}

export interface Group extends Split {
  /** The group's value of the group-by column ('' when missing). */
  key: string;
  label: string;
  rows: Row[];
}

export interface Summary extends Split {
  groupBy: string;
  sumBy: string;
  groups: Group[];
  count: number;
  /**
   * Whether the labelled/unlabelled parts are worth showing.
   *
   * False when nothing is labelled - there would be one number and a zero -
   * and false when the grouping IS the label, because then every group is one
   * label already and splitting it again says nothing.
   */
  split: boolean;
}

export const NO_VALUE = '(no value)';

/** Sum of a column over rows (non-numbers count as 0). */
export function sumOf(rows: Row[], col: string): number {
  let t = 0;
  for (const r of rows) t += numericValue(r.data[col]) ?? 0;
  return Math.round(t * 100) / 100;
}

/** True when this row carries a label of its own. */
const isLabelled = (row: Row): boolean => !!(row.label || '').trim();

/**
 * A column's total over rows, and the same total split by whether the row is
 * labelled. The parts always add up to the whole: every row is in exactly one
 * of them, and rounding is applied to each sum rather than carried between.
 */
export function splitOf(rows: Row[], col: string): Split {
  if (!col) return { total: 0, labelled: 0, unlabelled: 0 };
  return {
    total: sumOf(rows, col),
    labelled: sumOf(rows.filter(isLabelled), col),
    unlabelled: sumOf(rows.filter((r) => !isLabelled(r)), col),
  };
}

/**
 * Split rows into groups by `groupBy` (keeping their order inside each group),
 * groups sorted by name; with totals of `sumBy`.
 */
export function summarize(rows: Row[], groupBy: string, sumBy: string): Summary {
  const groups = new Map<string, Group>();
  if (groupBy) {
    for (const r of rows) {
      const raw = groupValueOf(r, groupBy);
      const id = raw.toLowerCase();
      let g = groups.get(id);
      if (!g) groups.set(id, (g = { key: raw, label: raw || NO_VALUE, rows: [], total: 0, labelled: 0, unlabelled: 0 }));
      g.rows.push(r);
    }
  }
  const list = [...groups.values()].sort((a, b) => {
    if (!a.key !== !b.key) return a.key ? -1 : 1; // "(no value)" last
    return a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: 'base' });
  });
  for (const g of list) Object.assign(g, splitOf(g.rows, sumBy));
  return {
    groupBy,
    sumBy,
    groups: list,
    ...splitOf(rows, sumBy),
    count: rows.length,
    split: !!sumBy && groupBy !== LABEL_KEY && hasLabels(rows),
  };
}

/**
 * The labelled/unlabelled parts as one phrase, for putting beside a total.
 * '' when the split is off, so callers can append it unconditionally.
 */
export const splitText = (part: Split, show: boolean): string =>
  show ? `${formatNumber(part.labelled)} labelled \u00b7 ${formatNumber(part.unlabelled)} unlabelled` : '';

/** A total for display: thousands separators, up to 2 decimals. */
export const formatNumber = (n: number): string => n.toLocaleString('en-US', { maximumFractionDigits: 2 });
