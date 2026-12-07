/* Project files and table exports (CSV, JSON, PDF). Pure functions: no DOM. */
import { columnsOf, columnsOfRow, uid } from './store.ts';
import Pdf from './pdf.ts';
import type { ProjectDoc, Row, Rules, SettingsInput } from './types.ts';
import { formatNumber, splitText, summarize } from './summary.ts';
import type { ReportSection } from './pdf.ts';

export const PROJECT_APP = 'clipboard-extractor' as const;

export const fmtTime = (ts: number): string =>
  new Date(ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });

/** Rows in capture order (oldest capture first, clipboard order within a capture). */
export const sortedRows = (list: Row[]): Row[] =>
  list
    .map((r, i): [Row, number] => [r, i])
    .sort((a, b) => a[0].capturedAt - b[0].capturedAt || a[1] - b[1])
    .map(([r]) => r);

/** True when any row has a remark (exports then get a Remarks column). */
export const hasRemarks = (list: Row[]): boolean => list.some((r) => !!r.remark);

/** The same for labels: the column appears only once somebody has used one. */
export const hasLabelsOn = (list: Row[]): boolean => list.some((r) => !!(r.label || '').trim());

/** [header, ...rows] with a "Captured" column first, and "Remarks" last when there are any. */
export function matrixOf(list: Row[]): string[][] {
  const cols = columnsOf(list);
  const remarks = hasRemarks(list);
  const labels = hasLabelsOn(list);
  return [
    ['Captured', ...cols, ...(labels ? ['Label'] : []), ...(remarks ? ['Remarks'] : [])],
    ...list.map((r) => [new Date(r.capturedAt).toISOString(), ...cols.map((c) => r.data[c] ?? ''), ...(labels ? [r.label || ''] : []), ...(remarks ? [r.remark || ''] : [])]),
  ];
}

