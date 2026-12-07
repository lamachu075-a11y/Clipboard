import test from 'node:test';
import assert from 'node:assert/strict';
import { formatNumber, hasLabels, LABEL_KEY, NO_VALUE, numericColumns, numericValue, resolveGroupBy, resolveSumBy, splitText, summarize } from '../lib/summary.ts';
import type { Row } from '../lib/types.ts';

let n = 0;
const row = (data: Record<string, string>): Row => ({ id: String(++n), clipId: 'c', capturedAt: n, data, source: '' });

const ROWS = [
  row({ Date: 'March 9, 2026', Platform: 'os', Credit: '5555' }),
  row({ Date: 'March 10, 2026', Platform: 'android', Credit: '1,200' }),
  row({ Date: 'March 11, 2026', Platform: 'OS', Credit: '300.5' }),
  row({ Date: 'March 12, 2026', Credit: '45' }),
];

test('numericValue reads plain, formatted and currency numbers', () => {
  assert.equal(numericValue('5555'), 5555);
  assert.equal(numericValue('5,555'), 5555);
  assert.equal(numericValue('$1,250.50'), 1250.5);
  assert.equal(numericValue('Rs. 300'), 300);
  assert.equal(numericValue('-12.5 %'), -12.5);
  assert.equal(numericValue('500 USD'), 500);
  assert.equal(numericValue('os'), null);
  assert.equal(numericValue('March 9, 2026'), null);
  assert.equal(numericValue(''), null);
});

test('numericColumns finds the number columns', () => {
  assert.deepEqual(numericColumns(ROWS), ['Credit']);
});

test('auto group-by picks Platform, auto total picks Credit', () => {
  assert.equal(resolveGroupBy(ROWS, 'auto'), 'Platform');
  assert.equal(resolveSumBy(ROWS, 'auto'), 'Credit');
  assert.equal(resolveGroupBy(ROWS, ''), '');
  assert.equal(resolveGroupBy(ROWS, 'date'), 'Date');
  assert.equal(resolveSumBy(ROWS, 'Date'), '', 'a text column cannot be totalled');
  assert.equal(resolveGroupBy([row({ Email: 'a@b.c' })], 'auto'), '');
});

test('summarize groups by platform (case-insensitive), sorts groups, totals each', () => {
  const s = summarize(ROWS, 'Platform', 'Credit');
  assert.deepEqual(
    s.groups.map((g) => [g.label, g.rows.length, g.total]),
    [
      ['android', 1, 1200],
      ['os', 2, 5855.5],
      ['(no value)', 1, 45],
    ]
  );
  assert.equal(s.total, 7100.5);
  assert.equal(s.count, 4);
});

test('summarize without grouping still totals', () => {
  const s = summarize(ROWS, '', 'Credit');
  assert.equal(s.groups.length, 0);
  assert.equal(s.total, 7100.5);
});

test('formatNumber', () => {
  assert.equal(formatNumber(7100.5), '7,100.5');
  assert.equal(formatNumber(1234567), '1,234,567');
});

/* ---------------------------- labels on rows ----------------------------- */

const labelled = (id: string, platform: string, credit: string, label?: string): Row => ({
  id,
  clipId: 'c',
  capturedAt: 1,
  source: '',
  data: { Platform: platform, Credit: credit },
  cols: ['Platform', 'Credit'],
  ...(label ? { label } : {}),
});

const MIXED: Row[] = [
  labelled('1', 'vblink', '1500', 'Monday'),
  labelled('2', 'vblink', '4672', 'Monday'),
  labelled('3', 'juwa', '300', 'Tuesday'),
  labelled('4', 'juwa', '200'),
];

test('rows are totalled by the label somebody put on them', () => {
  const s = summarize(MIXED, resolveGroupBy(MIXED, LABEL_KEY), 'Credit');
  assert.deepEqual(
    s.groups.map((g) => [g.label, g.rows.length, g.total]),
    [
      ['Monday', 2, 6172],
      ['Tuesday', 1, 300],
      [NO_VALUE, 1, 200],
    ]
  );
});

