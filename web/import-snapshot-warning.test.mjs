import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { groupBundles, importNoWorkCopy, planImportChains } from "./import-flow.js";
import { todayIso } from "./dates.js";

// The card's warning list is composed in index.html. The test reads the page and
// runs its own function, so the sentence under test is the one the card shows.

const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const between = (start, end) => {
  const from = html.indexOf(start);
  const to = html.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `could not read ${start} … ${end}`);
  return html.slice(from, to);
};

function pagePlanner(accountRow = null, withCard = false) {
  const source = [
    between("function bpImportBundleLabel", "function bpImportBrokerName"),
    between("function bpImportPlanFiles", "function bpImportBundleEntryIds"),
    between("function bpImportBrokerContribution", "function bpImportCasContribution"),
    between("function bpImportBrokerChain", "function bpImportPlanChanges"),
    between("function bpImportPlanChanges", "function bpImportPlanForBundles"),
    ...(withCard
      ? [between("function bpImportCardWarnings", "function bpImportPlanHtml")]
      : []),
    between("function bpImportPlanForBundles", "function bpImportPlans"),
  ].join("\n");
  const exposed = withCard
    ? "return { bpImportPlanForBundles, bpImportCardWarnings };"
    : "return { bpImportPlanForBundles };";
  return new Function("planImportChains", "importNoWorkCopy", "bpImportAccountRow",
    "bpImportInboxState", "todayIso", `${source}
     ${exposed}`)(
    planImportChains, importNoWorkCopy,
    (id) => (accountRow && accountRow.account.id === id ? accountRow : null),
    () => ({ accountRows: [] }), todayIso);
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
  assert.match(warnings, /holdings-report-2\.xlsx is the newest dated file that can be imported\./);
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

test("a no-work plan still shows the snapshot warning on the card", () => {
  const first = snapshotFile("holdings-report-a.xlsx", "2026-11-05", [1, 2]);
  const second = snapshotFile("holdings-report-b.xlsx", "2026-11-05", [1, 2, 3]);
  const bundle = groupBundles([second, first])[0];
  bundle.targetId = "acct-1";
  const accountRow = {
    account: { id: "acct-1", label: "Demat · Test", category: "demat",
      subtype: "equity", number: ACCOUNT,
      meta: JSON.stringify({ identity_source: "cas", identity_as_of: "2026-11-05",
        holdings_source: "cas", holdings_as_of: "2026-11-05" }) },
    holdings: [1, 2].map((n) => ({ security_id: other(n), label: `TEST BOND ${n} 31 Dec 2030`,
      category: "bond", quantity: 10, cost_paise: 100000, purchase_date: "2026-10-23",
      as_of: "2026-11-05" })),
  };
  const page = pagePlanner(accountRow, true);
  const composed = page.bpImportPlanForBundles(
    { key: bundle.key, accounts: ["acct-1"] }, [bundle]);
  assert.equal(composed.noWork, true);
  const shown = page.bpImportCardWarnings(composed);
  assert.match(shown.join(" "),
    /Both are dated 2026-11-05, so holdings-report-a\.xlsx wins by name\. The rows of holdings-report-b\.xlsx are not imported\./);
});