export function csvOf(list: Row[]): string {
  const esc = (v: string): string => (/[",\n\r]/.test(v) ? '"' + String(v).replace(/"/g, '""') + '"' : String(v));
  return '﻿' + matrixOf(list).map((r) => r.map(esc).join(',')).join('\r\n');
}

export const tsvOf = (list: Row[]): string =>
  matrixOf(list)
    .map((r) => r.map((v) => String(v).replace(/[\t\n\r]+/g, ' ')).join('\t'))
    .join('\n');

export function jsonOf(list: Row[]): string {
  return JSON.stringify(
    list.map((r) => {
      const o: Record<string, string> = { capturedAt: new Date(r.capturedAt).toISOString() };
      for (const c of columnsOfRow(r)) o[c] = r.data[c];
      if (r.label) o.label = r.label;
      if (r.remark) o.remarks = r.remark;
      return o;
    }),
    null,
    2
  );
}

const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? '' : 's'}`;

/**
 * PDF report for a table, plus characters the PDF fonts can't show.
 * With `groupBy` (e.g. Platform) and two or more groups: a summary per group, the
 * table of all rows, then one table per group. With `sumBy` (e.g. Credit): totals.
 */
export function pdfOf(
  name: string,
  list: Row[],
  { groupBy = '', sumBy = '' }: { groupBy?: string; sumBy?: string } = {}
): { bytes: Uint8Array<ArrayBuffer>; unsupported: string[] } {
  const cols = columnsOf(list);
  const remarks = hasRemarks(list);
  const labels = hasLabelsOn(list);
  // No "Captured" column: that is when this browser read the clipboard, not
  // when anything in the row happened, and beside an extracted Date column it
  // was a second date competing for the width. CSV, TSV and the copied table
  // keep it - they are the data, this is a report.
  const columns = ['#', ...cols, ...(labels ? ['Label'] : []), ...(remarks ? ['Remarks'] : [])];
  const toRows = (rows: Row[]): string[][] =>
    rows.map((r, i) => [String(i + 1), ...cols.map((c) => r.data[c] ?? ''), ...(labels ? [r.label || ''] : []), ...(remarks ? [r.remark || ''] : [])]);
  // The label takes the '#' cell, which is where "Captured" used to push it.
  const totalRow = (label: string, total: number): string[] | undefined =>
    sumBy ? [label, ...cols.map((c) => (c === sumBy ? formatNumber(total) : '')), ...(labels ? [''] : []), ...(remarks ? [''] : [])] : undefined;

  const s = summarize(list, groupBy, sumBy);
  const grouped = groupBy && s.groups.length >= 2;
  const totalText = sumBy ? ` · total ${sumBy}: ${formatNumber(s.total)}` : '';
  // The same phrase the screen shows, so a printed report and the table it was
  // printed from carry the same breakdown.
  const splitNote = (part: Parameters<typeof splitText>[0]): string => (s.split ? ` · ${splitText(part, true)}` : '');
  const sections: ReportSection[] = [];

  if (grouped) {
    const groupsWord = `${groupBy.toLowerCase()}${/s$/i.test(groupBy) ? '' : 's'}`;
    sections.push({
      heading: `Summary by ${groupBy}`,
      columns: [groupBy, 'Rows', ...(sumBy ? [`Total ${sumBy}`] : []), ...(s.split ? ['Labelled', 'Unlabelled'] : [])],
      rows: s.groups.map((g) => [
        g.label,
        String(g.rows.length),
        ...(sumBy ? [formatNumber(g.total)] : []),
        ...(s.split ? [formatNumber(g.labelled), formatNumber(g.unlabelled)] : []),
      ]),
      totalRow: [
        `All ${groupsWord}`,
        String(s.count),
        ...(sumBy ? [formatNumber(s.total)] : []),
        ...(s.split ? [formatNumber(s.labelled), formatNumber(s.unlabelled)] : []),
      ],
    });
    sections.push({
      heading: `All ${groupsWord}`,
      note: `${plural(s.count, 'row')}${totalText}${splitNote(s)}`,
      columns,
      rows: toRows(list),
      totalRow: totalRow(`Total (${plural(s.count, 'row')})`, s.total),
    });
    for (const g of s.groups) {
      sections.push({
        heading: `${groupBy}: ${g.label}`,
        note: `${plural(g.rows.length, 'row')}${sumBy ? ` · total ${sumBy}: ${formatNumber(g.total)}` : ''}${splitNote(g)}`,
        columns,
        rows: toRows(g.rows),
        totalRow: totalRow(`Total ${g.label}`, g.total),
      });
    }
  } else {
    sections.push({ columns, rows: toRows(list), totalRow: totalRow(`Total (${plural(list.length, 'row')})`, s.total) });
  }

  const bytes = Pdf.report({
    title: name,
    subtitle:
      `${plural(list.length, 'row')} · ${plural(cols.length, 'column')}` +
      (grouped ? ` · ${plural(s.groups.length, groupBy.toLowerCase())}` : '') +
      totalText +
      ` · exported ${new Date().toLocaleString()}`,
    sections,
    footer: 'Clipboard Extractor',
  });
  const allText = name + sections.map((sec) => [sec.heading, sec.note, ...sec.columns, ...sec.rows.flat(), ...(sec.totalRow || [])].join('')).join('');
  return { bytes, unsupported: Pdf.unsupported(allText) };
}

/** Project file contents (also what "Open from file" reads). */
export function fileOf(doc: ProjectDoc): ProjectFile {
  return {
    app: PROJECT_APP,
    type: 'project',
    version: 2,
    name: doc.name,
    createdAt: new Date(doc.createdAt).toISOString(),
    savedAt: new Date(doc.savedAt || Date.now()).toISOString(),
    rules: doc.rules,
    rows: doc.rows,
  };
}

/** What a project file contains. */
export interface ProjectFile {
  app: typeof PROJECT_APP;
  type: 'project';
  version: 2;
  name: string;
  createdAt: string;
  savedAt: string;
  rules: Rules | SettingsInput | null;
  rows: Row[];
}

/** A project read from a file. */
export interface ParsedProject {
  name: string;
  createdAt: number;
  rules: Rules | SettingsInput | null;
  rows: Row[];
}

type Loose = Record<string, unknown>;

/** Read a project file (v1 or v2) or a "Table as JSON" download. Throws if it is neither. */
export function parseProject(input: unknown, fileName?: string): ParsedProject {
  const toRow = (src: Loose, clipId: string): Row => {
    const data = (src.data && typeof src.data === 'object' ? src.data : src) as Loose;
    const clean: Record<string, string> = {};
    const order: string[] = [];
    for (const [k, v] of Object.entries(data)) {
      if ((k === 'capturedAt' || k === 'remarks' || k === 'label') && data === src) continue;
      if (v == null || v === '' || typeof v === 'object') continue;
      clean[String(k)] = String(v);
      order.push(String(k));
    }
    const ts = typeof src.capturedAt === 'number' ? src.capturedAt : Date.parse(String(src.capturedAt));
    return {
      id: typeof src.id === 'string' && src.data ? src.id : uid(),
      clipId: src.data && typeof src.clipId === 'string' && src.clipId ? src.clipId : clipId,
      capturedAt: Number.isFinite(ts) ? ts : Date.now(),
      data: clean,
      cols: Array.isArray(src.cols) ? (src.cols as string[]).filter((c) => c in clean) : order,
      source: typeof src.source === 'string' ? src.source : '',
      ...(typeof src.label === 'string' && src.label ? { label: src.label } : {}),
      ...(typeof src.remark === 'string' && src.remark ? { remark: src.remark } : typeof src.remarks === 'string' && src.remarks ? { remark: src.remarks } : {}),
    };
  };
  const baseName = String(fileName || '').replace(/\.json$/i, '') || 'Untitled project';

  const obj = input as Loose | null;
  if (obj && !Array.isArray(obj) && obj.app === PROJECT_APP && Array.isArray(obj.rows)) {
    const clip = uid();
    const created = Date.parse(String(obj.createdAt));
    return {
      name: typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : baseName,
      createdAt: Number.isFinite(created) ? created : Date.now(),
      rules: (obj.rules || obj.settings || null) as ParsedProject['rules'],
      rows: (obj.rows as unknown[]).filter((r): r is Loose => !!r && typeof r === 'object').map((r) => toRow(r, clip)),
    };
  }
  if (Array.isArray(input) && input.every((x) => x && typeof x === 'object' && !Array.isArray(x))) {
    const clip = uid();
    return { name: baseName, createdAt: Date.now(), rules: null, rows: (input as Loose[]).map((r) => toRow(r, clip)) };
  }
  throw new Error('This is not a Clipboard Extractor project file.');
}