test('an unlabelled row still counts towards the grand total', () => {
  const s = summarize(MIXED, resolveGroupBy(MIXED, LABEL_KEY), 'Credit');
  assert.equal(s.total, 6672);
  assert.equal(s.count, 4);
});

// The label is chosen by name and needs no column to exist, so it can be
// chosen BEFORE anything has been labelled - which is the order somebody
// actually works in.
test('grouping by label can be chosen before any row has one', () => {
  const bare = [labelled('1', 'vblink', '10')];
  assert.equal(resolveGroupBy(bare, LABEL_KEY), LABEL_KEY);
  const s = summarize(bare, LABEL_KEY, 'Credit');
  assert.deepEqual(s.groups.map((g: { label: string }) => g.label), [NO_VALUE]);
});

test('grouping by a column is unchanged by labels being present', () => {
  const s = summarize(MIXED, resolveGroupBy(MIXED, 'auto'), 'Credit');
  assert.deepEqual(
    s.groups.map((g) => [g.label, g.total]),
    [
      ['juwa', 500],
      ['vblink', 6172],
    ]
  );
});

// A column genuinely called "Label" is somebody's data, not this feature.
test('an extracted column called Label is not mistaken for the row label', () => {
  const rows: Row[] = [
    { id: '1', clipId: 'c', capturedAt: 1, source: '', data: { Label: 'from the text', Credit: '5' }, cols: ['Label', 'Credit'], label: 'mine' },
  ];
  assert.equal(summarize(rows, resolveGroupBy(rows, 'Label'), 'Credit').groups[0].label, 'from the text');
  assert.equal(summarize(rows, LABEL_KEY, 'Credit').groups[0].label, 'mine');
});

test('hasLabels says whether anybody has used one', () => {
  assert.equal(hasLabels(MIXED), true);
  assert.equal(hasLabels([labelled('1', 'x', '1')]), false);
});

test("a platform's total splits into its labelled and unlabelled parts", () => {
  const rows = [
    { ...row({ Platform: 'os', Credit: '100' }), label: 'paid' },
    { ...row({ Platform: 'os', Credit: '25' }), label: '  ' }, // blank is not a label
    row({ Platform: 'os', Credit: '75' }),
    { ...row({ Platform: 'android', Credit: '400' }), label: 'paid' },
  ];
  const s = summarize(rows, 'Platform', 'Credit');
  assert.equal(s.split, true);

  const os = s.groups.find((g) => g.key === 'os')!;
  assert.deepEqual([os.total, os.labelled, os.unlabelled], [200, 100, 100]);

  const android = s.groups.find((g) => g.key === 'android')!;
  assert.deepEqual([android.total, android.labelled, android.unlabelled], [400, 400, 0]);

  // The parts of every total add up to it, including the grand total.
  assert.deepEqual([s.total, s.labelled, s.unlabelled], [600, 500, 100]);
  for (const g of [...s.groups, s]) assert.equal(g.labelled + g.unlabelled, g.total);
});

test('the split is off when it would say nothing', () => {
  // Nothing labelled: a total and a zero.
  assert.equal(summarize(ROWS, 'Platform', 'Credit').split, false);

  const labelled = [{ ...row({ Platform: 'os', Credit: '100' }), label: 'paid' }];
  // Grouped BY the label: each group is already one label.
  assert.equal(summarize(labelled, LABEL_KEY, 'Credit').split, false);
  // Nothing being totalled.
  assert.equal(summarize(labelled, 'Platform', '').split, false);
});

test('splitText reads as a phrase, and is empty when the split is off', () => {
  const part = { total: 600, labelled: 1500.5, unlabelled: 3000 };
  assert.equal(splitText(part, true), '1,500.5 labelled · 3,000 unlabelled');
  assert.equal(splitText(part, false), '');
});
