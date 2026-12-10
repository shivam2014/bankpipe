// A holdings parser reports the rows it read and the rows it could not. The
// inbox refuses a holdings file with an unreadable row and names it, so a
// holding never disappears from net worth as a silent partial import. Other
// reports are a separate contract; the transactions report still drops a
// malformed ISIN. Synthetic identifiers only; the real statements never enter
// the repository.

import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { parsePortfolioReport } from "./digifinn-reports.js";
import { parseZerodhaHoldings, parseZerodhaHoldingsSheets } from "./zerodha.js";
import { detectImportFile } from "./import-flow.js";
import { parsedFileIdentity } from "./identity-ladder.js";
import { KITE_CONSOLE_SHEETS } from "./fixtures/import/samples.mjs";

const require = createRequire(import.meta.url);
const XLSX = require("./vendor/xlsx.full.min.js");

const isin = (n) => `INE${String(n).padStart(9, "0")}`;

const holdingsCsv = (...rows) => [
  '"DIGIFINN - HOLDINGS REPORT"',
  '"Demat Account No.","9999000000000009"',
  '"As Of","26 Oct 2026"',
  '"ISIN","Bond Name","Purchase date","Qty","Investment Value (₹)"',
  ...rows,
].join("\n");

// The message helper is loaded late so this file still starts on a checkout
// that predates the contract; the parser tests below then fail on behaviour.
async function messageOf(parsed, file) {
  const { unreadableMessage } = await import("./table-schema.js");
  return unreadableMessage(parsed, file);
}

const between = (html, start, end) => {
  const from = html.indexOf(start);
  const to = html.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `could not read ${start} … ${end}`);
  return html.slice(from, to);
};

const maybeBetween = (html, start, end) => {
  const from = html.indexOf(start);
  const to = html.indexOf(end, from + start.length);
  return from >= 0 && to > from ? html.slice(from, to) : "";
};

// The page's own inbox read path, lifted out of index.html and given its
// dependencies. On a checkout without the ready gate the read path still runs,
// reports its rows and marks the file ready; that is the behaviour the test
// below has to catch.
async function runInboxRead(entry, state) {
  const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const gate = maybeBetween(html, "function bpImportReadyGate",
    "async function bpImportInboxReadOne");
  const read = between(html, "async function bpImportInboxReadOne",
    "// A DigiFinn holdings report, CSV or XLSX");
  const builders = between(html, "function bpImportDigiFinnRows", "function bpImportCasRow");
  const sheet = between(html, "function sheetRows", "async function ssotGet");
  const { unreadableMessage } = await import("./table-schema.js");
  const factory = new Function(
    "bpImportInboxState", "bpImportInboxStatus", "detectImportFile",
    "parsePortfolioReport", "parseZerodhaHoldingsSheets", "passwordFailure",
    "unreadableMessage", "parsedFileIdentity", "XLSX",
    `${sheet}\n${builders}\n${gate}\n${read}\nreturn bpImportInboxReadOne;`,
  );
  const readOne = factory(
    () => state,
    () => {},
    detectImportFile,
    parsePortfolioReport,
    parseZerodhaHoldingsSheets,
    () => null,
    unreadableMessage,
    parsedFileIdentity,
    XLSX,
  );
  await readOne(entry);
}

const queuedEntry = (over = {}) => ({
  id: "inbox-test", name: "holdings.csv", status: "queued", error: "",
  kind: "", broker: "", asOf: "", accountKey: "", accountKind: "", rows: [],
  firstBuyByIsin: {}, termsByIsin: [], termsByLabel: [], trades: [], ...over,
});

test("a DigiFinn holdings file with one unreadable ISIN is refused by row", async () => {
  const parsed = parsePortfolioReport(holdingsCsv(
    `"${isin(1)}","10.00% TEST BOND 31 DEC 2030","23 Oct 2026","2","200000.00"`,
    '"INE00000001","9.50% TEST BOND 31 DEC 2027","1 Jan 2025","1","100000.00"',
  ), "holdings.csv");

  assert.equal(parsed.rows.length, 1, "the readable row is still reported");
  assert.equal(parsed.unreadable.length, 1, "the malformed row is reported, not dropped");
  assert.equal(parsed.unreadable[0].row, 6);

  const message = await messageOf(parsed, "holdings.csv");
  assert.match(message, /holdings\.csv/);
  assert.match(message, /row 6/);
  assert.match(message, /"ISIN" is not a readable ISIN/);
  assert.match(message, /Nothing was imported/);
});

