import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseStatement } from "./parse.js";
import { parseHoldingsMatrix } from "./holding-import.js";
import { parseDate, parseDateDetail, todayIso } from "./dates.js";

const here = fileURLToPath(new URL(".", import.meta.url));

// Date defaults are read from the global, so pin one instant in a child
// process whose calendar is the one under test.
function inZone(zone, instant) {
  const script = `
    const FIXED = Date.parse(${JSON.stringify(instant)});
    const RealDate = Date;
    globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [FIXED])); }
      static now() { return FIXED; }
    };
    const { todayIso } = await import(${JSON.stringify(`${here}dates.js`)});
    const { casClosedRow } = await import(${JSON.stringify(`${here}cas-apply.js`)});
    const { parseIciciHoldings } = await import(${JSON.stringify(`${here}icici.js`)});
    const { snapshotAsOf } = await import(${JSON.stringify(`${here}import-flow.js`)});
    const appImportDay = todayIso();
    const holding = { quantity: 0, valuePaise: 0, kind: "bond",
      label: "9% TEST 09 Dec 2026", maturity: "2026-12-09" };
    const icici = parseIciciHoldings([
      ["Stock Name", "Stock", "ISIN", "Allocated Quantity", "Blocked for Trade",
        "Block For Margin", "Current Market Price", "% Change", "Market Value",
        "Mandate Quantity"],
      ["TEST EQUITY", "TEST", "INE000001010", 3, 0, 0, 101.25, 1.25, 303.75, 0],
    ], { file: "holdings.csv" });
    process.stdout.write(JSON.stringify({
      importDay: appImportDay,
      closed: casClosedRow(holding, appImportDay),
      iciciAsOf: icici.asOf,
      iciciState: snapshotAsOf(icici.asOf, { today: appImportDay }).state,
    }));
  `;
  return JSON.parse(execFileSync(process.execPath,
    ["--input-type=module", "-e", script],
    { cwd: here, env: { ...process.env, TZ: zone } }).toString());
}

test("a transaction and a purchase year read in the past, a maturity stays ahead", () => {
  const bank = parseStatement([
    ["Date", "Description", "Debit", "Credit", "Balance"],
    ["01/01/75", "TEST ROW", "", "", ""],
  ]);
  const holdings = parseHoldingsMatrix([
    ["ISIN", "Security", "Quantity", "Buy Value", "Current Value", "Purchase Date"],
    ["INE000000001", "TEST BOND", "1", "100", "100", "01/01/75"],
  ]);
  assert.equal(bank.rows[0].date, "1975-01-01");
  assert.equal(holdings.rows[0].purchase_date, "1975-01-01");
  assert.equal(parseDate("01/01/55"), "2055-01-01");
});

test("bank transactions in 50-79 read in the past century", () => {
  const bank = parseStatement([
    ["Date", "Description", "Debit", "Credit", "Balance"],
    ["01/01/55", "TEST ROW", "", "", ""],
  ]);
  assert.equal(bank.rows[0].date, "1955-01-01");
});

test("the neutral pivot reads a two-digit year in 2000-2079", () => {
  assert.equal(parseDate("01/01/00"), "2000-01-01");
  assert.equal(parseDate("01/01/55"), "2055-01-01");
  assert.equal(parseDate("01/01/79"), "2079-01-01");
  assert.equal(parseDate("01/01/80"), "1980-01-01");
  assert.equal(parseDate("01/01/99"), "1999-01-01");
});

test("the table schema keeps its day-first, ambiguity-flagged rule", () => {
  assert.deepEqual(parseDateDetail("05/06/2026"),
    { iso: "2026-06-05", ambiguous: true, order: "day-first" });
  assert.deepEqual(parseDateDetail("31/12/2026"),
    { iso: "2026-12-31", ambiguous: false, order: "day-first" });
});

test("the app import day at 05:00 in India is today, not the UTC day", () => {
  // 05:00 IST on 10 Dec is still 9 Dec in UTC. The bond matured on 9 Dec,
  // so the CAS gate must keep it as history, and an ICICI file downloaded
  // today must not be called future-dated.
  assert.deepEqual(inZone("Asia/Kolkata", "2026-12-09T23:30:00Z"), {
    importDay: "2026-12-10",
    closed: false,
    iciciAsOf: "2026-12-10",
    iciciState: "dated",
  });
});

test("a device abroad keeps its own calendar day", () => {
  // The same instant is 18:00 on 9 Dec in Los Angeles. The person's calendar
  // says the 9th, so the app does too.
  assert.deepEqual(inZone("America/Los_Angeles", "2026-12-10T02:00:00Z"), {
    importDay: "2026-12-09",
    closed: true,
    iciciAsOf: "2026-12-09",
    iciciState: "dated",
  });
});

test("a parse late at night keeps the day the clock shows", () => {
  const late = new Date(2026, 11, 10, 23, 30, 0);
  assert.equal(todayIso(late), "2026-12-10");
});

test("backup export names read the local day", () => {
  const backup = readFileSync(join(here, "backup.html"), "utf8");
  assert.match(backup, /import \{[^}]*todayIso[^}]*\} from "\.\/dates\.js"/);
  assert.match(backup, /bankpipe-\$\{todayIso\(\)\}\.csv/);
  assert.match(backup, /bankpipe-\$\{todayIso\(\)\}\.json/);
  assert.doesNotMatch(backup, /toISOString\(\)\.slice/);
});

test("date slicing lives only in the date module", () => {
  // payout-file.js is outside this change's walls; every other module and the
  // page itself read a day through dates.js.
  const allowed = new Set(["dates.js", "payout-file.js"]);
  const files = readdirSync(here)
    .filter((name) => (name.endsWith(".js") || name === "server.mjs") && !allowed.has(name));
  const offenders = files
    .filter((name) => /\.slice\(\s*0,\s*10\s*\)|toISOString\(\)\.slice/
      .test(readFileSync(join(here, name), "utf8")));
  const html = readFileSync(join(here, "index.html"), "utf8");
  const backup = readFileSync(join(here, "backup.html"), "utf8");
  assert.match(html, /import \{[^}]*todayIso[^}]*\} from "\.\/dates\.js"/);
  assert.doesNotMatch(html, /\.slice\(\s*0,\s*10\s*\)|toISOString\(\)\.slice/);
  assert.doesNotMatch(backup, /\.slice\(\s*0,\s*10\s*\)|toISOString\(\)\.slice/);
  assert.deepEqual(offenders, [], "date slicing outside dates.js");
});
