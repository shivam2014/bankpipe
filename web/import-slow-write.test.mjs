// A database write can be slow, but it is not a failed import. The row must
// say it is still saving and wait for the write; it must never call the rows
// browser-only while the write is in flight, because no browser copy holds
// them. These tests lift the page's own import and status functions.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { escapeHtml as esc } from "./escape.js";

const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const between = (start, end) => {
  const from = html.indexOf(start);
  const to = html.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `could not read ${start} … ${end}`);
  return html.slice(from, to);
};

// The page's own import function, with its module loader passed in so the test
// can make the store slow or refuse. Everything else is the real dependency.
function loadImport(store, slowMs = 20) {
  const one = between("async function bpBatchImportOne", "window.bpBatchImport =");
  const status = between("function bpImportBankStatus", "function bpImportBankRowHtml");
  return new Function(
    "BP_IMPORT_SLOW_MS", "bpStoreModule", "bpBatchRender", "chronological",
    "reorderByChain", "bpStatementReceipt", "bpBatchCreateAccount", "window",
    `${one}\n${status}\nreturn { bpBatchImportOne, bpImportBankStatus };`,
  )(slowMs, async () => store, () => {}, (parsed) => parsed.rows, (rows) => ({ rows }),
    () => ({}), () => { throw new Error("not used"); }, { bp: { demo: false } });
}

function loadStatusHtml() {
  const status = between("function bpBatchStatusHtml", "function bpBatchAccountOptions");
  return new Function("esc", "PDF_PASSWORD_WRONG",
    `${status}\nreturn bpBatchStatusHtml;`)(esc, "");
}

const plain = (entry, status) => {
  const state = status(entry);
  return `${state.label} ${state.note}`.trim();
};

const entry = () => ({
  id: 1, name: "statement.csv", accountId: "test-bank", status: "importing",
  message: "", parsed: { rows: [{ date: "2024-04-02", amount: 100000,
    balance: 1100000, description: "SALARY CR" }] },
});

test("a slow store write shows a wait, never a browser-only import", async () => {
  const opened = {};
  const store = {
    openDb: () => new Promise((done) => { opened.release = done; }),
    importRows: async () => ({ inserted: 1, duplicates: 0, corrected: 0, breaks: 0 }),
  };
  const { bpBatchImportOne, bpImportBankStatus } = loadImport(store);
  const row = entry();
  const pending = bpBatchImportOne(row, "batch");
  await new Promise((done) => setTimeout(done, 5));
  assert.match(plain(row, bpImportBankStatus), /Saving to the database/,
    "the row says it is waiting from the first moment");
  assert.doesNotMatch(plain(row, bpImportBankStatus), /browser only/i,
    "a live write is never called browser-only");
  await new Promise((done) => setTimeout(done, 30));
  assert.match(plain(row, bpImportBankStatus), /Still saving to the database/,
    "a slow write becomes a visible wait");
  assert.equal(bpImportBankStatus(row).reload, true, "the wait offers an escape");
  const markup = loadStatusHtml()(row);
  assert.match(markup, /Still saving to the database/);
  assert.match(markup, /Reload/);
  assert.doesNotMatch(plain(row, bpImportBankStatus), /browser only/i,
    "the waiting row is never called browser-only");

  opened.release();
  await pending;
  assert.equal(row.result.inserted, 1, "the finished write reports its rows");
  assert.equal(row.result.browserOnly, undefined, "there is no browser copy to fall back to");
  assert.equal(row.reload, false, "the escape goes away when the write finishes");
});

test("a store that refuses the rows reports an error, not an import", async () => {
  const store = {
    openDb: async () => ({}),
    importRows: async () => { throw new Error("disk full"); },
  };
  const { bpBatchImportOne, bpImportBankStatus } = loadImport(store);
  const row = entry();
  await assert.rejects(() => bpBatchImportOne(row, "batch"),
    /Not saved to the database: disk full/);
  row.status = "error";
  row.message = "Not saved to the database: disk full";
  assert.equal(bpImportBankStatus(row).label, "Not saved", "a write failure is not a read failure");
});

test("no import screen prints a browser-only label", () => {
  assert.doesNotMatch(html, /browser only/i);
  assert.doesNotMatch(html, /browserOnly/);
});
