import test from "node:test";
import assert from "node:assert/strict";

import { findSummaryRows, summaryNotice, SUMMARY_REASON } from "./excluded.js";

const row = (id, date, narration, amount, balance) =>
  ({ id, date, narration, amount, balance });

// Two real payments, a closing balance that a summary line copies as its
// amount, and a future date with no narration.
const statement = [
  row(1, "2026-01-01", "SALARY CR", 100000, 1100000),
  row(2, "2026-01-02", "UPI MERCHANT", -20000, 1080000),
];

test("a summary row with all four signals is found", () => {
  assert.deepEqual(findSummaryRows([
    ...statement,
    row(3, "2027-01-01", "", 1080000, 1090000),
  ]), [3]);
});

test("a summary row with an amount far above every printed balance is found", () => {
  assert.deepEqual(findSummaryRows([
    ...statement,
    row(3, "2027-01-01", "", 27813018 * 100000, 1090000),
  ]), [3]);
});

test("the same future row with a plausible amount is not a summary row", () => {
  assert.deepEqual(findSummaryRows([
    ...statement,
    row(3, "2027-01-01", "", 500000, 1090000),
  ]), []);
});

test("a huge future amount with narration is never a summary row", () => {
  assert.deepEqual(findSummaryRows([
    ...statement,
    row(3, "2027-01-01", "A REAL CREDIT", 27813018 * 100000, 1090000),
  ]), []);
});

test("a huge future amount that chains still keeps its row", () => {
  assert.deepEqual(findSummaryRows([
    ...statement,
    row(3, "2027-01-01", "", 12000000, 13080000),
  ]), []);
});

test("a row with any narration is never a summary row", () => {
  assert.deepEqual(findSummaryRows([
    ...statement,
    row(3, "2027-01-01", "OPENING BALANCE", 1080000, 1090000),
  ]), []);
});

test("a future-dated row with narration stays even when its balance breaks", () => {
  assert.deepEqual(findSummaryRows([
    ...statement,
    row(3, "2027-01-01", "CLOSING BALANCE", 1080000, 1090000),
  ]), []);
});

test("an amount that is not a balance the statement printed is not enough", () => {
  assert.deepEqual(findSummaryRows([
    ...statement,
    row(3, "2027-01-01", "", 999, 1090000),
  ]), []);
});

test("a row that chains is not a summary row even with no narration", () => {
  assert.deepEqual(findSummaryRows([
    ...statement,
    row(3, "2027-01-01", "", 1100000, 2180000),
  ]), []);
});

test("the notice names the count and the broken chain", () => {
  assert.equal(summaryNotice(2),
    "2 rows that look like statement summaries were hidden. They broke the balance chain.");
  assert.equal(summaryNotice(1),
    "1 row that looks like a statement summary was hidden. It broke the balance chain.");
  assert.equal(SUMMARY_REASON, "statement-summary");
});