test("a Kite workbook whose Mutual Funds sheet fails is refused by sheet and row", async () => {
  const names = Object.keys(KITE_CONSOLE_SHEETS);
  const sheets = names.map((name) => KITE_CONSOLE_SHEETS[name].map((row) => [...row]));
  const at = names.indexOf("Mutual Funds");
  const header = sheets[at].findIndex((row) => row.includes("Average Price"));
  assert.ok(header >= 0, "the fixture prints the Average Price column");
  sheets[at][header + 1][sheets[at][header].indexOf("Average Price")] = "not-a-number";

  const parsed = parseZerodhaHoldingsSheets(sheets, names, { file: "kite.xlsx" });
  assert.equal(parsed.rows.length, 3, "the Equity sheet still reports its rows");
  assert.equal(parsed.unreadable.length, 1);
  assert.equal(parsed.unreadable[0].sheet, "Mutual Funds");
  assert.equal(parsed.unreadable[0].row, header + 2);

  const message = await messageOf(parsed, "kite.xlsx");
  assert.match(message, /kite\.xlsx/);
  assert.match(message, /"Mutual Funds" sheet/);
  assert.match(message, new RegExp(`row ${header + 2}`));
  assert.match(message, /"Average Price" is not a number \("not-a-number"\)/);
  assert.match(message, /Nothing was imported/);
});

test("a Kite holdings row with a malformed ISIN is refused, not dropped", () => {
  const matrix = [
    ["Symbol", "ISIN", "Quantity Available", "Average Price"],
    ["TESTGOOD", isin(1), 5, 100],
    ["TESTBAD", "INE00000001", 2, 50],
  ];
  const parsed = parseZerodhaHoldings(matrix, { file: "kite.csv", sheet: "Equity" });
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.unreadable.length, 1);
  assert.equal(parsed.unreadable[0].row, 3);
});

test("a holdings file with no rows is an error naming the file", async () => {
  const parsed = parsePortfolioReport(holdingsCsv(), "empty.csv");
  assert.equal(parsed.rows.length, 0);
  assert.deepEqual(parsed.unreadable, []);
  assert.match(parsed.error, /empty\.csv/);
  assert.match(parsed.error, /no holdings were read/);
});

test("the inbox ready gate refuses a partial holdings file", async () => {
  const csv = holdingsCsv(
    `"${isin(1)}","10.00% TEST BOND 31 DEC 2030","23 Oct 2026","2","200000.00"`,
    '"INE00000001","9.50% TEST BOND 31 DEC 2027","1 Jan 2025","1","100000.00"',
  );
  const entry = queuedEntry({ file: { text: async () => csv } });
  const state = { entries: [entry] };
  await runInboxRead(entry, state);

  assert.equal(entry.status, "error", "the file is not ready");
  assert.match(entry.error, /row 6/);
  assert.match(entry.error, /"ISIN" is not a readable ISIN/);
  // The writer only takes ready entries, so the valid row never reaches it.
  assert.equal(state.entries.filter((item) => item.status === "ready").length, 0);
});

test("the inbox ready gate refuses a workbook whose second sheet fails", async () => {
  const names = Object.keys(KITE_CONSOLE_SHEETS);
  const sheets = names.map((name) => KITE_CONSOLE_SHEETS[name].map((row) => [...row]));
  const at = names.indexOf("Mutual Funds");
  const header = sheets[at].findIndex((row) => row.includes("Average Price"));
  sheets[at][header + 1][sheets[at][header].indexOf("Average Price")] = "not-a-number";

  const wb = XLSX.utils.book_new();
  for (const [name, matrix] of names.map((name, i) => [name, sheets[i]])) {
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(matrix), name);
  }
  const bytes = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  const entry = queuedEntry({ name: "kite.xlsx",
    file: { arrayBuffer: async () => bytes } });
  const state = { entries: [entry] };
  await runInboxRead(entry, state);

  assert.equal(entry.status, "error", "the workbook is not ready");
  assert.match(entry.error, /"Mutual Funds" sheet/);
  assert.match(entry.error, new RegExp(`row ${header + 2}`));
  assert.equal(state.entries.filter((item) => item.status === "ready").length, 0);
});
