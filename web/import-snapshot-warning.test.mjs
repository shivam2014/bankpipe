import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { groupBundles, importNoWorkCopy, planImportChains } from "./import-flow.js";

// The card's warning list is composed in index.html. The test reads the page and
// runs its own function, so the sentence under test is the one the card shows.

const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const between = (start, end) => {
  const from = html.indexOf(start);
  const to = html.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `could not read ${start} … ${end}`);
  return html.slice(from, to);
};

function pagePlanner() {
  const source = [
    between("function bpImportBundleLabel", "function bpImportBrokerName"),
    between("function bpImportPlanFiles", "function bpImportBundleEntryIds"),
    between("function bpImportBrokerContribution", "function bpImportCasContribution"),
    between("function bpImportBrokerChain", "function bpImportPlanChanges"),
    between("function bpImportPlanChanges", "function bpImportPlanForBundles"),
    between("function bpImportPlanForBundles", "function bpImportPlans"),
  ].join("\n");
  return new Function("planImportChains", "importNoWorkCopy", "bpImportAccountRow",
    "bpImportInboxState", `${source}
     return { bpImportPlanForBundles };`)(
    planImportChains, importNoWorkCopy, () => null, () => ({ accountRows: [] }));
}

const ACCOUNT = "1200000000000001";
const other = (n) => `INE${String(n).padStart(9, "0")}`;
const snapshotFile = (name, asOf, isins) => ({
  kind: "digifinn-portfolio", name, accountKey: ACCOUNT, accountKind: "bo", asOf,
  rows: isins.map((n) => ({ isin: other(n), label: `TEST BOND ${n} 31 Dec 2030`,
    category: "bond", quantity: 10, costPaise: 100000, purchaseDate: "2026-10-23" })),
  trades: [], firstBuyByIsin: {}, firstBuyBySymbol: {}, termsByIsin: [], termsByLabel: [],
});

const cardWarnings = (files) => {
  const bundle = groupBundles(files)[0];
  const composed = pagePlanner().bpImportPlanForBundles(
    { key: bundle.key, accounts: [] }, [bundle]);
  return composed.warnings.join(" ");
};

test("the card shows the same-date pair's warning and names the skipped file", () => {
  const first = snapshotFile("holdings-report-a.xlsx", "2026-11-05", [1, 2]);
  const second = snapshotFile("holdings-report-b.xlsx", "2026-11-05", [1, 2, 3]);
  const warnings = cardWarnings([second, first]);
  assert.match(warnings, /Both are dated 2026-11-05, so holdings-report-a\.xlsx wins by name\./);
  assert.match(warnings, /The rows of holdings-report-b\.xlsx are not imported\./);
});

test("the card names an unreadable date and the rows it leaves out", () => {
  const valid = snapshotFile("holdings-report-2.xlsx", "2026-11-05", [1, 2, 3]);
  const invalid = snapshotFile("holdings-report.xlsx", "not-a-date", [1, 2]);
  const warnings = cardWarnings([valid, invalid]);
  assert.match(warnings, /holdings-report-2\.xlsx is the newest by date\./);
  assert.match(warnings, /holdings-report\.xlsx has a date that cannot be read\./);
  assert.match(warnings, /The rows of holdings-report\.xlsx are not imported\./);
});

test("the card names an undated file and the rows it leaves out", () => {
  const valid = snapshotFile("holdings-report-2.xlsx", "2026-11-05", [1, 2, 3]);
  const undated = { ...snapshotFile("holdings-report.xlsx", "2026-10-31", [1, 2]), asOf: "" };
  const warnings = cardWarnings([valid, undated]);
  assert.match(warnings, /holdings-report\.xlsx has no date\./);
  assert.match(warnings, /The rows of holdings-report\.xlsx are not imported\./);
});
