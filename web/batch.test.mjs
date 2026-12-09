import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { choosePdfBlock, duplicateFile, accountLabel, batchPressOwner,
  bankRowOwnsPress, planRowOwnsPress } from "./batch.js";

const block = (number, count) => ({
  number,
  rows: Array.from({ length: count }, (_, i) => ({ date: `2026-10-${String(i + 1).padStart(2, "0")}` })),
});

test("a PDF with no transaction block is refused", () => {
  assert.deepEqual(choosePdfBlock([]), { error: "No transactions found in this PDF." });
  assert.deepEqual(choosePdfBlock([{ number: "7585", rows: [] }]),
    { error: "No transactions found in this PDF." });
});

test("a PDF with exactly one block of transactions is accepted", () => {
  const one = block("7585", 2);
  assert.deepEqual(choosePdfBlock([one]), { block: one });
  // An empty summary block does not count as a second account.
  assert.deepEqual(choosePdfBlock([{ number: "9999", rows: [] }, one]), { block: one });
});

test("a PDF with two accounts of transactions is refused whole", () => {
  assert.deepEqual(choosePdfBlock([block("7585", 1), block("9911", 3)]), {
    error: "This PDF has transactions for more than one account. Split it per account and import one file per account.",
  });
});

test("duplicateFile marks later copies and clears stale marks", () => {
  const entries = [
    { name: "a.csv", sha256: "aa" },
    { name: "b.csv", sha256: "bb" },
    { name: "copy-of-a.csv", sha256: "aa" },
    { name: "no-hash.csv", sha256: "" },
  ];
  assert.equal(duplicateFile(entries), entries);
  assert.equal(entries[0].duplicateOf, 0);
  assert.equal(entries[1].duplicateOf, 0);
  assert.equal(entries[2].duplicateOf, 1);
  assert.equal(entries[3].duplicateOf, 0);

  entries.splice(0, 1);
  duplicateFile(entries);
  assert.equal(entries[0].duplicateOf, 0, "the remaining copy is no longer a duplicate");
  assert.equal(entries[1].duplicateOf, 0, "an empty hash never duplicates");
});

test("accountLabel names the destination with its last four digits", () => {
  const accounts = [
    { id: "pnb-savings", label: "PNB savings", number: "001234567585" },
    { id: "hdfc", label: "HDFC salary", number: "" },
  ];
  assert.equal(accountLabel({ accountId: "pnb-savings" }, accounts), "PNB savings · …7585");
  assert.equal(accountLabel({ accountId: "hdfc" }, accounts), "HDFC salary");
  assert.equal(accountLabel({ guessId: "pnb-savings" }, accounts), "PNB savings · …7585");
  assert.equal(accountLabel({ accountId: "__new__" }, accounts), "");
  assert.equal(accountLabel({ accountId: "missing" }, accounts), "");
});

// --- where the one import press lives ---------------------------------------

const bankEntry = (over = {}) => ({ id: 1, name: "statement.csv",
  status: "ready", duplicateOf: 0, ...over });
const countsFor = (entries) => ({
  ready: entries.filter((entry) => entry.status === "ready" && !entry.duplicateOf).length,
  waiting: entries.filter((entry) =>
    ["locked", "needs-account", "error"].includes(entry.status)).length,
});

test("one ready bank statement carries the press and hides the batch bar", () => {
  const entries = [bankEntry()];
  const counts = countsFor(entries);
  assert.equal(batchPressOwner(counts), "row");
  assert.equal(bankRowOwnsPress(entries[0], counts), true);
});

test("two ready statements bring the bar back and leave the rows unarmed", () => {
  const entries = [bankEntry({ id: 1 }),
    bankEntry({ id: 2, name: "second.csv" })];
  const counts = countsFor(entries);
  assert.equal(batchPressOwner(counts), "bar");
  assert.equal(bankRowOwnsPress(entries[0], counts), false);
  assert.equal(bankRowOwnsPress(entries[1], counts), false);
});

test("a waiting file keeps the press in the bar, not on the ready row", () => {
  const entries = [bankEntry(), bankEntry({ id: 2, status: "locked" })];
  const counts = countsFor(entries);
  assert.equal(batchPressOwner(counts), "bar");
  assert.equal(bankRowOwnsPress(entries[0], counts), false);
});

test("an empty, busy or duplicate queue never arms a row", () => {
  assert.equal(batchPressOwner({ ready: 0, waiting: 0 }), "");
  assert.equal(batchPressOwner({ ready: 1, waiting: 0 }, true), "bar");
  assert.equal(bankRowOwnsPress(bankEntry({ duplicateOf: 1 }),
    { ready: 1, waiting: 0 }), false);
});

test("one plan press owns a two-file plan only through the bar", () => {
  assert.equal(planRowOwnsPress({ ready: 1, waiting: 0 }), true);
  assert.equal(planRowOwnsPress({ ready: 2, waiting: 0 }), false,
    "two ready files are a batch, so the row must not press one file");
  assert.equal(planRowOwnsPress({ ready: 1, waiting: 1 }), false,
    "a waiting file moves the press to the bar");
  assert.equal(planRowOwnsPress({ ready: 1, waiting: 0 }, true), false,
    "a busy bar leaves the row without a press, not a disabled one");
});

test("the plan row asks the same press owner as the bar", () => {
  const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const between = (start, end) => {
    const from = html.indexOf(start);
    const to = html.indexOf(end, from + start.length);
    assert.ok(from >= 0 && to > from, `could not read ${start} … ${end}`);
    return html.slice(from, to);
  };
  const row = between("function bpImportPlanRowHtml", "function bpImportLooseType");
  assert.match(row, /const press = planRowOwnsPress\(bpImportQueueCounts\(\)/,
    "the plan row asks the one owner");
  const actions = between("function bpImportPlanActions", "function bpImportPlanRowHtml");
  assert.match(actions, /status\.key === "ready" && press/,
    "the row press is gated on the same decision");
});

test("the bar and the bank row ask one press owner", () => {
  const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const between = (start, end) => {
    const from = html.indexOf(start);
    const to = html.indexOf(end, from + start.length);
    assert.ok(from >= 0 && to > from, `could not read ${start} … ${end}`);
    return html.slice(from, to);
  };
  const bar = between("function bpImportBatchBarHtml", "function bpImportInboxRender");
  assert.match(bar, /if \(batchPressOwner\(counts, busy\) !== "bar"\) return ""/,
    "the bar draws only when the press belongs to it");
  const row = between("function bpImportBankRowHtml", "function bpImportBankRows");
  assert.match(row, /const press = bankRowOwnsPress\(entry, bpImportQueueCounts\(\)/,
    "the bank row asks the same decision as the bar");
  assert.match(row,
    /if \(press\) \{\s*actions\.push\(`<button class="btn primary"\s*onclick="bpImportQueueImport\(\)">Import this file<\/button>`\);\s*\}/,
    "the press sits in the row only behind that decision");
});

test("the inline module still parses as JavaScript", () => {
  const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const match = html.match(/<script type="module">([\s\S]*?)<\/script>/);
  assert.ok(match, "the inline module is present");
  const dir = mkdtempSync(join(tmpdir(), "bankpipe-inline-"));
  const file = join(dir, "module.mjs");
  try {
    writeFileSync(file, match[1]);
    const check = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
    assert.equal(check.status, 0, check.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
