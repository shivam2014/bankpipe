import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { detectImportFile, snapshotAsOf, compareAsOf, parseTradebook,
  parseTradebookMatrix, groupBundles, groupResolvedPlans, accountMatches, planMerge,
  accountFieldState, normalizeAccount, mergeRowsFromPlan, mergeHoldingsFile, planStateAfter,
  planImportChains, movementGate, statementAccounts, movementAccountGap,
  importWarningDigest, dedupeImportFiles, duplicateFileLabel, brokerDematAccounts,
  importNoWorkCopy, nextAccountMeta, importAccountSummary, planNetChange,
  matchPayoutAccount } from "./import-flow.js";
import { casReplacePlan } from "./cas-apply.js";
import { casRoute } from "./cas.js";
import { parseZerodhaHoldings } from "./zerodha.js";
import { rowsFromCsv, parseStatement } from "./parse.js";
import { parsePortfolioReport, parseTransactionReport } from "./digifinn-reports.js";
import { matchLine, createProposal, importFateLines,
  settledAccountEvidence } from "./import-queue.js";

// Synthetic identifiers only. The real files are never committed.
const isin = (n) => `INE${String(n).padStart(9, "0")}`;
const other = (n) => `INE${String(n).padStart(9, "0")}`;
const meta = (value) => JSON.stringify(value);

const holding = (over = {}) => ({
  security_id: isin(1), label: "9.00% TEST BOND 31 Dec 2026", category: "bond",
  quantity: 10, cost_paise: null, value_paise: 100000, purchase_date: "",
  as_of: "2026-09-30", value_source: "CAS", source: "report", ...over,
});

const incoming = (over = {}) => ({
  kind: "broker", label: "Motilal Oswal holdings report", asOf: "2026-11-12",
  identity: { kind: "ucid", value: "9990001" }, categories: ["bond"],
  rows: [{ isin: isin(1), label: "9.00% TEST BOND 31 Dec 2026", category: "bond",
    quantity: 10, valuePaise: null, costPaise: 200000, purchaseDate: "2024-06-06" }],
  ...over,
});

// --- detection --------------------------------------------------------------

const CAS_TEXT = "National Securities Depository Limited Consolidated Account Statement for the month of October 2026. Statement for the period from 01-Oct-2026 to 31-Oct-2026. Your Demat Account ICICI BANK LIMITED DP ID:IN300000 Client ID:12344321";
const MOTILAL_TEXT = "Motilal Oswal Financial Services Limited Portfolio Holding Summary Since Inception to 12 Nov 2026 CLIENT UCID : 9990001 BONDS ISIN Instrument Qty Investment Amount";
const DIGIFINN_PORTFOLIO = "DIGIFINN - HOLDINGS REPORT\nDemat Account No.,1200000012345678\nAs Of,26 Oct 2026\nISIN,Bond Name,Purchase date,Qty,Investment Value (₹)\nINE000000011,9.25% TESTF 07 OCT 2029,23-Oct-2026,10,10000";
const DIGIFINN_INVESTMENT = "Investment Report\nBond Name,Issuer,Coupon,Maturity Date,Purchase Date,Yield,Invested Amount\n9.25% TESTF,TEST POWER,9.25%,10/7/29,10/23/26,10.5,10000";
const DIGIFINN_PAYOUTS = "Date,Issuer,ISIN,Amount,Frequency,Units\n2026-10-18,10.00% TESTA,INE000000012,2465.75,Monthly Payout,30";
const DIGIFINN_CASHFLOW = "Note: Cash flows are indicative estimates\nTotal FutureExpected Interest,Total Expected Principal,Total Cashflow\nISIN,Bond Name,Next Payout Date\nINE000000012,TESTA,2026-10-18";
const TRADEBOOK = "symbol,isin,trade_date,exchange,trade_type,quantity,price\nTESTSTOCKIND,INE000000010,2025-11-13,NSE,buy,5,3811.50\nTESTSTOCKIND,INE000000010,2025-11-14,NSE,buy,4,3900\nTESTSTOCKIND,INE000000010,2025-11-15,NSE,sell,2,4000";

test("detects each supported depository and broker file from its contents", () => {
  assert.equal(detectImportFile({ name: "anything.pdf", text: CAS_TEXT }).kind, "cas");
  assert.equal(detectImportFile({ name: "statement.pdf", text: MOTILAL_TEXT }).kind, "motilal");
  assert.equal(detectImportFile({ name: "holdings-report.csv", text: DIGIFINN_PORTFOLIO }).kind,
    "digifinn-portfolio");
  assert.equal(detectImportFile({ name: "investment.csv", text: DIGIFINN_INVESTMENT }).kind,
    "digifinn-investment");
  assert.equal(detectImportFile({ name: "payouts.csv", text: DIGIFINN_PAYOUTS }).kind,
    "digifinn-payouts");
  assert.equal(detectImportFile({ name: "cashflow.csv", text: DIGIFINN_CASHFLOW }).kind,
    "digifinn-cashflow");
  assert.equal(detectImportFile({ name: "tradebook.csv", text: TRADEBOOK }).kind,
    "zerodha-tradebook");
  const holdings = [[], ["Symbol", "ISIN", "Sector", "Quantity Available", "Average Price"],
    ["TESTSTOCKIND", "INE000000010", "Industrials", 5, 3811.5]];
  assert.equal(detectImportFile({ name: "holdings.xlsx", matrix: holdings }).kind,
    "zerodha-holdings");
  const longPreamble = Array.from({ length: 20 }, (_, i) => [`Summary line ${i}`]);
  longPreamble.push(["Symbol", "ISIN", "Quantity Available", "Average Price"]);
  longPreamble.push(["TESTLATE", "INE000000099", 3, 10]);
  assert.equal(detectImportFile({ name: "holdings.xlsx", matrix: longPreamble }).kind,
    "zerodha-holdings");
});

const ZERODHA_HOLDINGS_ROWS = [
  ["Client ID", "TEST500"],
  ["Equity Holdings Statement as on 12 Nov 2026"],
  ["Symbol", "ISIN", "Sector", "Quantity Available", "Average Price",
    "Previous Closing Price", "Unrealized P&L"],
  ...Array.from({ length: 28 }, (_, at) => [
    `TEST EQUITY ${at + 1}`, isin(600 + at), "ENERGY", 10 + at, 100 + at,
    101 + at, (at + 1) * 10,
  ]),
];
const ZERODHA_HOLDINGS_CSV = ZERODHA_HOLDINGS_ROWS.map((row) => row.join(",")).join("\n");

test("a Zerodha holdings CSV is detected by its header, not its file name", () => {
  const detected = detectImportFile({ name: "holdings-AB1234567.csv",
    text: ZERODHA_HOLDINGS_CSV });
  assert.equal(detected.kind, "zerodha-holdings");
  assert.equal(detected.confidence, "content");
  assert.equal(detected.asOf, "2026-11-12");
  const fromCsv = parseZerodhaHoldings(rowsFromCsv(ZERODHA_HOLDINGS_CSV));
  const fromSheet = parseZerodhaHoldings(ZERODHA_HOLDINGS_ROWS);
  assert.equal(fromCsv.error, null);
  assert.equal(fromCsv.rows.length, 28);
  assert.deepEqual(fromCsv.rows, fromSheet.rows,
    "the CSV and the workbook read the same holdings");
});

test("a Motilal PDF in the CAS input is recognised as Motilal, not CAS", () => {
  const detected = detectImportFile({ name: "CAS.pdf", text: MOTILAL_TEXT });
  assert.equal(detected.kind, "motilal");
  assert.equal(detected.family, "motilal");
  assert.notEqual(detected.kind, "cas");
});

test("a cashflow export that also contains a holdings table is still cashflow", () => {
  const text = `Note: Cash flows are indicative estimates
ISIN,Bond Name,Qty,Investment Value
INE000000012,TESTA,30,10000
Total FutureExpected Interest,Total Expected Principal`;
  assert.equal(detectImportFile({ name: "portfolio-cashflow-future.csv", text }).kind,
    "digifinn-cashflow");
});

test("detects a bank statement and reports an unknown file honestly", () => {
  const bank = "Date,Narration,Withdrawal,Deposit,Balance\n01-11-2026,Salary,0,1000,5000";
  assert.equal(detectImportFile({ name: "statement.csv", text: bank }).kind, "bank");
  assert.equal(detectImportFile({ name: "notes.txt", text: "hello" }).confidence, "none");
});

test("a Standard Chartered deposit/withdrawal export is a bank statement from its header", () => {
  const text = readFileSync(new URL("./fixtures/banks/scb-savings-2026-10.csv",
    import.meta.url), "utf8");
  const detected = detectImportFile({ name: "scb-account-transactions.csv", text });
  assert.equal(detected.kind, "bank");
  assert.equal(detected.confidence, "content");
  assert.equal(detected.label, "Bank statement");
  const parsed = parseStatement(rowsFromCsv(text));
  assert.ok(!parsed.error, parsed.error);
  assert.equal(parsed.mapping.includes("description"), true);
});

test("every description and money spelling in the bank table identifies the file", () => {
  const row = "\n01/10/2026,TEST PAYMENT,INR,100,,100";
  for (const description of ["Description", "Narration", "Particulars", "Details",
    "Remarks", "Transaction"]) {
    const text = `Date,${description},Deposit,Withdrawal,Running Balance${row}`;
    const detected = detectImportFile({ name: "download.csv", text });
    assert.equal(detected.kind, "bank", description);
    assert.equal(detected.confidence, "content", description);
  }
  for (const [moneyIn, moneyOut] of [["Deposit", "Withdrawal"], ["Credit", "Debit"],
    ["Paid In", "Paid Out"]]) {
    const text = `Date,Transaction,${moneyIn},${moneyOut},Running Balance${row}`;
    assert.equal(detectImportFile({ name: "download.csv", text }).kind, "bank", moneyIn);
  }
  for (const balance of ["Balance", "Running Balance", "Closing Balance"]) {
    const text = `Date,Transaction,Deposit,Withdrawal,${balance}${row}`;
    assert.equal(detectImportFile({ name: "download.csv", text }).kind, "bank", balance);
  }
});

test("a table that only looks financial is still refused as unknown", () => {
  const roster = "Name,Office,Salary\nAsha,Delhi,1200000";
  assert.deepEqual(detectImportFile({ name: "roster.csv", text: roster }), {
    kind: "unknown", family: "", broker: "", label: "Unrecognised file",
    confidence: "none", asOf: "",
  });
  // Balance without any money-in or money-out column is a ledger, not a statement.
  const ledger = "Date,Description,Balance\n2026-10-01,Opening,1000";
  assert.equal(detectImportFile({ name: "ledger.csv", text: ledger }).kind, "unknown");
  // Money columns without a running balance cannot be audited, so not banked.
  const trades = "Date,Description,Debit,Credit\n2026-10-01,TEST,100,";
  assert.equal(detectImportFile({ name: "trades.csv", text: trades }).kind, "unknown");
});

test("the as-of date is read from the wording each report uses", () => {
  assert.equal(detectImportFile({ text: CAS_TEXT }).asOf, "2026-10-31");
  assert.equal(detectImportFile({ text: MOTILAL_TEXT }).asOf, "2026-11-12");
  assert.equal(detectImportFile({ text: DIGIFINN_PORTFOLIO }).asOf, "2026-10-26");
});

// --- dates ------------------------------------------------------------------

test("a missing date is undated, an unreadable one invalid, a future one flagged", () => {
  assert.deepEqual(snapshotAsOf("", { today: "2026-11-14" }),
    { raw: "", date: "", state: "undated", dated: false });
  assert.equal(snapshotAsOf("not a date", { today: "2026-11-14" }).state, "invalid");
  assert.equal(snapshotAsOf("2027-01-01", { today: "2026-11-14" }).state, "future");
  assert.equal(snapshotAsOf("2026-11-12", { today: "2026-11-14" }).state, "dated");
});

test("comparison says newer, older, same, and never lets undated beat dated", () => {
  assert.equal(compareAsOf("2026-11-12", "2026-09-30").relation, "newer");
  assert.equal(compareAsOf("2026-09-30", "2026-11-12").relation, "older");
  assert.equal(compareAsOf("2026-11-12", "2026-11-12").relation, "same");
  assert.equal(compareAsOf("", "2026-11-12").relation, "older");
  assert.equal(compareAsOf("2026-11-12", "").relation, "newer");
  assert.equal(compareAsOf("", "").relation, "undated");
  assert.equal(compareAsOf("bad", "2026-11-12").relation, "invalid");
});

// --- tradebook --------------------------------------------------------------

test("the tradebook supplies first buy dates and never a holding quantity", () => {
  const parsed = parseTradebook(TRADEBOOK);
  assert.equal(parsed.error, null);
  assert.equal(parsed.rows.length, 3);
  assert.equal(parsed.firstBuyByIsin.INE000000010, "2025-11-13");
  assert.equal(parsed.rows[2].type, "sell");
  assert.equal(parsed.rows[0].quantity, 5);
});

test("a tradebook without its header fails closed", () => {
  const parsed = parseTradebook("symbol,isin,qty\nTESTSTOCKIND,INE000000010,5");
  assert.match(parsed.error, /No tradebook header/);
  assert.equal(parsed.rows.length, 0);
});

test("a tradebook spreadsheet is detected from its matrix, not rejected as a holdings export", () => {
  const matrix = [
    ["Client ID", "TEST500"],
    ["Tradebook for Equity from 2025-11-13 to 2026-11-12"],
    ["Symbol", "ISIN", "Trade Date", "Exchange", "Segment", "Series",
      "Trade Type", "Auction", "Quantity", "Price", "Trade ID", "Order ID",
      "Order Execution Time"],
    ["TESTSTOCK", "INE000000001", "2025-11-13", "NSE", "EQ", "EQ",
      "buy", false, 5, 100.5, "T1", "O1", "2025-11-13T09:51:25"],
    ["TESTSTOCK", "INE000000001", "2025-11-14", "NSE", "EQ", "EQ",
      "sell", false, 2, 110, "T2", "O2", "2025-11-14T09:51:25"],
  ];
  const detected = detectImportFile({ matrix });
  assert.equal(detected.kind, "zerodha-tradebook");
  assert.equal(detected.confidence, "content");
  const parsed = parseTradebookMatrix(matrix);
  assert.equal(parsed.error, null);
  assert.equal(parsed.rows.length, 2);
  assert.equal(parsed.firstBuyByIsin.INE000000001, "2025-11-13");
  assert.equal(parsed.firstBuyBySymbol.TESTSTOCK, "2025-11-13");
  assert.equal(parsed.rows[1].type, "sell");
});

// --- one tradebook in two formats ------------------------------------------

const SAME_TRADEBOOK_MATRIX = [
  ["Symbol", "ISIN", "Trade Date", "Exchange", "Trade Type", "Quantity", "Price"],
  ["TESTSTOCKIND", "INE000000010", "2025-11-13", "NSE", "buy", 5, 3811.5],
  ["TESTSTOCKIND", "INE000000010", "2025-11-14", "NSE", "buy", 4, 3900],
  ["TESTSTOCKIND", "INE000000010", "2025-11-15", "NSE", "sell", 2, 4000],
];

const tradebookFile = (over = {}) => {
  const parsed = parseTradebook(TRADEBOOK);
  return bundleFile("zerodha-tradebook", {
    name: "tradebook-EQ.csv", asOf: "", trades: parsed.rows,
    firstBuyByIsin: parsed.firstBuyByIsin, firstBuyBySymbol: parsed.firstBuyBySymbol, ...over,
  });
};

test("the same tradebook as CSV and XLSX is one file, decided by its rows", () => {
  const xlsx = tradebookFile({ name: "tradebook-EQ.xlsx",
    trades: parseTradebookMatrix(SAME_TRADEBOOK_MATRIX).rows });
  const csv = tradebookFile();
  const base = bundleFile("zerodha-holdings", { name: "holdings.xlsx", base: true,
    rows: [{ isin: isin(10), label: "TESTSTOCKIND", category: "equity", quantity: 5 }] });
  const bundle = groupBundles([base, csv, xlsx])[0];
  const tradebooks = bundle.files.filter((file) => file.kind === "zerodha-tradebook");
  assert.equal(tradebooks.length, 1);
  assert.equal(tradebooks[0].duplicates.length, 1);
  assert.equal(duplicateFileLabel(tradebooks[0]), "CSV and XLSX of the same tradebook");
  assert.equal(bundle.rows[0].purchaseDate, "2025-11-13");
});

test("two tradebooks whose rows differ both stay, with a warning", () => {
  const changed = parseTradebook(TRADEBOOK.replace("3811.50", "3812.50"));
  const base = bundleFile("zerodha-holdings", { name: "holdings.xlsx", base: true,
    rows: [{ isin: other(3), label: "TESTSTOCKIND", category: "equity", quantity: 5 }] });
  const bundle = groupBundles([base, tradebookFile(),
    tradebookFile({ name: "tradebook-EQ.xlsx", trades: changed.rows })])[0];
  assert.equal(bundle.files.filter((file) => file.kind === "zerodha-tradebook").length, 2);
  assert.match(bundle.warnings.join(" "), /tradebooks are in this set and their rows differ/);
});

test("a renamed copy is one file, but a different account or a different snapshot is not", () => {
  const csv = tradebookFile({ name: "first.csv" });
  const renamed = tradebookFile({ name: "second.csv" });
  assert.equal(dedupeImportFiles([csv, renamed]).length, 1);
  const separateAccount = tradebookFile({ name: "first.csv", accountKey: "AB1234567" });
  assert.equal(dedupeImportFiles([csv, separateAccount]).length, 2);
  const holdings = bundleFile("zerodha-holdings", { name: "holdings.csv", base: true,
    rows: [{ isin: other(3), quantity: 5 }] });
  const sameHoldings = bundleFile("zerodha-holdings", { name: "holdings-copy.csv", base: true,
    rows: [{ isin: other(3), quantity: 5 }] });
  assert.equal(dedupeImportFiles([holdings, sameHoldings]).length, 2);
});

test("a tradebook with no holdings report says what to import next", () => {
  const copy = importNoWorkCopy({ hasBase: false, tradebook: true });
  assert.equal(copy.reason,
    "Nothing to import yet — this tradebook only fills dates on holdings that are not on file.");
  assert.equal(copy.next, "Import the holdings report first.");
  assert.match(importNoWorkCopy({ hasBase: true }).reason, /already on file/);
});

test("a four-file drop gives every file its own visible fate", () => {
  const entries = [
    { id: "e1", name: "holdings-report.xlsx", status: "ready" },
    { id: "e2", name: "holdings-report-2.xlsx", status: "ready" },
    { id: "e3", name: "upcoming-cashflows.xlsx", status: "ready" },
    { id: "e4", name: "upcoming-cashflows-2.xlsx", status: "ready" },
  ];
  const plans = [
    { key: "p1", ready: true, target: "Demat · DigiFinn · …3122",
      files: [{ entryId: "e1", name: "holdings-report.xlsx" },
        { entryId: "e3", name: "upcoming-cashflows.xlsx" }] },
    { key: "p2", ready: false, waiting: true,
      files: [{ entryId: "e2", name: "holdings-report-2.xlsx" },
        { entryId: "e4", name: "upcoming-cashflows-2.xlsx" }] },
  ];
  const lines = importFateLines({ entries, plans });
  assert.deepEqual(lines.map((line) => line.name), entries.map((entry) => entry.name),
    "no file is dropped from the fate line");
  assert.equal(lines[0].text, "Ready · Demat · DigiFinn · …3122");
  assert.equal(lines[1].text, "Waiting for an account");
  assert.equal(lines[2].text, "Bundled into holdings-report.xlsx");
  assert.equal(lines[3].text, "Bundled into holdings-report-2.xlsx");
});

test("a file folded into another format still gets its own fate", () => {
  const entries = [
    { id: "e1", name: "tradebook.csv", status: "ready" },
    { id: "e2", name: "tradebook.xlsx", status: "ready" },
  ];
  const lines = importFateLines({ entries, plans: [{
    key: "p1", ready: true, target: "Demat · Zerodha · …8054",
    files: [{ entryId: "e1", name: "tradebook.csv",
      duplicates: [{ entryId: "e2", name: "tradebook.xlsx" }] }],
  }] });
  assert.deepEqual(lines.map((line) => line.text), [
    "Ready · Demat · Zerodha · …8054",
    "Bundled into tradebook.csv",
  ]);
});

test("a file with no plan still gets a fate instead of disappearing", () => {
  const entries = [
    { id: "e1", name: "holdings-report.xlsx", status: "ready" },
    { id: "e2", name: "holdings-report-2.xlsx", status: "ready" },
    { id: "e3", name: "upcoming-cashflows.xlsx", status: "ready" },
    { id: "e4", name: "upcoming-cashflows-2.xlsx", status: "ready" },
  ];
  const lines = importFateLines({ entries, plans: [] });
  assert.equal(lines.length, 4);
  assert.deepEqual(lines.map((line) => line.text), ["Ready", "Ready", "Ready", "Ready"]);
});

test("a refused file and a bank hand-off each name what happened", () => {
  const lines = importFateLines({
    entries: [
      { id: "e1", name: "unknown.xlsx", status: "error", error: "No holdings could be read." },
      { id: "e2", name: "statement.pdf", status: "bank" },
    ],
  });
  assert.equal(lines[0].text, "Refused: No holdings could be read.");
  assert.equal(lines[1].text, "Sent to the bank queue");
});


test("a settled match drops the overlap count but keeps its reason", () => {
  assert.equal(settledAccountEvidence("No demat printed; 16 of 16 ISINs match"),
    "No demat printed");
  assert.equal(settledAccountEvidence("16 of 16 ISINs match"), "");
  assert.equal(settledAccountEvidence(
    "This file names demat …3122, which is this account"),
  "This file names demat …3122, which is this account");
  assert.equal(settledAccountEvidence(
    "No demat printed; 16 of 16 ISINs match · Uploaded today"),
  "No demat printed · Uploaded today");
});

test("a broker file with no match finds the demat already filed under that broker", () => {
  const zerodha = { id: "z", label: "Demat · Zerodha · …8054", category: "demat",
    subtype: "equity", number: "1200000012348054",
    meta: meta({ dp: "Zerodha Broking Ltd", holdings_source: "cas" }), holdings: [] };
  const motilal = { id: "m", label: "Demat · Motilal Oswal · …5678", category: "demat",
    subtype: "equity", number: "1200000012345678",
    meta: meta({ dp: "Motilal Oswal" }), holdings: [] };
  const folio = { id: "f", label: "Test Fund folio", category: "mf", subtype: "mutual fund",
    number: "90000001234", meta: meta({ dp: "Zerodha", folios: ["90000001234"] }),
    holdings: [] };
  assert.deepEqual(brokerDematAccounts("zerodha", [zerodha, motilal, folio]).map((a) => a.id),
    ["z"]);
  assert.deepEqual(brokerDematAccounts("motilal", [zerodha, motilal]).map((a) => a.id), ["m"]);
});

// --- account matching -------------------------------------------------------

const accountsForMatch = [
  { id: "nsdl", label: "Demat · ICICI · …4321", category: "demat",
    number: "IN99990001344321", meta: JSON.stringify({ holdings_source: "cas" }),
    holdings: [1, 2, 3, 4].map((n) => ({ security_id: isin(n) })) },
  { id: "cdsl", label: "Demat · Motilal Oswal · …5678", category: "demat",
    number: "1200000012345678", meta: JSON.stringify({ holdings_source: "cas" }),
    holdings: Array.from({ length: 16 }, (_, i) => ({ security_id: other(i + 1) })) },
  { id: "broker", label: "Demat · Motilal Oswal · 9990001", category: "demat",
    number: "", meta: JSON.stringify({ broker_only: "1", ucid: "9990001" }),
    holdings: [] },
];

test("matches by UCID, BO ID and ISIN overlap, best first", () => {
  const file = { accountKey: "9990001", accountKind: "ucid",
    rows: Array.from({ length: 17 }, (_, i) => ({ isin: other(i + 1) })) };
  const result = accountMatches(file, accountsForMatch);
  assert.equal(result.matches[0].id, "broker");
  assert.equal(result.matches[0].identityKind, "UCID");
  assert.equal(result.bestId, "broker");
  const cdsl = result.matches.find((match) => match.id === "cdsl");
  assert.equal(cdsl.hits, 16);
  assert.equal(cdsl.of, 17);
});

test("a printed UCID finds a key left in the demat field", () => {
  const account = { id: "legacy-motilal", label: "Demat · Motilal Oswal",
    category: "demat", subtype: "equity", number: "",
    meta: meta({ broker_only: "1", identity_source: "motilal", demat: "9990001" }),
    holdings: [] };
  const result = accountMatches({ accountKey: "9990001", accountKind: "ucid",
    family: "motilal", rows: [] }, [account]);
  assert.equal(result.attachId, "legacy-motilal",
    "the account is found before the on-open repair moves the key");
  assert.equal(result.matches[0].identityKind, "UCID");
});

test("two accounts matching one printed key are a tie, not a silent pick", () => {
  const accounts = [
    { id: "called", label: "Demat · Called", category: "demat", subtype: "equity",
      number: "", meta: meta({ ucid: "TEST500" }), holdings: [] },
    { id: "client", label: "Demat · Client", category: "demat", subtype: "equity",
      number: "", meta: meta({ clientKey: "TEST500" }), holdings: [] },
  ];
  const result = accountMatches({ accountKey: "TEST500", accountKind: "ucid",
    family: "motilal", rows: [] }, accounts);
  assert.equal(result.matches.length, 2);
  assert.equal(result.tie, true);
  assert.equal(result.attachId, "", "neither account is the automatic target");
  assert.equal(result.bestId, "", "neither account is the recommendation");
  assert.equal(result.identityId, "", "neither account is the identity answer");
});

test("an account with no overlapping ISIN still appears when the file names it", () => {
  const file = { accountKey: "1200000012345678", accountKind: "bo", rows: [] };
  const result = accountMatches(file, accountsForMatch);
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0].id, "cdsl");
  assert.equal(result.matches[0].identityKind, "BO ID");
});

test("equal overlap without an identity match is a tie, not a silent pick", () => {
  const accounts = [
    { id: "a", label: "A", category: "demat", number: "IN99990001344321",
      holdings: [{ security_id: isin(1) }] },
    { id: "b", label: "B", category: "demat", number: "1200000012345678",
      holdings: [{ security_id: isin(1) }] },
  ];
  const result = accountMatches({ rows: [{ isin: isin(1) }] }, accounts);
  assert.equal(result.tie, true);
  assert.equal(result.bestId, "");
  assert.equal(result.matches.length, 2);
});

test("a single overlapping ISIN does not name an account to auto-attach", () => {
  const accounts = [{ id: "demat-1", label: "Demat", category: "demat",
    subtype: "equity", number: "IN99990006111111", meta: "",
    holdings: [{ security_id: isin(1), quantity: 1 }] }];
  const file = { rows: Array.from({ length: 20 }, (_, i) => ({ isin: isin(i + 1) })) };
  for (const options of [{}, { forCas: true }]) {
    const result = accountMatches(file, accounts, options);
    assert.equal(result.matches.length, 1);
    // The candidate is still listed so a person can choose it. It is not
    // evidence enough to move 500 rows into that account unasked.
    assert.equal(result.bestId, "demat-1");
    assert.equal(result.attachId, "");
  }
});

test("an 80 percent overlap names the account for both report families", () => {
  const accounts = [{ id: "demat-1", label: "Demat", category: "demat",
    subtype: "equity", number: "IN99990006111111", meta: "",
    holdings: Array.from({ length: 4 }, (_, i) => ({ security_id: isin(i + 1) })) }];
  const file = { rows: Array.from({ length: 5 }, (_, i) => ({ isin: isin(i + 1) })) };
  for (const options of [{}, { forCas: true }]) {
    assert.equal(accountMatches(file, accounts, options).attachId, "demat-1");
  }
});

test("an identity match names the account even with no overlapping ISIN", () => {
  const accounts = [{ id: "demat-1", label: "Demat", category: "demat",
    subtype: "equity", number: "IN99990006111111", meta: "",
    holdings: [] }];
  const file = { accountKey: "IN99990006111111", accountKind: "bo",
    rows: Array.from({ length: 20 }, (_, i) => ({ isin: isin(i + 1) })) };
  assert.equal(accountMatches(file, accounts).attachId, "demat-1");
});

test("a printed demat leaves an overlapping account as a candidate, not a answer", () => {
  // A holdings file prints demat …0907, and every one of its 16 ISINs sits on a
  // Motilal account whose only key is UCID 9990001. The UCID names the client,
  // not this demat, so the overlap is not an identity. The demat is evidence on
  // the option: it blocks the silent target, and the file names an account that
  // is not on file instead of recommending the closest one.
  const demat = "9999000000000907";
  const rows = Array.from({ length: 16 }, (_, i) => ({ isin: other(i + 1) }));
  const motilal = { id: "motilal-1", label: "Demat · Motilal Oswal · UCID 9990001",
    category: "demat", subtype: "equity", number: "9990001",
    meta: meta({ broker_only: "1", ucid: "9990001", identity_source: "motilal",
      dp: "Motilal Oswal" }),
    holdings: rows.map((row) => ({ security_id: row.isin })) };
  const file = { accountKey: demat, accountKind: "bo", family: "digifinn", rows };
  const result = accountMatches(file, [motilal]);
  assert.equal(result.matches.length, 1, "the overlap stays a candidate");
  assert.equal(result.matches[0].id, "motilal-1");
  assert.equal(result.matches[0].hits, 16);
  assert.equal(result.matches[0].identity, false);
  assert.equal(result.bestId, "", "the best overlap is not the account the file names");
  assert.equal(result.createDemat, demat, "Create is offered with the printed demat");
  assert.equal(result.attachId, "", "a different demat never becomes the automatic target");
  assert.equal(result.identityId, "");
});

test("a matching demat is recommended over a larger overlap", () => {
  const demat = "9999000000000907";
  const rows = Array.from({ length: 16 }, (_, i) => ({ isin: other(i + 1) }));
  const matched = { id: "demat-0907", label: "Demat · DigiFinn · …0907",
    category: "demat", subtype: "equity", number: demat,
    meta: meta({ broker_source: "digifinn", dp: "DigiFinn" }),
    holdings: rows.slice(0, 4).map((row) => ({ security_id: row.isin })) };
  const overlap = { id: "demat-other", label: "Demat · Other · …1111",
    category: "demat", subtype: "equity", number: "9999000000001111",
    holdings: rows.map((row) => ({ security_id: row.isin })) };
  const result = accountMatches({ accountKey: demat, accountKind: "bo",
    family: "digifinn", rows }, [overlap, matched]);
  assert.equal(result.matches[0].id, "demat-0907");
  assert.equal(result.matches[0].identityKind, "BO ID");
  assert.equal(result.attachId, "demat-0907");
  assert.equal(result.bestId, "demat-0907");
  assert.ok(result.matches.some((match) => match.id === "demat-other"
    && match.hits === 16), "the larger overlap stays visible beside the identity");
});

// The two demats hold the same five bonds. The file names the first, which has
// only three of them. The second holds all five and must not win.
const SAME_FIVE = () => Array.from({ length: 5 }, (_, i) => ({ isin: other(i + 1) }));
const bondDemat = (id, number, rows) => ({ id, label: `Demat · ${id} · …${number.slice(-4)}`,
  category: "demat", subtype: "equity", number,
  holdings: rows.map((row) => ({ security_id: row.isin })) });

test("a printed demat wins over the same bonds on another demat", () => {
  const rows = SAME_FIVE();
  const printed = "1200000000000001";
  const named = bondDemat("demat-a", printed, rows.slice(0, 3));
  const larger = bondDemat("demat-b", "1200000000000002", rows);
  const result = accountMatches({ accountKey: printed, accountKind: "bo",
    family: "digifinn", rows }, [larger, named]);
  assert.equal(result.attachId, "demat-a");
  assert.equal(result.bestId, "demat-a");
  assert.equal(result.matches[0].identityKind, "BO ID");
  assert.equal(result.matches[0].printedDemat, printed);
  assert.equal(matchLine(result.matches[0]),
    "This file names demat …0001, which is this account");
  assert.ok(result.matches.some((match) => match.id === "demat-b"
    && match.hits === 5), "the larger overlap stays a candidate");
});

test("a file with no demat ranks by overlap and says so", () => {
  const rows = SAME_FIVE();
  const all = bondDemat("demat-all", "1200000000000002", rows);
  const partial = bondDemat("demat-partial", "1200000000000001", rows.slice(0, 1));
  const result = accountMatches({ family: "digifinn", rows }, [partial, all]);
  assert.equal(result.attachId, "demat-all");
  assert.equal(result.bestId, "demat-all");
  assert.equal(result.matches[0].printedDemat, "");
  assert.equal(matchLine(result.matches[0]),
    "No demat printed; 5 of 5 ISINs match");
});

test("a demat not on file offers Create and never recommends an overlap", () => {
  const rows = SAME_FIVE();
  const printed = "9999000000000907";
  const overlap = bondDemat("demat-other", "1200000000000002", rows);
  const result = accountMatches({ accountKey: printed, accountKind: "bo",
    family: "digifinn", rows }, [overlap]);
  assert.equal(result.attachId, "");
  assert.equal(result.bestId, "", "the overlap is not the account the file names");
  assert.equal(result.identityId, "");
  assert.equal(result.createDemat, printed);
  assert.equal(result.matches[0].id, "demat-other",
    "the overlap stays visible as a candidate");
  assert.equal(matchLine(result.matches[0]),
    "This file names demat …0907, not this account · 5 of 5 ISINs match");
  assert.equal(createProposal({ family: "digifinn", key: result.createDemat }),
    "Create DigiFinn demat …0907");
});

test("a keyless file recommends its largest overlap without attaching a weak one", () => {
  const rows = Array.from({ length: 16 }, (_, i) => ({ isin: other(i + 1) }));
  const account = (id, count) => ({ id, label: id, category: "demat",
    subtype: "equity", number: "",
    holdings: rows.slice(0, count).map((row) => ({ security_id: row.isin })) });
  const strong = accountMatches({ rows }, [account("sixteen", 16), account("four", 4)]);
  assert.equal(strong.attachId, "sixteen");
  assert.equal(strong.bestId, "sixteen");
  const weak = accountMatches({ rows }, [account("four", 4)]);
  assert.equal(weak.attachId, "");
  assert.equal(weak.bestId, "four", "the best overlap is still the recommendation");
});

test("a printed demat still attaches to the account that carries it", () => {
  const demat = "9999000000000907";
  const account = { id: "demat-0907", label: "Demat · DigiFinn · …0907",
    category: "demat", subtype: "equity", number: demat,
    meta: meta({ broker_source: "digifinn", dp: "DigiFinn" }),
    holdings: [{ security_id: other(1) }] };
  const file = { accountKey: demat, accountKind: "bo", family: "digifinn",
    rows: [{ isin: other(1) }] };
  const result = accountMatches(file, [account]);
  assert.equal(result.attachId, "demat-0907");
  assert.equal(result.identityId, "demat-0907");
  assert.equal(result.tie, false);
});

test("a printed demat fills the one same-broker account with no identity yet", () => {
  // The Investment Report creates the account before any report prints a demat.
  // The first holdings report is that account's identity, not a new account.
  const demat = "9999000000000907";
  const rows = [{ isin: other(1) }, { isin: other(2) }];
  const account = { id: "digifinn-new", label: "Demat · DigiFinn · TEST HOLDER",
    category: "demat", subtype: "equity", number: "",
    meta: meta({ broker_only: "1", broker_source: "digifinn", dp: "DigiFinn",
      identity_source: "digifinn", holdings_provisional: "1" }),
    holdings: rows.map((row) => ({ security_id: row.isin })) };
  const file = { accountKey: demat, accountKind: "bo", family: "digifinn", rows };
  const result = accountMatches(file, [account]);
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0].identityFill, true);
  assert.equal(result.attachId, "digifinn-new");
  assert.equal(result.identityId, "");
});

test("two accounts under one printed demat are a tie, not a silent pick", () => {
  const demat = "9999000000000907";
  const accounts = ["one", "two"].map((id) => ({ id, label: id, category: "demat",
    subtype: "equity", number: demat, holdings: [{ security_id: other(1) }] }));
  const result = accountMatches({ accountKey: demat, accountKind: "bo", rows: [] },
    accounts);
  assert.equal(result.matches.length, 2);
  assert.equal(result.tie, true);
  assert.equal(result.attachId, "");
  assert.equal(result.identityId, "");
});

test("a CAS near match at full overlap is a choice, not an attachment", () => {
  const demat = "9999000000000907";
  const rows = Array.from({ length: 16 }, (_, i) => ({ isin: other(i + 1) }));
  const broker = { id: "broker-only", label: "Demat · Motilal Oswal · UCID 9990001",
    category: "demat", subtype: "equity", number: "",
    meta: meta({ broker_only: "1", ucid: "9990001", identity_source: "motilal" }),
    holdings: rows.map((row) => ({ security_id: row.isin })) };
  const result = accountMatches({ accountKey: demat, accountKind: "bo", rows },
    [broker], { forCas: true });
  assert.equal(result.matches.length, 1, "the person can still choose the broker account");
  assert.equal(result.matches[0].hits, 16);
  assert.equal(result.attachId, "", "overlap never overrides a printed demat");
});

test("the two CAS data facts produce the expected account hits", () => {
  const nsdl = { accountKey: "IN99990001344321", accountKind: "bo",
    rows: [
      ...Array.from({ length: 4 }, (_, i) => ({ isin: isin(i + 1) })),
      ...Array.from({ length: 11 }, (_, i) => ({ isin: other(i + 10) })),
      ...Array.from({ length: 3 }, (_, i) => ({ isin: `INF${String(i).padStart(9, "0")}` })),
    ] };
  const nsdlMatch = accountMatches(nsdl, accountsForMatch);
  assert.equal(nsdlMatch.matches[0].id, "nsdl");
  assert.equal(nsdlMatch.matches[0].identityKind, "BO ID");
  assert.equal(nsdl.rows.length, 18);

  const motilal = { accountKey: "9990001", accountKind: "ucid",
    rows: Array.from({ length: 17 }, (_, i) => ({ isin: other(i + 1) })) };
  const motilalMatch = accountMatches(motilal, accountsForMatch);
  const cdsl = motilalMatch.matches.find((match) => match.id === "cdsl");
  assert.equal(cdsl.hits, 16);
  assert.equal(cdsl.of, 17);
});

test("Zerodha's 28 equities match the 13 the CAS account already holds", () => {
  const account = { id: "zerodha", label: "Demat · Zerodha · …8054",
    category: "demat", number: "1200000000000001",
    holdings: Array.from({ length: 13 }, (_, i) => ({ security_id: other(i + 1) })) };
  const file = { accountKey: "TEST500", accountKind: "client",
    rows: Array.from({ length: 28 }, (_, i) => ({ isin: other(i + 1) })) };
  const result = accountMatches(file, [account]);
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0].hits, 13);
  assert.equal(result.matches[0].of, 28);
  assert.equal(result.bestId, "zerodha");
});

// --- bundles ----------------------------------------------------------------

const bundleFile = (kind, extra = {}) => ({
  kind, name: extra.name || `${kind}.csv`, accountKey: extra.accountKey || "",
  accountKind: extra.accountKind || "", asOf: extra.asOf || "2026-10-26",
  rows: extra.rows || [], trades: extra.trades || [], base: extra.base,
  parsed: extra.parsed || null,
  firstBuyByIsin: extra.firstBuyByIsin || {},
  firstBuyBySymbol: extra.firstBuyBySymbol || {},
  termsByIsin: extra.termsByIsin || [], termsByLabel: extra.termsByLabel || [],
});
const DIGIFINN_FILES = () => [
  bundleFile("digifinn-portfolio", { name: "holdings-report.csv", accountKey: "1200000012345678",
    accountKind: "bo", base: true,
    rows: [{ isin: other(1), label: "9.25% TESTF 07 OCT 2029", category: "bond",
      quantity: 10, costPaise: 1000000, purchaseDate: "2026-10-23" }] }),
  bundleFile("digifinn-investment", { name: "investment-report.csv",
    termsByLabel: [{ label: "9.25% TESTF 07 OCT 2029", couponPct: 9.25,
      maturity: "2029-10-07", issuer: "TEST POWER", yieldPct: 10.5 }] }),
  bundleFile("digifinn-transactions", { name: "transaction-report.csv",
    firstBuyByIsin: { [other(1)]: "2026-10-23" } }),
  bundleFile("digifinn-payouts", { name: "upcoming-payouts.csv",
    termsByIsin: [{ isin: other(1), frequency: "monthly", interestDate: "2026-11-18",
      payoutPaise: 246575 }] }),
  bundleFile("digifinn-cashflow", { name: "portfolio-cashflow-future.csv", asOf: "",
    termsByIsin: [{ isin: other(1), futureInterestPaise: 500000,
      futurePrincipalPaise: 1000000 }] }),
];
const ZERODHA_FILES = () => [
  bundleFile("zerodha-holdings", { name: "holdings.xlsx", base: true,
    rows: [{ isin: other(3), label: "TESTSTOCKIND", category: "equity",
      quantity: 5, costPaise: 1905750 }] }),
  bundleFile("zerodha-tradebook", { name: "tradebook.csv", asOf: "",
    firstBuyByIsin: { [other(3)]: "2025-11-13" } }),
];

test("a DigiFinn set groups as one bundle and each optional file adds its facts", () => {
  const bundles = groupBundles(DIGIFINN_FILES());
  assert.equal(bundles.length, 1);
  const bundle = bundles[0];
  assert.equal(bundle.family, "digifinn");
  assert.equal(bundle.ready, true);
  assert.equal(bundle.files.length, 5);
  assert.equal(bundle.base.kind, "digifinn-portfolio");
  assert.equal(bundle.rows.length, 1);
  assert.equal(bundle.rows[0].couponPct, 9.25);
  assert.equal(bundle.rows[0].frequency, "monthly");
  assert.equal(bundle.rows[0].futurePrincipalPaise, 1000000);
  assert.equal(bundle.rows[0].purchaseDate, "2026-10-23");
  assert.equal(bundle.rows[0].quantity, 10);
  assert.equal(bundle.adds.length, 4);
});

test("the optional payout facts reach the merge plan", () => {
  const bundle = groupBundles(DIGIFINN_FILES())[0];
  const plan = planMerge({
    incoming: {
      kind: "digifinn", asOf: bundle.asOf, identity: { kind: "bo", value: "1200000012345678" },
      categories: ["bond"], rows: bundle.rows,
    },
    existing: {
      identity: { source: "cas", asOf: "2026-09-30" },
      snapshot: { source: "cas", asOf: "2026-09-30" },
      cost: { source: "", asOf: "" },
      holdings: [holding({ quantity: 10, cost_paise: null, value_paise: 100000,
        interest_date: "", payout_paise: null, frequency: "" })],
    },
    today: "2026-11-14",
  });
  const next = plan.decisions.find((decision) => decision.action === "update")?.next;
  assert.equal(next.frequency, "monthly");
  assert.equal(next.interestDate, "2026-11-18");
  assert.equal(next.payoutPaise, 246575);
  assert.equal(next.futurePrincipalPaise, 1000000);
});

test("file order does not change the bundle or its plan", () => {
  const forward = groupBundles(DIGIFINN_FILES());
  const backward = groupBundles([...DIGIFINN_FILES()].reverse());
  assert.deepEqual(
    forward.map((bundle) => [bundle.key, bundle.files.map((file) => file.kind), bundle.rows]),
    backward.map((bundle) => [bundle.key, bundle.files.map((file) => file.kind), bundle.rows]));
});

test("Zerodha holdings and its tradebook form one bundle; the tradebook fills a date", () => {
  const bundles = groupBundles(ZERODHA_FILES());
  assert.equal(bundles.length, 1);
  assert.equal(bundles[0].rows[0].purchaseDate, "2025-11-13");
  assert.equal(bundles[0].rows[0].quantity, 5);
});

test("optional files with no base warn instead of pretending to import", () => {
  const bundles = groupBundles([bundleFile("digifinn-payouts", { name: "upcoming-payouts.csv" })]);
  assert.equal(bundles.length, 1);
  assert.equal(bundles[0].ready, false);
  assert.match(bundles[0].warnings.join(" "), /holdings report/i);
});

test("a cashflow file follows its holdings file, and ranks by ISIN when alone", () => {
  const flow = (isin) => bundleFile("digifinn-cashflow", {
    name: "cashflow.csv", asOf: "",
    parsed: { groups: [{ isin, frequency: "Monthly", interest_date: "2026-11-18",
      amount_paise: 100000, units: 10 }] },
  });
  const together = groupBundles([digiPortfolio(DEMAT_A, 1), flow(other(1))]);
  assert.equal(together.length, 1);
  assert.equal(together[0].accountKey, DEMAT_A,
    "the file with no owner follows the holdings report beside it");
  assert.equal(together[0].payout, null, "the schedule enriches the holding, not a second account");
  const alone = groupBundles([flow(other(1))]);
  assert.equal(alone.length, 1);
  assert.equal(alone[0].accountKey, "", "a schedule alone names no account");
  const match = matchPayoutAccount({
    groups: alone[0].payout.groups,
    accounts: [{ id: "demat-a", label: "Demat · A", category: "demat",
      subtype: "equity", number: DEMAT_A,
      holdings: [{ security_id: other(1), category: "bond", quantity: 10 }] }],
  });
  assert.equal(match.attachId, "demat-a", "with no owner the ISINs rank the account");
});

const DEMAT_A = "1200000000000001";
const DEMAT_B = "1200000000000002";
const digiPortfolio = (demat, n) => bundleFile("digifinn-portfolio", {
  name: `holdings-${demat}.csv`, accountKey: demat, accountKind: "bo",
  asOf: "2026-10-26",
  rows: [{ isin: other(n), label: `TEST BOND ${n}`, category: "bond",
    quantity: 10, costPaise: 100000, purchaseDate: "2026-10-23" }],
});
const digiTransactions = (demat) => bundleFile("digifinn-transactions", {
  name: `transactions-${demat}.csv`, accountKey: demat, accountKind: "bo",
  asOf: "", trades: [{ isin: other(2), label: "TEST BOND 2",
    date: "2026-11-04", type: "BUY", quantity: 3, costPaise: 30000 }],
});

test("a demat with stray spaces still names the same account", () => {
  const spaced = "1200 0000 0000 0001";
  const bundles = groupBundles([digiPortfolio(spaced, 1), digiTransactions(DEMAT_A)]);
  assert.equal(bundles.length, 1, "the formatted and compact BO IDs are one account");
  assert.equal(bundles[0].trades.length, 1);
});

test("a transactions report attaches to the demat named in its own file", () => {
  const bundles = groupBundles([
    digiPortfolio(DEMAT_A, 1), digiPortfolio(DEMAT_B, 2), digiTransactions(DEMAT_B),
  ]);
  assert.equal(bundles.length, 2, "one bundle per demat, not three");
  const a = bundles.find((bundle) => bundle.accountKey === DEMAT_A);
  const b = bundles.find((bundle) => bundle.accountKey === DEMAT_B);
  assert.equal(a.trades.length, 0, "the other demat does not inherit the trades");
  assert.equal(b.trades.length, 1);
  assert.equal(b.optional.some((file) => file.kind === "digifinn-transactions"), true);
});

test("a transactions report never falls back to a different staged demat", () => {
  const bundles = groupBundles([digiPortfolio(DEMAT_A, 1), digiTransactions(DEMAT_B)]);
  assert.equal(bundles.length, 2);
  const a = bundles.find((bundle) => bundle.accountKey === DEMAT_A);
  const b = bundles.find((bundle) => bundle.accountKey === DEMAT_B);
  assert.equal(a.trades.length, 0, "a named account is not a guess");
  assert.ok(b, "the file keeps its own account");
  assert.equal(b.base.kind, "digifinn-transactions");
  assert.equal(b.ready, true, "a dated buy list can seed its own account");
  assert.match(b.warnings.join(" "), /dated buys/i);
});

test("a named transaction joins the one unnamed report that cannot contradict it", () => {
  const investment = bundleFile("digifinn-investment", {
    name: "investment-report.csv",
    rows: [{ isin: "", label: "TEST BOND 2", category: "bond", quantity: null,
      costPaise: 100000, purchaseDate: "2026-10-23" }],
    termsByLabel: [{ label: "TEST BOND 2", couponPct: 9.5 }],
  });
  const bundles = groupBundles([investment, digiTransactions(DEMAT_B)]);
  assert.equal(bundles.length, 1, "the transaction names the only account in play");
  assert.equal(bundles[0].base.kind, "digifinn-investment");
  assert.equal(bundles[0].accountKey, DEMAT_B);
  assert.equal(bundles[0].trades.length, 1);
});

test("an unnamed transactions report stays unplaced when two demats are staged", () => {
  const unnamed = { ...digiTransactions(DEMAT_B), accountKey: "", accountKind: "" };
  const bundles = groupBundles([digiPortfolio(DEMAT_A, 1), digiPortfolio(DEMAT_B, 2), unnamed]);
  assert.equal(bundles.length, 3, "it does not become a third account");
  const orphan = bundles.find((bundle) => bundle.ready === false);
  assert.ok(orphan);
  assert.match(orphan.warnings.join(" "), /names no account/i);
  assert.equal(orphan.base, null);
});

// Two holdings files for one account are two dates, not two files to pick by
// name. The bundle and the chain both have to land the newer file's rows.
const snapshotFile = (name, asOf, isins) => bundleFile("digifinn-portfolio", {
  name, accountKey: DEMAT_A, accountKind: "bo", asOf,
  rows: isins.map((n) => ({ isin: other(n), label: `TEST BOND ${n} 31 Dec 2030`,
    category: "bond", quantity: 10, costPaise: 100000, purchaseDate: "2026-10-23" })),
});

const snapshotPlan = (bundle) => planImportChains({
  chains: [{
    accountId: "", account: null, holdings: [],
    contributions: [{
      family: bundle.family, label: "DigiFinn holdings report",
      asOf: bundle.asOf, portfolioAsOf: bundle.portfolioAsOf,
      identity: { kind: "bo", value: bundle.accountKey },
      rows: bundle.rows, trades: bundle.trades,
    }],
  }],
  today: "2026-12-10",
});

test("two holdings files for one account use the newer date and the extra bond lands", () => {
  const older = snapshotFile("holdings-report.xlsx", "2026-10-31", [1, 2]);
  const newer = snapshotFile("holdings-report-2.xlsx", "2026-11-05", [1, 2, 3]);
  const bundle = groupBundles([older, newer])[0];
  assert.equal(bundle.base.name, "holdings-report-2.xlsx");
  assert.equal(bundle.rows.length, 3);
  const composed = snapshotPlan(bundle);
  assert.equal(composed.chains[0].rows.length, 3);
  assert.ok(composed.chains[0].rows.some((row) => row.security_id === other(3)),
    "the bond added in the newer report is present");
  assert.match(bundle.warnings.join(" "), /newest dated file that can be imported/);
});

test("an older holdings file that sorts first by name still loses to the newer date", () => {
  const older = snapshotFile("holdings-report-2026-10-31.xlsx", "2026-10-31", [1, 2]);
  const newer = snapshotFile("holdings-report-2026-11-05.xlsx", "2026-11-05", [1, 2, 3]);
  assert.ok(older.name.localeCompare(newer.name) < 0, "the older name sorts first");
  const bundle = groupBundles([older, newer])[0];
  assert.equal(bundle.base.name, "holdings-report-2026-11-05.xlsx");
  assert.equal(bundle.rows.length, 3);
});

test("a same-date pair picks the first by name and says what is skipped", () => {
  const first = snapshotFile("holdings-report-a.xlsx", "2026-11-05", [1, 2]);
  const second = snapshotFile("holdings-report-b.xlsx", "2026-11-05", [1, 2, 3]);
  const bundle = groupBundles([second, first])[0];
  assert.equal(bundle.base.name, "holdings-report-a.xlsx");
  assert.equal(bundle.rows.length, 2);
  assert.match(bundle.warnings.join(" "),
    /Both are dated 2026-11-05, so holdings-report-a\.xlsx wins by name\. The rows of holdings-report-b\.xlsx are not imported\./);
});

test("a losing snapshot with no date or an unreadable date is named", () => {
  const dated = snapshotFile("holdings-report-2.xlsx", "2026-11-05", [1, 2, 3]);
  const undated = { ...snapshotFile("holdings-report.xlsx", "2026-10-31", [1, 2]), asOf: "" };
  const undatedBundle = groupBundles([dated, undated])[0];
  assert.match(undatedBundle.warnings.join(" "),
    /holdings-report\.xlsx has no date\. The rows of holdings-report\.xlsx are not imported\./);

  const unreadable = snapshotFile("holdings-report.xlsx", "not-a-date", [1, 2]);
  const unreadableBundle = groupBundles([dated, unreadable])[0];
  assert.match(unreadableBundle.warnings.join(" "),
    /holdings-report\.xlsx has a date that cannot be read\. The rows of holdings-report\.xlsx are not imported\./);
});

test("a readable date beats an unreadable date that sorts first by name", () => {
  const broken = snapshotFile("holdings-report-a.xlsx", "not-a-date", [1, 2]);
  const dated = snapshotFile("holdings-report-b.xlsx", "2026-11-05", [1, 2, 3]);
  const bundle = groupBundles([broken, dated])[0];
  assert.equal(bundle.base.name, "holdings-report-b.xlsx");
  assert.equal(bundle.rows.length, 3);
  assert.match(bundle.warnings.join(" "),
    /holdings-report-a\.xlsx has a date that cannot be read\. The rows of holdings-report-a\.xlsx are not imported\./);
});

test("a three-file set picks the newest readable date and names every skipped file", () => {
  const older = snapshotFile("holdings-report-1-oct.xlsx", "2026-10-31", [1, 2]);
  const broken = snapshotFile("holdings-report-2-broken.xlsx", "not-a-date", [1, 2]);
  const newer = snapshotFile("holdings-report-3-nov.xlsx", "2026-11-05", [1, 2, 3]);
  const bundle = groupBundles([older, broken, newer])[0];
  assert.equal(bundle.base.name, "holdings-report-3-nov.xlsx");
  assert.equal(bundle.rows.length, 3);
  assert.match(bundle.warnings.join(" "),
    /holdings-report-3-nov\.xlsx is the newest dated file that can be imported\./);
  assert.match(bundle.warnings.join(" "),
    /holdings-report-2-broken\.xlsx has a date that cannot be read\./);
  assert.match(bundle.warnings.join(" "),
    /The rows of holdings-report-1-oct\.xlsx and holdings-report-2-broken\.xlsx are not imported\./);
  assert.match(bundle.warnings.join(" "),
    /Remove the extra files if they are the wrong account\./);
});

const casSnapshot = (name, asOf, isins) => ({
  kind: "cas", name, accountKey: DEMAT_A, accountKind: "bo", asOf,
  rows: isins.map((n) => ({ isin: other(n), label: `TEST BOND ${n}`, category: "bond",
    quantity: 10, costPaise: 100000, purchaseDate: "2026-10-23" })),
  trades: [], firstBuyByIsin: {}, firstBuyBySymbol: {}, termsByIsin: [], termsByLabel: [],
  parsed: { transactions: [{ isin: other(isins[0]), side: "buy", date: "2026-10-15" }] },
});

test("two CAS statements for one account keep one bundle and name the skipped movements", () => {
  const older = casSnapshot("statements-oct.pdf", "2026-10-31", [1, 2]);
  const newer = casSnapshot("statements-nov.pdf", "2026-11-05", [1, 2, 3]);
  const bundles = groupBundles([older, newer]);
  assert.equal(bundles.length, 1, "one account is one bundle");
  assert.equal(bundles[0].files.length, 2, "both statements stay on the card");
  assert.equal(bundles[0].base.name, "statements-nov.pdf");
  assert.equal(bundles[0].rows.length, 3, "the newer statement owns the rows");
  assert.match(bundles[0].warnings.join(" "),
    /The rows and movements in statements-oct\.pdf are not imported/);
});

test("one holdings file for an account is unchanged and carries no snapshot warning", () => {
  const only = snapshotFile("holdings-report.xlsx", "2026-10-31", [1, 2]);
  const bundle = groupBundles([only])[0];
  assert.equal(bundle.base.name, "holdings-report.xlsx");
  assert.equal(bundle.rows.length, 2);
  assert.doesNotMatch(bundle.warnings.join(" "), /More than one holdings snapshot/);
});

// The tests above hand the bundler an account key. The inbox gets that key from
// the report's own preamble, so these walk the same detect and parse calls the
// page makes and prove the header, not the staging order, decides the bundle.
const REPORT_DEMAT_A = "1200000000000001";
const REPORT_DEMAT_B = "1200000000000002";
const holdingsReport = (demat, n) => [
  "DIGIFINN - HOLDINGS REPORT",
  `Demat Account No.,${demat}`,
  "As Of,26 Oct 2026",
  "ISIN,Bond Name,Purchase date,Qty,Investment Value (₹)",
  `${other(n)},9.00% TEST BOND ${n} 31 Dec 2030,23-Oct-2026,10,100000`,
].join("\n");
const transactionsReport = (demat, n) => [
  "DIGI FINN - TRANSACTIONS REPORT",
  ...(demat ? [`Demat Account No.,${demat}`] : []),
  "ORDER SETTLED",
  "Date,ISIN,Bond Name,Transaction Type,Quantity (Units),Price / Unit (INR),Total Value (INR)",
  `01/09/2026,${other(n)},9.00% TEST BOND ${n} 31 Dec 2030,BUY,10,1000,10000`,
].join("\n");

function inboxEntry(name, body) {
  const detected = detectImportFile({ name, text: body });
  const parsed = detected.kind === "digifinn-portfolio"
    ? parsePortfolioReport(body, name) : parseTransactionReport(body, name);
  assert.ok(parsed, `${name} parses as ${detected.kind}`);
  assert.equal(parsed.error, null, `${name} reads`);
  // The inbox keeps the parsed demat as the entry's account (web/index.html).
  const entry = { kind: detected.kind, name, asOf: parsed.asOf || "",
    accountKey: parsed.demat || "", accountKind: parsed.demat ? "bo" : "",
    rows: [], trades: [] };
  if (detected.kind === "digifinn-portfolio") {
    entry.rows = parsed.rows.map((row) => ({ isin: row.isin, label: row.label,
      category: "bond", quantity: row.quantity, costPaise: row.cost_paise,
      purchaseDate: row.purchase_date }));
  } else {
    entry.trades = parsed.rows.map((row) => ({ isin: row.isin, label: row.label,
      date: row.date, type: row.type, quantity: row.quantity,
      costPaise: row.value_paise }));
  }
  return entry;
}

test("each parsed transactions report keeps the demat its own header prints", () => {
  const entries = [
    inboxEntry("holdings-a.csv", holdingsReport(REPORT_DEMAT_A, 21)),
    inboxEntry("holdings-b.csv", holdingsReport(REPORT_DEMAT_B, 22)),
    inboxEntry("transactions-a.csv", transactionsReport(REPORT_DEMAT_A, 21)),
    inboxEntry("transactions-b.csv", transactionsReport(REPORT_DEMAT_B, 22)),
  ];
  assert.equal(entries[2].kind, "digifinn-transactions");
  assert.equal(entries[2].accountKey, REPORT_DEMAT_A);
  const bundles = groupBundles([...entries].reverse());
  assert.equal(bundles.length, 2, "one bundle per demat, not one merged set");
  const a = bundles.find((bundle) => bundle.accountKey === REPORT_DEMAT_A);
  const b = bundles.find((bundle) => bundle.accountKey === REPORT_DEMAT_B);
  assert.ok(a, `a bundle for ${REPORT_DEMAT_A}`);
  assert.ok(b, `a bundle for ${REPORT_DEMAT_B}`);
  assert.deepEqual(a.trades.map((trade) => trade.isin), [other(21)]);
  assert.deepEqual(b.trades.map((trade) => trade.isin), [other(22)]);
  assert.equal(a.optional.filter((file) => file.kind === "digifinn-transactions").length, 1);
  assert.equal(b.optional.filter((file) => file.kind === "digifinn-transactions").length, 1);
});

test("a parsed transactions report with no account line asks instead of guessing", () => {
  const bundles = groupBundles([
    inboxEntry("holdings-a.csv", holdingsReport(REPORT_DEMAT_A, 21)),
    inboxEntry("holdings-b.csv", holdingsReport(REPORT_DEMAT_B, 22)),
    inboxEntry("transactions-unnamed.csv", transactionsReport("", 22)),
  ]);
  assert.equal(bundles.length, 3);
  const unnamed = bundles.find((bundle) => bundle.ambiguousAccount);
  assert.ok(unnamed, "the unnamed report is its own unplaced row");
  assert.equal(unnamed.ready, false);
  assert.match(unnamed.warnings.join(" "), /names no account/i);
  for (const bundle of bundles.filter((item) => item.base?.kind === "digifinn-portfolio")) {
    assert.equal(bundle.trades.length, 0, "no portfolio inherits the unnamed trades");
  }
});

test("a parsed transactions report never joins a portfolio with another demat", () => {
  const bundles = groupBundles([
    inboxEntry("holdings-a.csv", holdingsReport(REPORT_DEMAT_A, 21)),
    inboxEntry("transactions-b.csv", transactionsReport(REPORT_DEMAT_B, 22)),
  ]);
  assert.equal(bundles.length, 2);
  const a = bundles.find((bundle) => bundle.accountKey === REPORT_DEMAT_A);
  const b = bundles.find((bundle) => bundle.accountKey === REPORT_DEMAT_B);
  assert.ok(a, `a bundle for ${REPORT_DEMAT_A}`);
  assert.ok(b, `a bundle for ${REPORT_DEMAT_B}`);
  assert.equal(a.trades.length, 0);
  assert.equal(b.base.kind, "digifinn-transactions");
  assert.deepEqual(b.trades.map((trade) => trade.isin), [other(22)]);
});

test("a DigiFinn buy after the custody date adds, one inside it does not", () => {
  const state = {
    identity: { source: "cas", asOf: "2026-10-31" },
    snapshot: { source: "cas", asOf: "2026-10-31" },
    cost: { source: "", asOf: "", manual: false },
    holdings: [holding({ quantity: 10, as_of: "2026-10-31" })],
  };
  const trade = (date) => planMerge({
    incoming: { kind: "digifinn", label: "DigiFinn transactions", asOf: "",
      trades: [{ isin: isin(1), label: "TEST BOND", date, type: "BUY",
        quantity: 3, costPaise: 30000 }] },
    existing: state, today: "2026-12-04",
  });
  const after = trade("2026-11-04");
  assert.equal(after.summary.updated, 1);
  assert.equal(after.decisions[0].next.quantity, 13);
  assert.equal(after.decisions[0].next.asOf, "2026-10-31",
    "the row keeps the custody date");
  const inside = trade("2026-10-20");
  assert.equal(inside.summary.added + inside.summary.updated, 0,
    "a buy the custody statement already holds is not counted twice");
});

test("an investment report date is not a portfolio buy boundary", () => {
  const state = {
    identity: { source: "cas", asOf: "2026-10-31" },
    snapshot: { source: "cas", asOf: "2026-10-31" },
    cost: { source: "", asOf: "", manual: false },
    holdings: [holding({ quantity: 10, as_of: "2026-10-31" })],
  };
  const incoming = (portfolioAsOf) => ({
    kind: "digifinn", label: "DigiFinn set", asOf: "2026-11-10",
    ...(portfolioAsOf === undefined ? {} : { portfolioAsOf }),
    rows: [],
    trades: [{ isin: isin(1), label: "TEST BOND", date: "2026-11-04",
      type: "BUY", quantity: 3, costPaise: 30000 }],
  });
  const fromTerms = planMerge({ incoming: incoming(undefined), existing: state,
    today: "2026-12-04" });
  assert.equal(fromTerms.decisions[0].next.quantity, 13,
    "the report date did not swallow a trade it never listed");
  const withPortfolio = planMerge({ incoming: incoming("2026-11-10"), existing: state,
    today: "2026-12-04" });
  assert.equal(withPortfolio.summary.added + withPortfolio.summary.updated, 0,
    "a portfolio dated 10 November already lists a 4 November buy");
});

test("a trade the portfolio report already lists is added once", () => {
  const state = {
    identity: { source: "cas", asOf: "2026-10-31" },
    snapshot: { source: "cas", asOf: "2026-10-31" },
    cost: { source: "", asOf: "", manual: false },
    holdings: [holding({ quantity: 10, as_of: "2026-10-31" })],
  };
  const plan = planMerge({
    incoming: {
      kind: "digifinn", label: "DigiFinn bundle", asOf: "2026-11-04",
      rows: [{ isin: isin(1), label: "TEST BOND", category: "bond",
        quantity: 3, costPaise: 30000, purchaseDate: "2026-11-04" }],
      trades: [{ isin: isin(1), label: "TEST BOND", date: "2026-11-04",
        type: "BUY", quantity: 3, costPaise: 30000 }],
    },
    existing: state, today: "2026-12-04",
  });
  assert.equal(plan.summary.updated, 1);
  assert.equal(plan.decisions[0].next.quantity, 13,
    "the portfolio row and the trade are one 3-unit buy");
});

test("a broker tradebook alone is not a position; the holdings row is the statement", () => {
  const existing = {
    identity: { source: "cas", asOf: "2026-10-31" },
    snapshot: { source: "cas", asOf: "2026-10-31" },
    flow: { source: "", asOf: "" },
    cost: { source: "", asOf: "", manual: false },
    holdings: [],
  };
  const trade = { isin: isin(1), label: "TEST BOND", date: "2026-11-04",
    type: "BUY", quantity: 3, pricePaise: 10000 };
  const alone = planMerge({ incoming: { kind: "motilal", label: "Motilal",
    asOf: "2026-11-10", rows: [], trades: [trade] }, existing, today: "2026-12-04" });
  assert.equal(alone.summary.added, 0,
    "a broker trade view does not open a position on its own");
  const plan = planMerge({ incoming: { kind: "motilal", label: "Motilal",
    asOf: "2026-11-10",
    rows: [{ isin: isin(1), label: "TEST BOND", category: "bond", quantity: 3,
      valuePaise: null, costPaise: 30000, purchaseDate: "2026-11-04" }],
    trades: [trade] }, existing, today: "2026-12-04" });
  assert.equal(plan.summary.added, 1);
  assert.equal(plan.decisions[0].next.quantity, 3);
  assert.equal(plan.decisions[0].next.costPaise, 30000);
});

test("a legacy DigiFinn date never outranks a real custody report", () => {
  const legacy = { holdings_source: "digifinn", holdings_as_of: "2026-11-20",
    identity_source: "digifinn" };
  const state = { ...accountFieldState({ meta: JSON.stringify(legacy) }, []),
    holdings: [] };
  assert.equal(state.snapshot.asOf, "", "the old claim is not read as custody");
  const plan = planMerge({
    incoming: { kind: "motilal", label: "Motilal", asOf: "2026-10-01",
      identity: { kind: "bo", value: "1200000000000001" },
      rows: [{ isin: isin(1), label: "TEST BOND", category: "bond",
        quantity: 3, valuePaise: null, costPaise: null, purchaseDate: "" }] },
    existing: state, today: "2026-12-04",
  });
  assert.equal(plan.identityOnly, false, "an earlier report still owns the position");
  assert.equal(plan.summary.added, 1);
  const meta = nextAccountMeta(legacy, { family: "motilal", broker: "Motilal",
    asOf: "2026-10-01" }, plan);
  assert.equal(meta.holdings_source, "motilal");
  assert.equal(meta.holdings_as_of, "2026-10-01");
  assert.equal(meta.holdings_provisional, undefined);
});

test("a DigiFinn-only account is marked buy-only, never custody", () => {
  const plan = planMerge({
    incoming: { kind: "digifinn", label: "DigiFinn portfolio", asOf: "2026-11-04",
      rows: [{ isin: isin(1), label: "TEST BOND", category: "bond",
        quantity: 3, costPaise: 30000, purchaseDate: "2026-11-04" }] },
    existing: { identity: { source: "", asOf: "" }, snapshot: { source: "", asOf: "" },
      flow: { source: "", asOf: "" }, cost: { source: "", asOf: "", manual: false },
      holdings: [] },
    today: "2026-12-04",
  });
  const meta = nextAccountMeta({}, {
    family: "digifinn", broker: "DigiFinn", asOf: "2026-11-04",
    accountKey: DEMAT_A,
  }, plan);
  assert.equal(meta.holdings_source, undefined);
  assert.equal(meta.holdings_as_of, undefined);
  assert.equal(meta.holdings_provisional, "1");
  assert.equal(meta.flow_as_of, "2026-11-04");
  const summary = importAccountSummary({ meta: JSON.stringify(meta) },
    [{ security_id: isin(1), quantity: 3, as_of: "" }]);
  assert.equal(summary.label, "Buy-only estimate");
  assert.equal(summary.kind, "warn");
});

test("a UCID-only DigiFinn import stores the UCID, not a demat", () => {
  const meta = nextAccountMeta({}, {
    family: "digifinn", broker: "DigiFinn", asOf: "2026-11-04",
    accountKey: "9990001", accountKind: "ucid",
  }, { identityChange: { action: "attach" } });
  assert.equal(meta.ucid, "9990001");
  assert.equal(meta.demat, undefined, "the UCID is not written where a demat is read");
  assert.equal(meta.broker_only, "1");
});

test("a DigiFinn report stores every key it prints for a later file", () => {
  const meta = nextAccountMeta({}, {
    family: "digifinn", broker: "DigiFinn", asOf: "2026-11-04",
    accountKey: DEMAT_A, accountKind: "bo",
    base: { parsed: { identity: { demat: DEMAT_A,
      boId: "IN99990000123456", ucid: "9990001", clientId: "TEST500",
      pan: "ABCDE1234F" } } },
    panHash: "hash-from-page",
  }, { identityChange: { action: "attach" } });
  assert.equal(meta.demat, DEMAT_A);
  assert.equal(meta.boId, "IN99990000123456");
  assert.equal(meta.ucid, "9990001");
  assert.equal(meta.clientKey, "TEST500");
  assert.equal(meta.pan, undefined, "the raw PAN is never stored");
  assert.equal(meta.panHash, "hash-from-page");
  const account = { id: "digifinn-both", label: "Demat · DigiFinn",
    category: "demat", subtype: "equity", number: "", meta: JSON.stringify(meta) };
  assert.equal(accountMatches({ accountKey: "9990001", accountKind: "ucid",
    family: "digifinn", rows: [] }, [account]).attachId, "digifinn-both",
  "a later UCID-only file finds the account");
});

test("a BO-ID-only file finds an account that also stores a demat", () => {
  const account = { id: "both", label: "Demat · DigiFinn", category: "demat",
    subtype: "equity", number: DEMAT_A,
    meta: meta({ boId: "IN99990000123456" }), holdings: [] };
  const result = accountMatches({ accountKey: "IN99990000123456",
    accountKind: "bo", family: "digifinn", rows: [] }, [account]);
  assert.equal(result.attachId, "both");
  assert.equal(result.createDemat, "", "the account is on file under its other number");
});

test("a client-key broker import stores the client key, not a demat", () => {
  const meta = nextAccountMeta({}, {
    family: "zerodha", broker: "zerodha", asOf: "2026-11-04",
    accountKey: "TEST500", accountKind: "client",
  }, { identityChange: { action: "attach" } });
  assert.equal(meta.clientKey, "TEST500");
  assert.equal(meta.client_id, undefined, "the old field name is not the new write");
  assert.equal(meta.demat, undefined);
});

// --- the merge plan ---------------------------------------------------------

const existingAccount = (over = {}) => ({
  identity: { source: "cas", asOf: "2026-09-30" },
  snapshot: { source: "cas", asOf: "2026-09-30" },
  cost: { source: "", asOf: "", manual: false },
  manualAsOf: "",
  holdings: [holding()],
  ...over,
});

function applyPlan(holdings, plan) {
  const out = new Map((holdings || []).map((row) => [String(row.security_id || row.isin).toUpperCase(), row]));
  for (const decision of plan.decisions) {
    const key = String(decision.isin || "").toUpperCase();
    if (decision.action === "add" || decision.action === "update") out.set(key, decision.next);
    if (decision.action === "history") out.set(key, decision.next);
  }
  return [...out.values()];
}

test("a newer broker that shows the pre-sale quantity asks before pricing the sale", () => {
  const sold = holding({ quantity: 0, cost_paise: 0, value_paise: 0,
    disposed_at: "2026-08-12", disposed_quantity: 4, disposed_type: "sale",
    disposed_source: "CAS", disposed_reason: "SALE", as_of: "2026-08-12" });
  const plan = planMerge({
    incoming: incoming({ asOf: "2026-11-12",
      rows: [{ isin: isin(1), label: "9.00% TEST BOND 31 Dec 2026", category: "bond",
        quantity: 10, valuePaise: null, costPaise: 200000, purchaseDate: "2024-06-06" }] }),
    existing: existingAccount({
      snapshot: { source: "cas", asOf: "2026-08-31" },
      holdings: [holding({ quantity: 6, as_of: "2026-08-31" }), sold],
    }),
    today: "2026-11-14",
  });
  assert.equal(plan.summary.ask, 1);
  const decision = plan.decisions.find((item) => item.action === "ask");
  assert.equal(decision.flags.includes("sold-conflict"), true);
  assert.equal(decision.flags.includes("sold-recovery"), true);
  const change = decision.changes.find((item) => item.group === "disposal");
  assert.equal(change.requiresConfirm, true);
  assert.equal(change.from, null);
  assert.equal(change.to, 80000, "the 4 sold units' share of the report's 10");
  assert.match(decision.reason, /sold on 2026-08-12/);
  assert.equal(decision.next.quantity, 6, "the live row keeps the units the sale left");
  assert.equal(plan.decisions.some((item) => item.action === "add"), false,
    "a pre-sale report does not add a live row");
  assert.equal(plan.decisions.some((item) => (item.changes || [])
    .some((entry) => entry.group === "snapshot" && entry.field === "quantity")), false,
  "the report's pre-sale quantity is not taken onto the live row");
});

test("a report that names a fully sold bond is a question, not a revival", () => {
  const sold = holding({ quantity: 0, cost_paise: 0, value_paise: 0,
    disposed_at: "2026-08-12", disposed_quantity: 10, disposed_type: "sale",
    disposed_source: "CAS", disposed_reason: "SALE", as_of: "2026-08-12" });
  const plan = planMerge({
    incoming: incoming({ asOf: "2026-11-12",
      rows: [{ isin: isin(1), label: "9.00% TEST BOND 31 Dec 2026", category: "bond",
        quantity: 10, valuePaise: null, costPaise: 200000, purchaseDate: "2024-06-06" }] }),
    existing: existingAccount({
      snapshot: { source: "cas", asOf: "2026-08-12" },
      holdings: [sold],
    }),
    today: "2026-11-14",
  });
  assert.equal(plan.summary.ask, 1);
  const decision = plan.decisions.find((item) => item.action === "ask");
  assert.equal(decision.flags.includes("sold-conflict"), true);
  assert.match(decision.reason, /sold on 2026-08-12/);
  assert.equal(plan.decisions.some((item) => item.action === "update"), false);
});

test("a report that omits a sold bond leaves its record alone", () => {
  const sold = holding({ security_id: isin(2), quantity: 0, cost_paise: 0, value_paise: 0,
    disposed_at: "2026-08-12", disposed_quantity: 5, disposed_type: "sale",
    disposed_source: "CAS", disposed_reason: "SALE", as_of: "2026-08-12" });
  const plan = planMerge({
    incoming: incoming({ asOf: "2026-11-12" }),
    existing: existingAccount({
      snapshot: { source: "cas", asOf: "2026-08-12" },
      holdings: [holding(), sold],
    }),
    today: "2026-11-14",
  });
  assert.equal(plan.decisions.some((item) => String(item.isin) === isin(2)), false);
  assert.equal(plan.absent.some((item) => String(item.isin) === isin(2)), false);
  assert.equal(plan.summary.ask, 0);
});

test("a newer broker report takes quantity, cost and date while the CAS keeps identity", () => {
  const plan = planMerge({
    incoming: incoming(),
    existing: existingAccount(),
    today: "2026-11-14",
  });
  assert.equal(plan.relation, "newer");
  assert.equal(plan.identityChange, null);
  assert.equal(plan.summary.updated, 1);
  assert.equal(plan.summary.ask, 0);
  const next = plan.decisions.find((decision) => decision.action === "update").next;
  assert.equal(next.quantity, 10);
  assert.equal(next.costPaise, 200000);
  assert.equal(next.purchaseDate, "2024-06-06");
  assert.equal(next.valuePaise, 100000);
});

test("a newer CAS takes quantity and value but never overwrites the broker's cost", () => {
  const plan = planMerge({
    incoming: {
      kind: "cas", label: "CAS", asOf: "2026-11-13",
      identity: { kind: "bo", value: "IN99990001344321" }, categories: ["bond"],
      rows: [{ isin: isin(1), label: "9.00% TEST BOND 31 Dec 2026", category: "bond",
        quantity: 12, valuePaise: 150000, costPaise: null, purchaseDate: "" }],
    },
    existing: existingAccount({
      identity: { source: "broker", asOf: "2026-11-12" },
      snapshot: { source: "broker", asOf: "2026-11-12" },
      cost: { source: "motilal", asOf: "2026-11-12" },
      holdings: [holding({ quantity: 10, cost_paise: 200000, purchase_date: "2024-06-06",
        value_paise: 100000, as_of: "2026-11-12" })],
    }),
    today: "2026-11-14",
  });
  assert.equal(plan.identityChange.action, "replace");
  const decision = plan.decisions.find((item) => item.action === "update");
  assert.equal(decision.next.quantity, 12);
  assert.equal(decision.next.valuePaise, 150000);
  assert.equal(decision.next.costPaise, 200000);
  assert.equal(decision.next.purchaseDate, "2024-06-06");
});

test("an older CAS attaches identity and leaves the broker's quantity and date", () => {
  const plan = planMerge({
    incoming: {
      kind: "cas", label: "CAS", asOf: "2026-09-30",
      identity: { kind: "bo", value: "1200000012345678" }, categories: ["bond"],
      rows: [{ isin: isin(1), label: "Different CAS label", category: "bond",
        quantity: 7, valuePaise: 90000, costPaise: null, purchaseDate: "" }],
    },
    existing: existingAccount({
      identity: { source: "broker", asOf: "2026-11-12" },
      snapshot: { source: "broker", asOf: "2026-11-12" },
      cost: { source: "motilal", asOf: "2026-11-12" },
      holdings: [holding({ quantity: 10, value_paise: 100000, cost_paise: 200000,
        purchase_date: "2024-06-06", as_of: "2026-11-12" })],
    }),
    today: "2026-11-14",
  });
  assert.equal(plan.relation, "older");
  assert.equal(plan.identityOnly, true);
  assert.equal(plan.identityChange.action, "replace");
  assert.equal(plan.summary.added, 0);
  assert.equal(plan.summary.updated, 0);
  const decision = plan.decisions.find((item) => item.action === "keep");
  assert.equal(decision.next.quantity, 10);
  assert.equal(decision.next.valuePaise, 100000);
  assert.equal(decision.next.costPaise, 200000);
  assert.equal(decision.next.purchaseDate, "2024-06-06");
  assert.equal(decision.next.asOf, "2026-11-12");
});

test("an older CAS adds a matured row as history so file order does not lose it", () => {
  const plan = planMerge({
    incoming: {
      kind: "cas", label: "CAS", asOf: "2026-09-30",
      identity: { kind: "bo", value: "1200000012345678" }, categories: ["bond"],
      rows: [
        { isin: isin(1), category: "bond", quantity: 10, valuePaise: 100000,
          costPaise: null },
        { isin: isin(2), label: "7.00% MATURE BOND 31 Aug 2026", category: "bond",
          quantity: 5, valuePaise: 50000, costPaise: null },
      ],
    },
    existing: existingAccount({
      identity: { source: "broker", asOf: "2026-11-12" },
      snapshot: { source: "broker", asOf: "2026-11-12" },
      cost: { source: "motilal", asOf: "2026-11-12" },
      holdings: [holding({ quantity: 10, value_paise: 100000, cost_paise: 200000,
        purchase_date: "2024-06-06", as_of: "2026-11-12" })],
    }),
    today: "2026-11-14",
  });
  assert.equal(plan.identityOnly, true);
  assert.equal(plan.summary.history, 1);
  assert.equal(plan.summary.added, 0);
  const history = plan.decisions.find((decision) => decision.action === "history");
  assert.equal(history.isin, isin(2));
  assert.equal(history.next.quantity, 0);
  assert.equal(history.next.valuePaise, 0);
  const rows = applyPlan([holding({ quantity: 10, value_paise: 100000,
    cost_paise: 200000, purchase_date: "2024-06-06", as_of: "2026-11-12" })], plan);
  const matured = rows.find((row) =>
    String(row.security_id || row.isin).toUpperCase() === isin(2));
  assert.equal(matured.quantity, 0);
  assert.equal(matured.valuePaise, 0);
});

test("an older CAS does not put its value on a broker row it did not take", () => {
  const plan = planMerge({
    incoming: {
      kind: "cas", label: "CAS", asOf: "2026-09-30",
      identity: { kind: "bo", value: "1200000012345678" }, categories: ["bond"],
      rows: [{ isin: isin(1), label: "Different CAS label", category: "bond",
        quantity: 7, valuePaise: 90000, costPaise: null, purchaseDate: "" }],
    },
    existing: existingAccount({
      identity: { source: "broker", asOf: "2026-11-12" },
      snapshot: { source: "broker", asOf: "2026-11-12" },
      cost: { source: "motilal", asOf: "2026-11-12" },
      holdings: [holding({ quantity: 10, value_paise: null, cost_paise: 200000,
        purchase_date: "2024-06-06", as_of: "2026-11-12" })],
    }),
    today: "2026-11-14",
  });
  assert.equal(plan.relation, "older");
  assert.equal(plan.identityOnly, true);
  assert.equal(plan.summary.updated, 0);
  const decision = plan.decisions.find((item) => item.action === "keep");
  assert.equal(decision.next.quantity, 10);
  assert.equal(decision.next.valuePaise, null);
  assert.equal(decision.next.costPaise, 200000);
  assert.equal(decision.next.purchaseDate, "2024-06-06");
});

test("an older CAS never moves a broker row's date backwards", () => {
  const plan = planMerge({
    incoming: {
      kind: "cas", label: "CAS", asOf: "2026-10-31",
      identity: { kind: "bo", value: "1200000012345678" }, categories: ["bond"],
      rows: [{ isin: isin(1), label: "9.00% TEST BOND 31 Dec 2026", category: "bond",
        quantity: 40, valuePaise: 400000, costPaise: null, purchaseDate: "" }],
    },
    existing: existingAccount({
      identity: { source: "broker", asOf: "2026-11-05" },
      snapshot: { source: "broker", asOf: "2026-11-05" },
      cost: { source: "motilal", asOf: "2026-11-05" },
      holdings: [holding({ quantity: 100, value_paise: 1000000, cost_paise: 200000,
        purchase_date: "2024-06-06", as_of: "2026-11-05" })],
    }),
    today: "2026-11-14",
  });
  assert.equal(plan.relation, "older");
  assert.equal(plan.identityOnly, true);
  assert.equal(plan.summary.updated, 0);
  const decision = plan.decisions.find((item) => item.action === "keep");
  assert.equal(decision.next.quantity, 100);
  assert.equal(decision.next.valuePaise, 1000000);
  assert.equal(decision.next.costPaise, 200000);
  assert.equal(decision.next.purchaseDate, "2024-06-06");
  assert.equal(decision.next.asOf, "2026-11-05");
});

test("a newer broker report takes a CAS-sourced quantity", () => {
  const plan = planMerge({
    incoming: incoming({ asOf: "2026-11-05", rows: [{ isin: isin(1),
      label: "9.00% TEST BOND 31 Dec 2026", category: "bond", quantity: 100,
      valuePaise: null, costPaise: 200000, purchaseDate: "2024-06-06" }] }),
    existing: existingAccount({
      snapshot: { source: "cas", asOf: "2026-10-31" },
      cost: { source: "motilal", asOf: "2026-10-31" },
      holdings: [holding({ quantity: 40, value_paise: 400000, cost_paise: 200000,
        purchase_date: "2024-06-06", as_of: "2026-10-31" })],
    }),
    today: "2026-11-14",
  });
  assert.equal(plan.relation, "newer");
  assert.equal(plan.summary.ask, 0, "custody sources are peers, so the newer date wins");
  assert.equal(plan.blocking, false);
  const decision = plan.decisions.find((item) => item.action === "update");
  const quantity = decision.changes.find((change) => change.field === "quantity");
  assert.equal(quantity.from, 40);
  assert.equal(quantity.to, 100);
  assert.equal(quantity.requiresConfirm, false);
  assert.equal(quantity.asOf, "2026-11-05");
  assert.equal(decision.next.asOf, "2026-11-05");
});

test("a newer broker report takes a cost-only difference without asking", () => {
  const plan = planMerge({
    incoming: incoming({ asOf: "2026-11-05", rows: [{ isin: isin(1),
      label: "9.00% TEST BOND 31 Dec 2026", category: "bond", quantity: 40,
      valuePaise: null, costPaise: 200000, purchaseDate: "2024-06-06" }] }),
    existing: existingAccount({
      snapshot: { source: "cas", asOf: "2026-10-31" },
      cost: { source: "motilal", asOf: "2026-10-31" },
      holdings: [holding({ quantity: 40, value_paise: 400000, cost_paise: 150000,
        purchase_date: "2024-01-01", as_of: "2026-10-31" })],
    }),
    today: "2026-11-14",
  });
  assert.equal(plan.summary.ask, 0);
  assert.equal(plan.blocking, false);
  const decision = plan.decisions.find((item) => item.action === "update");
  assert.equal(decision.next.quantity, 40);
  assert.equal(decision.next.valuePaise, 400000);
  assert.equal(decision.next.costPaise, 200000);
});

test("a broker report that omits a CAS bond keeps it and flags it", () => {
  const plan = planMerge({
    incoming: incoming({ asOf: "2026-11-05", rows: [] }),
    existing: existingAccount({
      snapshot: { source: "cas", asOf: "2026-10-31" },
      cost: { source: "motilal", asOf: "2026-10-31" },
      holdings: [holding({ quantity: 40, value_paise: 400000, cost_paise: 200000,
        purchase_date: "2024-06-06", as_of: "2026-10-31" })],
    }),
    today: "2026-11-14",
  });
  assert.equal(plan.absent.length, 1);
  assert.equal(plan.absent[0].action, "flag");
  assert.equal(plan.summary.flagged, 1);
  assert.equal(plan.summary.history, 0);
  const rows = applyPlan([holding({ quantity: 40, value_paise: 400000,
    cost_paise: 200000, purchase_date: "2024-06-06", as_of: "2026-10-31" })], plan);
  assert.equal(rows[0].quantity, 40);
});

test("an older CAS never adds a live row to the broker snapshot", () => {
  const plan = planMerge({
    incoming: {
      kind: "cas", label: "CAS", asOf: "2026-10-31",
      identity: { kind: "bo", value: "1200000012345678" }, categories: ["bond"],
      rows: [{ isin: other(8), label: "8.00% NEW BOND 31 Dec 2027", category: "bond",
        quantity: 5, valuePaise: 50000, costPaise: null, purchaseDate: "" }],
    },
    existing: existingAccount({
      snapshot: { source: "broker", asOf: "2026-11-05" },
      cost: { source: "motilal", asOf: "2026-11-05" },
      holdings: [holding({ quantity: 100, value_paise: 1000000, cost_paise: 200000,
        purchase_date: "2024-06-06", as_of: "2026-11-05" })],
    }),
    today: "2026-11-14",
  });
  assert.equal(plan.summary.added, 0);
  assert.equal(plan.summary.skipped, 1);
});

test("an older CAS does not put its value on a quantity it did not take", () => {
  const plan = planMerge({
    incoming: {
      kind: "cas", label: "CAS", asOf: "",
      identity: { kind: "bo", value: "1200000012345678" }, categories: ["bond"],
      rows: [{ isin: isin(1), label: "9.00% TEST BOND 31 Dec 2026", category: "bond",
        quantity: 40, valuePaise: 400000, costPaise: null, purchaseDate: "" }],
    },
    existing: existingAccount({
      snapshot: { source: "broker", asOf: "2026-11-05" },
      cost: { source: "motilal", asOf: "2026-11-05" },
      holdings: [holding({ quantity: 100, value_paise: null, value_source: "",
        cost_paise: 200000, purchase_date: "2024-06-06", as_of: "2026-11-05" })],
    }),
    today: "2026-11-14",
  });
  const decision = plan.decisions[0];
  assert.equal(decision.next.quantity, 100);
  assert.equal(decision.next.valuePaise, null);
  assert.equal(decision.next.valueSource, "");
  assert.ok(decision.flags.includes("value-quantity-mismatch"));
});

test("manual cost is never overwritten silently", () => {
  const plan = planMerge({
    incoming: incoming(),
    existing: existingAccount({
      cost: { source: "manual", asOf: "2026-10-01", manual: true },
      holdings: [holding({ cost_paise: 150000, purchase_date: "2024-01-01" })],
    }),
    today: "2026-11-14",
  });
  assert.equal(plan.summary.ask, 1);
  const decision = plan.decisions[0];
  assert.equal(decision.action, "ask");
  assert.equal(decision.changes.some((change) => change.requiresConfirm), true);
});

test("a newer manual cost wins, an older manual change asks", () => {
  const newer = planMerge({
    incoming: incoming({ manual: { asOf: "2026-11-13" } }),
    existing: existingAccount({
      cost: { source: "digifinn", asOf: "2026-11-01" },
      holdings: [holding({ cost_paise: 150000, purchase_date: "2024-01-01" })],
    }),
    today: "2026-11-14",
  });
  assert.equal(newer.summary.ask, 0);
  assert.equal(newer.decisions[0].next.costPaise, 200000);

  const older = planMerge({
    incoming: incoming({ manual: { asOf: "2026-10-01" } }),
    existing: existingAccount({
      cost: { source: "digifinn", asOf: "2026-11-01" },
      holdings: [holding({ cost_paise: 150000, purchase_date: "2024-01-01" })],
    }),
    today: "2026-11-14",
  });
  assert.equal(older.summary.ask, 1);
});

test("a CAS never replaces a manual cost without confirmation", () => {
  const newerCas = planMerge({
    incoming: {
      kind: "cas", asOf: "2026-11-13", identity: { kind: "bo", value: "IN99990001344321" },
      categories: ["bond"],
      rows: [{ isin: isin(1), category: "bond", quantity: 10, valuePaise: 120000,
        costPaise: 300000 }],
    },
    existing: existingAccount({
      identity: { source: "manual", asOf: "2026-09-01" },
      snapshot: { source: "manual", asOf: "2026-09-01" },
      cost: { source: "manual", asOf: "2026-09-01", manual: true },
      holdings: [holding({ cost_paise: 150000, purchase_date: "2024-01-01",
        as_of: "2026-09-01" })],
    }),
    today: "2026-11-14",
  });
  assert.equal(newerCas.summary.ask, 1);

  const olderCas = planMerge({
    incoming: {
      kind: "cas", asOf: "2026-08-01", identity: { kind: "bo", value: "IN99990001344321" },
      categories: ["bond"],
      rows: [{ isin: isin(1), category: "bond", quantity: 10, valuePaise: 120000,
        costPaise: null }],
    },
    existing: existingAccount({
      identity: { source: "manual", asOf: "2026-11-13" },
      snapshot: { source: "manual", asOf: "2026-11-13" },
      cost: { source: "manual", asOf: "2026-11-13", manual: true },
      holdings: [holding({ cost_paise: 150000, purchase_date: "2024-01-01",
        as_of: "2026-11-13" })],
    }),
    today: "2026-11-14",
  });
  assert.equal(olderCas.identityOnly, true);
  assert.equal(olderCas.decisions[0].next.costPaise, 150000);
});

test("equal dates ask instead of picking a winner", () => {
  const plan = planMerge({
    incoming: incoming({ asOf: "2026-11-12", rows: [{ isin: isin(1), category: "bond",
      quantity: 12, valuePaise: null, costPaise: 250000, purchaseDate: "2024-06-06" }] }),
    existing: existingAccount({
      snapshot: { source: "broker", asOf: "2026-11-12" },
      holdings: [holding({ quantity: 10, as_of: "2026-11-12" })],
    }),
    today: "2026-11-14",
  });
  assert.equal(plan.sameDate, true);
  assert.equal(plan.summary.ask, 1);
  assert.equal(plan.decisions[0].action, "ask");
  assert.match(plan.warnings.join(" "), /same date/i);
});

test("an accepted same-date cost conflict writes the file's cost and purchase date", () => {
  const row = holding({ quantity: 10, cost_paise: 150000,
    purchase_date: "2024-01-01", as_of: "2026-11-12" });
  const plan = planMerge({
    incoming: incoming({ asOf: "2026-11-12", rows: [{ isin: isin(1),
      label: "9.00% TEST BOND 31 Dec 2026", category: "bond", quantity: 10,
      valuePaise: null, costPaise: 200000, purchaseDate: "2024-06-06" }] }),
    existing: existingAccount({
      snapshot: { source: "broker", asOf: "2026-11-12" },
      cost: { source: "motilal", asOf: "2026-11-12" },
      holdings: [row],
    }),
    today: "2026-11-14",
  });
  assert.equal(plan.summary.ask, 1);
  const decision = plan.decisions[0];
  assert.equal(decision.action, "ask");
  assert.equal(decision.next.costPaise, 200000, "the accepted plan carries the file's cost");
  assert.equal(decision.next.purchaseDate, "2024-06-06");
  const written = mergeRowsFromPlan([row], plan,
    { family: "motilal", label: "Motilal", asOf: "2026-11-12" }, true);
  assert.equal(written[0].cost_paise, 200000);
  assert.equal(written[0].purchase_date, "2024-06-06");
});

test("the preview and the CAS writer keep the same cost when a quantity moves without one", () => {
  const row = holding({ quantity: 10, cost_paise: 100000, as_of: "2026-11-01" });
  const parsed = { asOf: "2026-11-01", transactions: [], holdings: [{ isin: isin(1),
    label: "9.00% TEST BOND 31 Dec 2026", kind: "bond", quantity: 12,
    valuePaise: 120000, costPaise: null }] };
  const write = casReplacePlan({ parsed, existing: [row], holdings: parsed.holdings,
    asOf: "2026-11-01" });
  const preview = planMerge({
    incoming: { kind: "cas", label: "CAS", asOf: "2026-11-01",
      identity: { kind: "bo", value: "IN99990001344321" }, categories: ["bond"],
      rows: [{ isin: isin(1), label: "9.00% TEST BOND 31 Dec 2026", category: "bond",
        quantity: 12, valuePaise: 120000, costPaise: null }] },
    existing: existingAccount({
      snapshot: { source: "cas", asOf: "2026-11-01" },
      identity: { source: "cas", asOf: "2026-11-01", value: "IN99990001344321" },
      holdings: [row],
    }),
    today: "2026-11-15",
  });
  const decision = preview.decisions.find((item) => item.isin === isin(1));
  assert.equal(write.rows[0].cost_paise, 100000);
  assert.equal(decision.next.costPaise, 100000);
  assert.equal(decision.next.quantity, 12);
  assert.match(preview.warnings.join(" "), /last known cost is kept/i);
});

test("an undated report fills an empty cost but cannot overwrite dated quantities", () => {
  const plan = planMerge({
    incoming: incoming({ asOf: "", rows: [{ isin: isin(1), category: "bond",
      quantity: 12, valuePaise: 200000, costPaise: 300000, purchaseDate: "2024-06-06" },
      { isin: other(9), category: "bond", quantity: 1, costPaise: 10000 }] }),
    existing: existingAccount(),
    today: "2026-11-14",
  });
  assert.equal(plan.summary.added, 0);
  assert.equal(plan.summary.skipped, 1);
  const decision = plan.decisions.find((item) => item.action === "update");
  assert.equal(decision.next.quantity, 10);
  assert.equal(decision.next.valuePaise, 100000);
  assert.equal(decision.next.costPaise, 300000);
  assert.match(plan.warnings.join(" "), /no date/i);
});

test("a future date is flagged and changes nothing", () => {
  const plan = planMerge({
    incoming: incoming({ asOf: "2027-01-01" }),
    existing: existingAccount(),
    today: "2026-11-14",
  });
  assert.equal(plan.summary.updated, 0);
  assert.equal(plan.summary.kept, 1);
  assert.equal(plan.blocking, true);
  assert.match(plan.warnings.join(" "), /future/i);
});

test("rows absent from a newer report are flagged, matured bonds become history", () => {
  const plan = planMerge({
    incoming: incoming({ rows: [{ isin: isin(1), category: "bond", quantity: 10,
      valuePaise: null, costPaise: 200000, purchaseDate: "2024-06-06" }] }),
    existing: existingAccount({
      holdings: [
        holding({ security_id: isin(1), as_of: "2026-09-30" }),
        holding({ security_id: isin(2), label: "8.00% LIVE BOND 31 Dec 2027",
          value_paise: 50000, as_of: "2026-09-30" }),
        holding({ security_id: isin(3), label: "7.00% MATURE BOND 31 Aug 2026",
          value_paise: 50000, as_of: "2026-09-30" }),
      ],
    }),
    today: "2026-11-14",
  });
  assert.equal(plan.summary.history, 1);
  assert.equal(plan.summary.added, 0);
  assert.equal(plan.absent.length, 1);
  assert.equal(plan.absent[0].isin, isin(2));
  const history = plan.decisions.find((decision) => decision.action === "history");
  assert.equal(history.isin, isin(3));
  assert.equal(history.next.quantity, 0);
  assert.equal(history.next.valuePaise, 0);
});

test("a manual-only row stays and is never treated as missing", () => {
  const plan = planMerge({
    incoming: incoming({ rows: [] }),
    existing: existingAccount({
      holdings: [holding({ security_id: isin(7), source: "manual", label: "Manual bond" })],
    }),
    today: "2026-11-14",
  });
  assert.equal(plan.summary.manualOnly, 1);
  assert.equal(plan.absent[0].action, "manual");
  assert.equal(plan.decisions.length, 0);
});

test("two hand-entered lots with one ISIN are left alone, never collapsed", () => {
  const first = holding({ source: "manual", quantity: 8, cost_paise: 200000 });
  const second = holding({ source: "manual", quantity: 2, cost_paise: 50000,
    purchase_date: "2025-01-01" });
  const plan = planMerge({
    incoming: incoming(),
    existing: existingAccount({ holdings: [first, second] }),
    today: "2026-11-14",
  });
  assert.equal(plan.summary.added, 0);
  assert.equal(plan.summary.updated, 0);
  assert.equal(plan.summary.ask, 0);
  assert.equal(plan.summary.skipped, 1);
  assert.match(plan.warnings.join(" "), /2 rows entered by hand/);
  const decision = plan.decisions.find((item) => item.flags.includes("manual-multi-lot"));
  assert.ok(decision, "the file's row is skipped, not merged");
  assert.equal(decision.action, "skip");
  const rows = mergeRowsFromPlan([first, second], plan,
    { family: "motilal", label: "Motilal", asOf: "2026-11-12" }, true);
  assert.equal(rows.length, 0, "neither lot is written by this file");
});

test("a broker file asks before it overwrites a hand-entered holding", () => {
  const manual = holding({ source: "manual", quantity: 8, cost_paise: 150000,
    value_paise: 700000, purchase_date: "2024-01-01", as_of: "2026-01-01" });
  const plan = planMerge({
    incoming: incoming({ rows: [{ isin: isin(1),
      label: "9.00% TEST BOND 31 Dec 2026", category: "bond", quantity: 10,
      valuePaise: 1200000, costPaise: 200000, purchaseDate: "2024-06-06" }] }),
    existing: existingAccount({ holdings: [manual] }),
    today: "2026-11-14",
  });
  assert.equal(plan.summary.ask, 1);
  const decision = plan.decisions.find((item) => item.action === "ask");
  for (const field of ["quantity", "value", "cost"]) {
    const change = decision.changes.find((item) => item.field === field);
    assert.equal(change.requiresConfirm, true, `${field} needs confirmation`);
  }
  assert.equal(decision.next.adoptedAt, "2026-11-12");
  const source = { family: "motilal", label: "Motilal", asOf: "2026-11-12" };
  assert.equal(mergeRowsFromPlan([manual], plan, source, false).length, 0,
    "declined: the store keeps the hand-entered row");
  const written = mergeRowsFromPlan([manual], plan, source, true);
  assert.equal(written.length, 1);
  assert.equal(written[0].quantity, 10);
  assert.equal(written[0].value_paise, 1200000);
  assert.equal(written[0].cost_paise, 200000);
  assert.equal(written[0].source, "manual");
  assert.equal(written[0].adopted_at, "2026-11-12");
});

test("a newer file's rating reaches a matched row and asks before a hand-entered one changes", () => {
  const manual = holding({ id: 21, source: "manual", rating: "AA", quantity: 8,
    cost_paise: 150000, value_paise: 700000, purchase_date: "2024-01-01",
    as_of: "2026-01-01", adopted_at: "" });
  const plan = planMerge({
    incoming: incoming({ rows: [{ isin: isin(1),
      label: "9.00% TEST BOND 31 Dec 2026", category: "bond", quantity: 8,
      valuePaise: 700000, costPaise: 150000, purchaseDate: "2024-01-01",
      rating: "AAA" }] }),
    existing: existingAccount({ holdings: [manual] }),
    today: "2026-11-14",
  });
  assert.equal(plan.summary.ask, 1);
  const decision = plan.decisions.find((item) => item.action === "ask");
  assert.ok(decision.changes.some((change) => change.field === "rating"
    && change.from === "AA" && change.to === "AAA" && change.requiresConfirm),
  "the rating change is in the ask");
  const source = { family: "motilal", label: "Motilal", asOf: "2026-11-12" };
  assert.equal(mergeRowsFromPlan([manual], plan, source, false).length, 0,
    "declined writes nothing, so the stored AA stays");
  assert.equal(manual.rating, "AA");
  const written = mergeRowsFromPlan([manual], plan, source, true);
  assert.equal(written[0].rating, "AAA");
  assert.equal(written[0].source, "manual");
  assert.equal(written[0].adopted_at, "2026-11-12");
});

test("a plain holdings file previews a kept hand-entered row but does not write it", () => {
  const manual = holding({ id: 31, source: "manual", security_id: isin(1),
    label: "9.00% TEST BOND 31 Dec 2026", quantity: 8, cost_paise: 150000,
    value_paise: 700000, as_of: "2026-01-01", adopted_at: "" });
  const account = { id: "bonds-preview", label: "Bonds", category: "bonds",
    meta: meta({ holdings_source: "import", holdings_as_of: "2026-01-01" }) };
  const out = mergeHoldingsFile({ account, holdings: [manual], rows: [
    { security_id: isin(2), label: "8.00% NEW BOND", category: "bond",
      quantity: 4, cost_paise: 40000, value_paise: 40000 },
  ], file: "holdings.xlsx", asOf: "2026-11-12" });
  assert.equal(out.plan.summary.ask, 0);
  assert.equal(out.rows.some((row) => row.security_id === isin(1)), false,
    "the write set leaves the kept row to the store");
  assert.equal(out.preview.some((row) => row.security_id === isin(1)), true,
    "the preview shows the row that stays");
});

test("a file that does not name a hand-entered row never touches it", () => {
  const manual = holding({ source: "manual", quantity: 8, cost_paise: 150000,
    as_of: "2026-01-01" });
  const plan = planMerge({
    incoming: incoming({ rows: [{ isin: isin(2), label: "8.00% OTHER BOND",
      category: "bond", quantity: 5, valuePaise: 500000, costPaise: 0,
      purchaseDate: "2024-02-02" }] }),
    existing: existingAccount({ holdings: [manual] }),
    today: "2026-11-14",
  });
  assert.equal(plan.absent[0].action, "manual");
  assert.equal(plan.absent[0].isin, isin(1));
  const written = mergeRowsFromPlan([manual], plan,
    { family: "motilal", label: "Motilal", asOf: "2026-11-12" }, false);
  assert.deepEqual(written.map((row) => row.security_id), [isin(2)]);
  assert.equal(planNetChange([manual], written).removed, 0,
    "the store preserves the manual row, so it is not a removal");
});

test("a hand-entered cost conflict asks once, then acceptance writes it", () => {
  const manual = holding({ source: "manual", quantity: 10, cost_paise: 150000,
    purchase_date: "2024-01-01", as_of: "2026-01-01" });
  const plan = planMerge({
    incoming: incoming({ rows: [{ isin: isin(1),
      label: "9.00% TEST BOND 31 Dec 2026", category: "bond", quantity: 10,
      valuePaise: null, costPaise: 200000, purchaseDate: "2024-06-06" }] }),
    existing: existingAccount({ holdings: [manual] }),
    today: "2026-11-14",
  });
  assert.equal(plan.summary.ask, 1);
  const decision = plan.decisions[0];
  assert.equal(decision.next.costPaise, 200000);
  assert.equal(decision.next.purchaseDate, "2024-06-06");
  const source = { family: "motilal", label: "Motilal", asOf: "2026-11-12" };
  assert.equal(mergeRowsFromPlan([manual], plan, source, false).length, 0);
  const written = mergeRowsFromPlan([manual], plan, source, true);
  assert.equal(written[0].cost_paise, 200000);
  assert.equal(written[0].purchase_date, "2024-06-06");
  assert.equal(written[0].source, "manual");
  assert.equal(written[0].adopted_at, "2026-11-12");
});

test("a newer file updates an adopted hand-entered row without asking again", () => {
  const manual = holding({ source: "manual", quantity: 10, cost_paise: 200000,
    value_paise: 1200000, purchase_date: "2024-06-06", as_of: "2026-11-12",
    adopted_at: "2026-11-12" });
  const plan = planMerge({
    incoming: incoming({ asOf: "2026-11-20", rows: [{ isin: isin(1),
      label: "9.00% TEST BOND 31 Dec 2026", category: "bond", quantity: 12,
      valuePaise: 1400000, costPaise: null, purchaseDate: "2024-06-06" }] }),
    existing: existingAccount({
      snapshot: { source: "motilal", asOf: "2026-11-12" },
      holdings: [manual],
    }),
    today: "2026-11-21",
  });
  assert.equal(plan.summary.ask, 0);
  const written = mergeRowsFromPlan([manual], plan,
    { family: "motilal", label: "Motilal", asOf: "2026-11-20" }, false);
  assert.equal(written.length, 1);
  assert.equal(written[0].quantity, 12);
  assert.equal(written[0].value_paise, 1400000);
  assert.equal(written[0].source, "manual");
  assert.equal(written[0].adopted_at, "2026-11-12");
});

test("filling an empty value does not adopt a hand-entered row", () => {
  const manual = holding({ source: "manual", quantity: 10, cost_paise: 150000,
    value_paise: null, purchase_date: "2024-01-01", as_of: "2026-01-01" });
  const plan = planMerge({
    incoming: incoming({ rows: [{ isin: isin(1),
      label: "9.00% TEST BOND 31 Dec 2026", category: "bond", quantity: 10,
      valuePaise: 1200000, costPaise: 150000, purchaseDate: "2024-01-01" }] }),
    existing: existingAccount({ holdings: [manual] }),
    today: "2026-11-14",
  });
  assert.equal(plan.summary.ask, 0);
  const written = mergeRowsFromPlan([manual], plan,
    { family: "motilal", label: "Motilal", asOf: "2026-11-12" }, false);
  assert.equal(written[0].value_paise, 1200000);
  assert.equal(written[0].source, "manual");
  assert.equal(written[0].adopted_at, "");
});

test("a broker-only account is created from a file with no CAS identity", () => {
  const plan = planMerge({
    incoming: incoming({ identity: { kind: "ucid", value: "9990001" } }),
    existing: { identity: { source: "", asOf: "" }, snapshot: { source: "", asOf: "" },
      cost: { source: "", asOf: "" }, holdings: [] },
    today: "2026-11-14",
  });
  assert.equal(plan.identityChange.action, "attach");
  assert.equal(plan.summary.added, 1);
  assert.equal(plan.summary.ask, 0);
  assert.equal(plan.decisions[0].next.costPaise, 200000);
});

test("the 17-row Motilal report adds one new bond, matches 16 and keeps 4 matured", () => {
  const existingRows = [
    ...Array.from({ length: 16 }, (_, i) => holding({ security_id: other(i + 1),
      as_of: "2026-09-30" })),
    ...Array.from({ length: 4 }, (_, i) => holding({ security_id: other(i + 20),
      label: `7.00% MATURED ${i + 1} 31 Aug 2026`, as_of: "2026-09-30" })),
  ];
  const rows = Array.from({ length: 17 }, (_, i) => ({
    isin: other(i + 1), label: "9.00% BOND 31 Dec 2027", category: "bond",
    quantity: 10, costPaise: 200000, purchaseDate: "2024-06-06",
  }));
  const plan = planMerge({
    incoming: incoming({ rows, asOf: "2026-11-12" }),
    existing: existingAccount({
      snapshot: { source: "cas", asOf: "2026-09-30" },
      holdings: existingRows,
    }),
    today: "2026-11-14",
  });
  assert.equal(plan.summary.added, 1);
  assert.equal(plan.summary.updated, 16);
  assert.equal(plan.summary.history, 4);
  assert.equal(plan.summary.flagged, 0);
});

test("importing the same two dated files in either order converges on one row", () => {
  const cas = {
    kind: "cas", label: "CAS", asOf: "2026-09-30",
    identity: { kind: "bo", value: "IN99990001344321" }, categories: ["bond"],
    rows: [{ isin: isin(1), label: "9.00% TEST BOND 31 Dec 2026", category: "bond",
      quantity: 10, valuePaise: 100000, costPaise: null, purchaseDate: "" }],
  };
  const broker = incoming({ asOf: "2026-11-12", identity: { kind: "ucid", value: "9990001" } });
  const empty = { identity: { source: "", asOf: "" }, snapshot: { source: "", asOf: "" },
    cost: { source: "", asOf: "" }, holdings: [] };

  const casFirst = planMerge({ incoming: cas, existing: empty, today: "2026-11-14" });
  let rows = applyPlan([], casFirst);
  const brokerSecond = planMerge({
    incoming: broker,
    existing: { ...empty, snapshot: { source: "cas", asOf: "2026-09-30" },
      identity: { source: "cas", asOf: "2026-09-30" }, holdings: rows },
    today: "2026-11-14",
  });
  rows = applyPlan(rows, brokerSecond);

  const brokerFirst = planMerge({ incoming: broker, existing: empty, today: "2026-11-14" });
  let otherRows = applyPlan([], brokerFirst);
  const casSecond = planMerge({
    incoming: cas,
    existing: { ...empty, snapshot: { source: "motilal", asOf: "2026-11-12" },
      identity: { source: "broker", asOf: "2026-11-12" },
      cost: { source: "motilal", asOf: "2026-11-12" }, holdings: otherRows },
    today: "2026-11-14",
  });
  otherRows = applyPlan(otherRows, casSecond);

  const pick = (list) => {
    const row = list.find((item) => String(item.security_id || item.isin).toUpperCase() === isin(1));
    return { quantity: row.quantity, valuePaise: row.valuePaise, costPaise: row.costPaise,
      purchaseDate: row.purchaseDate };
  };
  assert.deepEqual(pick(rows), pick(otherRows));
  assert.deepEqual(pick(rows), { quantity: 10, valuePaise: 100000, costPaise: 200000,
    purchaseDate: "2024-06-06" });
});

test("a newer broker quantity survives an older CAS imported second", () => {
  const broker = incoming({
    asOf: "2026-11-20",
    rows: [{ isin: isin(1), label: "9.00% TEST BOND 31 Dec 2028", category: "bond",
      quantity: 10, valuePaise: 970000, costPaise: 200000, purchaseDate: "2024-06-06" }],
  });
  const cas = {
    kind: "cas", label: "NSDL CAS", asOf: "2026-09-30",
    identity: { kind: "bo", value: "IN99990001344321" }, categories: ["bond"],
    rows: [{ isin: isin(1), label: "9.00% TEST BOND 31 Dec 2028", kind: "bond",
      category: "bond", quantity: 14, valuePaise: 1400000, costPaise: null,
      purchaseDate: "" }],
  };
  const empty = { identity: { source: "", asOf: "" }, snapshot: { source: "", asOf: "" },
    cost: { source: "", asOf: "" }, holdings: [] };

  const brokerFirst = planMerge({ incoming: broker, existing: empty, today: "2026-11-21" });
  let rows = mergeRowsFromPlan([], brokerFirst, { family: "icici", asOf: "2026-11-20" }, true);
  const casSecond = planMerge({
    incoming: cas,
    existing: { ...empty, snapshot: { source: "icici", asOf: "2026-11-20" },
      identity: { source: "broker", asOf: "2026-11-20" },
      cost: { source: "icici", asOf: "2026-11-20" }, holdings: rows },
    today: "2026-11-21",
  });
  assert.equal(casSecond.identityOnly, true);
  assert.equal(casSecond.summary.added + casSecond.summary.updated, 0);
  rows = mergeRowsFromPlan(rows, casSecond, { family: "cas", asOf: "2026-09-30" }, true);
  assert.equal(rows[0].quantity, 10, "the older CAS did not take the broker's units");
  assert.equal(rows[0].value_paise, 970000, "the older CAS did not take the broker's value");
  assert.equal(rows[0].as_of, "2026-11-20", "the row keeps the newer snapshot date");

  const casFirst = planMerge({ incoming: cas, existing: empty, today: "2026-11-21" });
  let otherRows = mergeRowsFromPlan([], casFirst, { family: "cas", asOf: "2026-09-30" }, true);
  const brokerSecond = planMerge({
    incoming: broker,
    existing: { ...empty, snapshot: { source: "cas", asOf: "2026-09-30" },
      identity: { source: "cas", asOf: "2026-09-30" }, cost: { source: "", asOf: "" },
      holdings: otherRows },
    today: "2026-11-21",
  });
  assert.equal(brokerSecond.summary.ask, 0, "the newer broker takes the CAS quantity");
  assert.equal(brokerSecond.blocking, false);
  otherRows = mergeRowsFromPlan(otherRows, brokerSecond,
    { family: "icici", asOf: "2026-11-20" }, true);
  assert.equal(otherRows[0].quantity, 10);
  assert.equal(otherRows[0].as_of, "2026-11-20");
});

test("a one-unit quantity change is a holding change, not money rounding", () => {
  const plan = planMerge({
    incoming: incoming({ asOf: "2026-11-12", rows: [{ isin: isin(1),
      label: "9.00% TEST BOND 31 Dec 2026", category: "bond", quantity: 9,
      valuePaise: 100000, costPaise: 200000, purchaseDate: "2024-06-06" }] }),
    existing: existingAccount({
      snapshot: { source: "broker", asOf: "2026-09-30" },
      holdings: [holding({ quantity: 10 })],
    }),
    today: "2026-11-14",
  });
  assert.equal(plan.summary.updated, 1);
  assert.equal(plan.decisions[0].next.quantity, 9);
  assert.equal(plan.decisions[0].changes.some((change) => change.field === "quantity"), true);
});

test("an identical re-import of the broker's own key changes nothing", () => {
  const row = { security_id: isin(1), label: "9.00% TEST BOND 31 Dec 2026",
    category: "bond", quantity: 10, cost_paise: 200000, purchase_date: "2024-06-06",
    value_paise: 100000, as_of: "2026-11-12", source: "motilal" };
  const cases = [
    { family: "motilal", source: "motilal", key: "9990001", kind: "ucid",
      meta: { ucid: "9990001" } },
    { family: "zerodha", source: "zerodha", key: "AB1234", kind: "client",
      meta: { client_id: "AB1234" } },
  ];
  for (const item of cases) {
    const account = { id: `${item.family}-account`, label: "Demat", category: "demat",
      subtype: "equity", number: "", meta: JSON.stringify({ broker_only: "1",
        identity_source: item.source, identity_as_of: "2026-11-12",
        holdings_source: item.source, holdings_as_of: "2026-11-12",
        cost_source: item.family, cost_as_of: "2026-11-12", ...item.meta }) };
    const existing = { ...accountFieldState(account, [row]), holdings: [row] };
    const plan = planMerge({
      incoming: incoming({ kind: item.family, asOf: "2026-11-12",
        identity: { kind: item.kind, value: item.key } }),
      existing,
      today: "2026-11-15",
    });
    assert.equal(plan.identityChange, null, item.family);
    assert.equal(plan.summary.added + plan.summary.updated + plan.summary.history, 0,
      item.family);
  }
});

test("a bond re-import does not turn a label date into a new stored fact", () => {
  const row = { security_id: isin(1), label: "9.00% TEST BOND 31 Dec 2028",
    category: "bond", quantity: 10, cost_paise: 200000, purchase_date: "2024-06-06",
    value_paise: 100000, as_of: "2026-11-05", source: "motilal" };
  const account = { id: "demat-1", label: "Demat", category: "demat", subtype: "equity",
    number: "IN99990001344321", meta: JSON.stringify({ broker_only: "1",
      identity_source: "motilal", identity_as_of: "2026-11-05",
      holdings_source: "motilal", holdings_as_of: "2026-11-05",
      cost_source: "motilal", cost_as_of: "2026-11-05", ucid: "TEST0001" }) };
  const plan = planMerge({
    incoming: incoming({ asOf: "2026-11-05", rows: [{ isin: isin(1),
      label: "9.00% TEST BOND 31 Dec 2028", category: "bond", quantity: 10,
      valuePaise: null, costPaise: 200000, purchaseDate: "2024-06-06" }] }),
    existing: { ...accountFieldState(account, [row]), holdings: [row] },
    today: "2026-11-15",
  });
  assert.equal(plan.summary.added + plan.summary.updated + plan.summary.history, 0);
  assert.equal(plan.summary.kept, 1);
  assert.equal(plan.summary.ask, 0);
});

test("a report stores its coupon and maturity with the report as the source", () => {
  const existing = holding({ coupon_pct: 8, coupon_source: "SMEST",
    coupon_as_of: "2026-10-01", maturity: "2029-10-07", maturity_source: "SMEST",
    maturity_as_of: "2026-10-01" });
  const report = "Motilal Oswal holdings report";
  const plan = planMerge({
    incoming: incoming({ asOf: "2026-11-12", rows: [{ isin: isin(1),
      label: "9.25% TEST BOND 07 Oct 2029", category: "bond", quantity: 10,
      valuePaise: null, costPaise: 200000, purchaseDate: "2024-06-06",
      couponPct: 9.25, maturity: "2029-10-07" }] }),
    existing: existingAccount({
      snapshot: { source: "motilal", asOf: "2026-11-05" },
      cost: { source: "motilal", asOf: "2026-11-05" },
      holdings: [existing],
    }),
    today: "2026-11-14",
  });
  assert.equal(plan.summary.updated, 1);
  const decision = plan.decisions.find((item) => item.action === "update");
  assert.equal(decision.next.couponPct, 9.25);
  assert.equal(decision.next.couponSource, report);
  assert.equal(decision.next.couponAsOf, "2026-11-12");
  assert.equal(decision.next.maturitySource, report,
    "a report outranks a lookup even when the value agrees");

  const rows = mergeRowsFromPlan([existing], plan,
    { family: "motilal", label: report, asOf: "2026-11-12" });
  assert.equal(rows[0].coupon_pct, 9.25);
  assert.equal(rows[0].coupon_source, report);
  assert.equal(rows[0].coupon_as_of, "2026-11-12");
  assert.equal(rows[0].maturity, "2029-10-07");
  assert.equal(rows[0].maturity_source, report);
});

test("a report asks before replacing a term the person entered", () => {
  const manual = holding({ coupon_pct: 8, coupon_source: "Manual",
    coupon_as_of: "2026-10-01", maturity: "2029-10-07", maturity_source: "Manual",
    maturity_as_of: "2026-10-01" });
  const plan = planMerge({
    incoming: incoming({ asOf: "2026-11-12", rows: [{ isin: isin(1),
      label: "9.25% TEST BOND 07 Oct 2029", category: "bond", quantity: 10,
      valuePaise: null, costPaise: 200000, purchaseDate: "2024-06-06",
      couponPct: 9.25, maturity: "2029-10-07" }] }),
    existing: existingAccount({
      cost: { source: "motilal", asOf: "2026-11-05", manual: true },
      holdings: [manual],
    }),
    today: "2026-11-14",
  });
  const ask = plan.decisions.find((item) => item.action === "ask");
  assert.ok(ask, "the difference is a question");
  assert.ok(ask.changes.some((change) => change.field === "couponPct"
    && change.requiresConfirm), "the coupon move needs confirmation");
  const kept = mergeRowsFromPlan([manual], plan,
    { family: "motilal", label: "Motilal Oswal holdings report", asOf: "2026-11-12" },
    false);
  assert.equal(kept[0].coupon_pct, 8);
  assert.equal(kept[0].coupon_source, "Manual");
});

test("a genuine alias still reports the stored key and the incoming key", () => {
  const row = { security_id: isin(1), label: "9.00% TEST BOND 31 Dec 2026",
    category: "bond", quantity: 10, cost_paise: 200000, purchase_date: "2024-06-06",
    value_paise: 100000, as_of: "2026-11-12", source: "motilal" };
  const account = { id: "motilal-account", label: "Demat", category: "demat",
    subtype: "equity", number: "", meta: JSON.stringify({ broker_only: "1",
      identity_source: "motilal", identity_as_of: "2026-11-12",
      holdings_source: "motilal", holdings_as_of: "2026-11-12",
      cost_source: "motilal", cost_as_of: "2026-11-12", ucid: "9990001" }) };
  const existing = { ...accountFieldState(account, [row]), holdings: [row] };
  const plan = planMerge({
    incoming: incoming({ kind: "motilal", asOf: "2026-11-12",
      identity: { kind: "ucid", value: "9990002" } }),
    existing,
    today: "2026-11-15",
  });
  assert.equal(plan.identityChange.action, "alias");
  assert.equal(plan.identityChange.value, "9990002");
  assert.equal(plan.identityChange.from, "9990001");
});

test("the account field state names the source and date of each group", () => {
  const account = { number: "IN99990001344321", meta: JSON.stringify({
    holdings_source: "cas", holdings_as_of: "2026-10-31",
    broker_source: "motilal", cost_source: "Motilal Oswal Portfolio Holding Summary",
    cost_as_of: "2026-11-12", identity_source: "cas", identity_as_of: "2026-10-31",
  }) };
  const state = accountFieldState(account, []);
  assert.deepEqual(state.identity, { source: "cas", asOf: "2026-10-31",
    value: "IN99990001344321" });
  assert.deepEqual(state.snapshot, { source: "cas", asOf: "2026-10-31" });
  assert.equal(state.cost.asOf, "2026-11-12");
  assert.equal(state.cost.manual, false);
});

test("a broker-only account has no CAS to reconcile against", () => {
  const account = normalizeAccount({ id: "broker", label: "Demat · Motilal Oswal · 9990001",
    category: "demat", number: "", meta: JSON.stringify({ broker_only: "1",
      ucid: "9990001" }) });
  assert.equal(account.brokerOnly, true);
  assert.equal(account.ucid, "9990001");
  assert.equal(account.boId, "");
});

// --- one plan per resolved account ------------------------------------------

const resolvedBundle = (key, family, accounts, over = {}) => ({
  key, family, accounts, ...over,
});
const DEMAT_BO = "IN99990001344321";
const FOLIO = "91062983856";

test("a CAS and two broker files for one demat become one plan", () => {
  const plans = groupResolvedPlans([
    resolvedBundle("cas:cas", "cas", ["demat-1"]),
    resolvedBundle("motilal:9990001", "motilal", ["demat-1"]),
    resolvedBundle("zerodha:TEST500", "zerodha", ["demat-1"]),
  ]);
  assert.equal(plans.length, 1);
  assert.deepEqual(plans[0].members,
    ["cas:cas", "motilal:9990001", "zerodha:TEST500"]);
  assert.deepEqual(plans[0].accounts, ["demat-1"]);
  assert.equal(plans[0].family, "cas");
});

test("files that resolve to different accounts stay separate plans", () => {
  const plans = groupResolvedPlans([
    resolvedBundle("cas:cas", "cas", ["demat-1"]),
    resolvedBundle("motilal:9990001", "motilal", ["demat-2"]),
  ]);
  assert.deepEqual(plans.map((plan) => plan.key), ["cas:cas", "motilal:9990001"]);
  assert.deepEqual(plans.map((plan) => plan.accounts), [["demat-1"], ["demat-2"]]);
});

test("an unresolved file keeps its own plan and is never attached to a guess", () => {
  const plans = groupResolvedPlans([
    resolvedBundle("cas:cas", "cas", ["demat-1"]),
    resolvedBundle("motilal:9990001", "motilal", []),
    resolvedBundle("zerodha:TEST500", "zerodha", []),
  ]);
  assert.equal(plans.length, 3);
  assert.deepEqual(plans[1].accounts, []);
  assert.deepEqual(plans[2].accounts, []);
  assert.notEqual(plans[1].key, plans[2].key);
});

test("a CAS folio stays a distinct account in the plan, not a broker's home", () => {
  const plans = groupResolvedPlans([
    resolvedBundle("cas:cas", "cas", ["demat-1", `mf:${FOLIO}`]),
    resolvedBundle("motilal:9990001", "motilal", ["demat-1"]),
  ]);
  assert.equal(plans.length, 1);
  assert.deepEqual(plans[0].accounts, ["demat-1", `mf:${FOLIO}`]);
  // The broker claims the demat only; the folio account is untouched by it.
  assert.deepEqual(plans[0].members, ["cas:cas", "motilal:9990001"]);
});

test("a file that would join two unrelated plans does not merge them", () => {
  const plans = groupResolvedPlans([
    resolvedBundle("cas:a", "cas", ["demat-1"]),
    resolvedBundle("cas:b", "cas", ["demat-2"]),
    resolvedBundle("odd", "motilal", ["demat-1", "demat-2"]),
  ]);
  assert.equal(plans.length, 3);
  assert.deepEqual(plans[0].accounts, ["demat-1"]);
  assert.deepEqual(plans[1].accounts, ["demat-2"]);
  assert.deepEqual(plans[2].accounts, ["demat-1", "demat-2"]);
});

test("an empty set has no plans, and plan order follows the file order", () => {
  assert.deepEqual(groupResolvedPlans([]), []);
  const plans = groupResolvedPlans([
    resolvedBundle("first", "motilal", []),
    resolvedBundle("second", "zerodha", ["demat-1"]),
    resolvedBundle("third", "digifinn", ["demat-1"]),
  ]);
  assert.deepEqual(plans.map((plan) => plan.key), ["first", "second"]);
  assert.deepEqual(plans[1].members, ["second", "third"]);
});

// --- planning one account's files in order ---------------------------------

const planAccount = (over = {}) => ({
  id: "demat-1", label: "Demat · Test · …4321", category: "demat", subtype: "equity",
  number: DEMAT_BO, meta: JSON.stringify({ ucid: "TEST0001" }), ...over,
});

const casContribution = (over = {}) => ({
  key: "cas", family: "cas", label: "CDSL CAS", asOf: "2026-11-14",
  accountKey: DEMAT_BO, identity: { kind: "bo", value: DEMAT_BO },
  rows: [{ isin: isin(1), label: "9.00% TEST BOND 31 Dec 2026", category: "bond",
    quantity: 10, valuePaise: 100000, costPaise: null }],
  ...over,
});

const brokerContribution = (over = {}) => ({
  key: "motilal", family: "motilal", label: "Motilal Oswal holdings report",
  asOf: "2026-11-12", accountKey: "TEST0001",
  identity: { kind: "ucid", value: "TEST0001" }, attributed: true,
  rows: [{ isin: isin(1), label: "9.00% TEST BOND 31 Dec 2026", category: "bond",
    quantity: 10, valuePaise: null, costPaise: 200000, purchaseDate: "2024-06-06" }],
  ...over,
});

test("the second file in a plan is planned against the first file's result", () => {
  const composed = planImportChains({
    chains: [{ accountId: "demat-1", account: planAccount(), holdings: [],
      contributions: [casContribution(), brokerContribution()] }],
    today: "2026-11-15",
  });
  assert.equal(composed.chains.length, 1);
  const [cas, broker] = composed.chains[0].receipts;
  assert.equal(cas.plan.summary.added, 1);
  assert.equal(broker.plan.summary.added, 0, "the broker does not add a second row");
  assert.equal(broker.plan.summary.updated, 1);
  const cost = broker.plan.decisions[0].changes.find((change) => change.field === "cost");
  assert.equal(cost.to, 200000);
  const final = composed.chains[0].rows.find((row) => row.security_id === isin(1));
  assert.equal(final.quantity, 10);
  assert.equal(final.value_paise, 100000);
  assert.equal(final.cost_paise, 200000);
  assert.equal(final.purchase_date, "2024-06-06");
});

test("a stale broker beside a newer CAS in one plan fills cost without a question", () => {
  const account = planAccount({ meta: JSON.stringify({
    ucid: "TEST0001", holdings_source: "broker", holdings_as_of: "2026-11-12",
    cost_source: "motilal", cost_as_of: "2026-10-01",
  }) });
  const holdings = [{ security_id: isin(1), label: "9.00% TEST BOND 31 Dec 2026",
    category: "bond", quantity: 8, cost_paise: 150000, value_paise: null,
    purchase_date: "", value_source: "Motilal Oswal holdings report",
    as_of: "2026-11-12" }];
  const composed = planImportChains({
    chains: [{ accountId: "demat-1", account, holdings,
      contributions: [casContribution({ rows: [{ isin: isin(1),
        label: "9.00% TEST BOND 31 Dec 2026", category: "bond", quantity: 10,
        valuePaise: 120000, costPaise: null }] }), brokerContribution()] }],
    today: "2026-11-15",
  });
  const [cas, broker] = composed.chains[0].receipts;
  assert.equal(cas.plan.summary.updated, 1);
  assert.equal(cas.plan.summary.ask, 0);
  assert.equal(broker.plan.summary.updated, 1);
  assert.equal(broker.plan.summary.ask, 0, "an older broker is not a same-date question");
  assert.equal(broker.plan.relation, "older");
  const final = composed.chains[0].rows.find((row) => row.security_id === isin(1));
  assert.equal(final.quantity, 10);
  assert.equal(final.value_paise, 120000);
  assert.equal(final.cost_paise, 200000);
  assert.equal(composed.summary.ask, 0);
});

test("an unsafe file blocks the plan and names the file", () => {
  const composed = planImportChains({
    chains: [{ accountId: "demat-1", account: planAccount(), holdings: [],
      contributions: [casContribution(),
        brokerContribution({ asOf: "2027-01-01" })] }],
    today: "2026-11-15",
  });
  assert.equal(composed.blocking, true);
  assert.equal(composed.summary.ask, 0);
  assert.match(composed.warnings.join(" "), /Motilal Oswal holdings report: .*future/i);
  assert.match(composed.warnings.join(" "), /will not overwrite dated data|dated .* in the future/i);
});

test("an unresolved file plans alone, with no account to update", () => {
  const composed = planImportChains({
    chains: [{ accountId: "", account: null, holdings: [],
      contributions: [brokerContribution({ key: "lonely" })] }],
    today: "2026-11-15",
  });
  assert.equal(composed.chains[0].accountId, "");
  assert.equal(composed.chains[0].receipts[0].plan.summary.added, 1);
  assert.equal(composed.chains[0].plan, undefined);
});

test("the plan's rows match the CAS writer followed by the broker writer", () => {
  const casRows = [{ isin: isin(1), label: "9.00% TEST BOND 31 Dec 2026",
    kind: "bond", quantity: 10, valuePaise: 100000, costPaise: null }];
  const parsed = { depository: "CDSL", demat: DEMAT_BO, asOf: "2026-11-14",
    counts: { quarantined: 0 }, printedTotalPaise: null,
    accounts: [{ boId: DEMAT_BO, dpName: "Test DP", holdings: casRows }],
    holdings: casRows, transactions: [] };
  const written = casReplacePlan({ parsed, existing: [], holdings: casRows,
    asOf: "2026-11-14", events: [], assetId: "demat-1", accounts: [DEMAT_BO],
    route: true });
  assert.equal(written.ok, true);
  const account = { category: "demat", subtype: "equity", number: DEMAT_BO,
    meta: JSON.stringify({ holdings_source: "cas", holdings_as_of: "2026-11-14" }) };
  const brokerPlan = planMerge({
    incoming: { kind: "motilal", label: "Motilal Oswal holdings report",
      asOf: "2026-11-12", identity: { kind: "ucid", value: "TEST0001" },
      categories: ["bond"], rows: brokerContribution().rows },
    existing: { ...accountFieldState(account, written.rows), holdings: written.rows },
    today: "2026-11-15",
  });
  const finalRows = mergeRowsFromPlan(written.rows, brokerPlan,
    { family: "motilal", label: "Motilal Oswal holdings report", asOf: "2026-11-12" });
  const composed = planImportChains({
    chains: [{ accountId: "demat-1", account, holdings: written.rows,
      contributions: [brokerContribution({ attributed: false })] }],
    today: "2026-11-15",
  });
  const stored = (row) => ({
    security_id: row.security_id, quantity: row.quantity, cost_paise: row.cost_paise,
    value_paise: row.value_paise, purchase_date: row.purchase_date, as_of: row.as_of,
    value_source: row.value_source,
  });
  assert.deepEqual(composed.chains[0].rows.map(stored), finalRows.map(stored));
});

test("the first plan state carries the CAS snapshot into the next file", () => {
  const before = accountFieldState(planAccount({
    meta: JSON.stringify({ holdings_source: "broker", holdings_as_of: "2026-11-12" }) }),
    [{ security_id: isin(1), as_of: "2026-11-12" }]);
  const receipt = { incomingAsOf: "2026-11-14", summary: { added: 1 }, decisions: [],
    identityChange: { action: "replace" } };
  const after = planStateAfter({ ...before, holdings: [] }, receipt,
    { family: "cas", asOf: "2026-11-14", accountKey: DEMAT_BO });
  assert.deepEqual(after.snapshot, { source: "cas", asOf: "2026-11-14" });
  assert.equal(after.identity.source, "cas");
  assert.equal(after.identity.asOf, "2026-11-14");
  assert.equal(after.cost.asOf, before.cost.asOf, "the CAS does not move the cost date");
});

test("a broker receipt only moves the cost date when it changed a cost", () => {
  const state = { identity: { source: "cas", asOf: "2026-10-31", value: "" },
    snapshot: { source: "cas", asOf: "2026-10-31" },
    cost: { source: "motilal", asOf: "2026-10-01", manual: false },
    manualAsOf: "", holdings: [] };
  const noCost = planStateAfter(state, {
    incomingAsOf: "2026-11-12", summary: { added: 0, updated: 1 },
    decisions: [{ changes: [{ group: "snapshot", field: "quantity" }] }],
  }, { family: "zerodha", asOf: "2026-11-12", accountKey: "TEST500" });
  assert.deepEqual(noCost.cost, state.cost);
  assert.deepEqual(noCost.snapshot, { source: "zerodha", asOf: "2026-11-12" });

  const withCost = planStateAfter(state, {
    incomingAsOf: "2026-11-12", summary: { added: 0, updated: 1 },
    decisions: [{ changes: [{ group: "cost", field: "cost" }] }],
  }, { family: "zerodha", asOf: "2026-11-12", accountKey: "TEST500" });
  assert.deepEqual(withCost.cost, { source: "zerodha", asOf: "2026-11-12", manual: false });
});

// --- a statement with movements is not folded into a broker plan ------------

test("a statement with movements keeps a broker for the same account separate", () => {
  const plans = groupResolvedPlans([
    resolvedBundle("cas:moved", "cas", ["demat-1"], { locked: true }),
    resolvedBundle("motilal:9990001", "motilal", ["demat-1"]),
  ]);
  assert.equal(plans.length, 2);
  assert.deepEqual(plans[0].members, ["cas:moved"]);
  assert.deepEqual(plans[0].accounts, ["demat-1"]);
  assert.deepEqual(plans[1].accounts, ["demat-1"]);
});

test("a locked statement does not claim its account from an earlier plan", () => {
  const plans = groupResolvedPlans([
    resolvedBundle("motilal:9990001", "motilal", ["demat-1"]),
    resolvedBundle("cas:moved", "cas", ["demat-1"], { locked: true }),
  ]);
  assert.equal(plans.length, 2);
  assert.deepEqual(plans[1].members, ["cas:moved"]);
});

test("a locked statement does not stop two broker files grouping", () => {
  const plans = groupResolvedPlans([
    resolvedBundle("cas:moved", "cas", ["demat-1"], { locked: true }),
    resolvedBundle("motilal:m", "motilal", ["demat-1"]),
    resolvedBundle("zerodha:z", "zerodha", ["demat-1"]),
  ]);
  assert.equal(plans.length, 2);
  assert.deepEqual(plans[1].members, ["motilal:m", "zerodha:z"]);
});

const SOLD_ISIN = other(2);
const soldLabel = "8.00% SOLD BOND 31 Dec 2028";
const saleParsed = {
  asOf: "2026-10-31", counts: { quarantined: 0 }, printedTotalPaise: null,
  holdings: [], accounts: [{ boId: DEMAT_BO, dpName: "Test DP", holdings: [] }],
  transactions: [{ isin: SOLD_ISIN, security: "SOLD BOND", date: "2026-10-10",
    type: "SALE", description: "SALE", quantity: 10, openingPaise: 100000,
    creditPaise: 0, debitPaise: 100000, closingPaise: 0 }],
};
const soldAccount = (over = {}) => ({ id: "demat-1", label: "Demat", category: "demat",
  subtype: "equity", number: DEMAT_BO, meta: JSON.stringify({ ucid: "TEST0001" }), ...over });

test("a broker that names a bond the statement sold asks, so it cannot ride that plan's accept", () => {
  const parsed = saleParsed;
  const written = casReplacePlan({ parsed, existing: [{ security_id: SOLD_ISIN,
    label: soldLabel, category: "bond", quantity: 10, cost_paise: null,
    value_paise: 100000, as_of: "2026-09-30" }], holdings: parsed.holdings,
    asOf: parsed.asOf, events: parsed.transactions, assetId: "demat-1",
    accounts: [DEMAT_BO], route: true });
  const sold = written.rows.find((row) => row.disposed_at);
  assert.equal(sold.disposed_cost_paise, null);
  const account = soldAccount({ meta: JSON.stringify({ ucid: "TEST0001",
    identity_source: "cas", identity_as_of: "2026-10-31",
    holdings_source: "cas", holdings_as_of: "2026-10-31" }) });
  const broker = planMerge({ incoming: { kind: "motilal",
    label: "Motilal Oswal holdings report", asOf: "2026-11-05",
    identity: { kind: "ucid", value: "TEST0001" }, categories: ["bond"],
    rows: [{ isin: SOLD_ISIN, label: soldLabel, category: "bond", quantity: 10,
      valuePaise: null, costPaise: 200000, purchaseDate: "2024-06-06" }] },
    existing: { ...accountFieldState(account, written.rows), holdings: written.rows },
    today: "2026-11-15" });
  assert.equal(broker.summary.ask, 1, "the broker names a bond the statement sold");
  const plans = groupResolvedPlans([
    resolvedBundle("cas:moved", "cas", ["demat-1"], { locked: true }),
    resolvedBundle("motilal:9990001", "motilal", ["demat-1"]),
  ]);
  assert.equal(plans.length, 2, "the ask stays on its own card");
});

test("the card's ask about a sold row cannot carry the broker's ask about another", () => {
  const recorded = other(1);
  const alreadySold = { security_id: recorded,
    label: "7.00% ALREADY SOLD BOND 31 Dec 2027", category: "bond",
    quantity: 0, cost_paise: 0, value_paise: 0, disposed_at: "2026-08-12",
    disposed_quantity: 10, disposed_type: "sale", disposed_source: "CAS",
    disposed_reason: "SALE", as_of: "2026-08-12" };
  const liveB = { security_id: SOLD_ISIN, label: soldLabel, category: "bond",
    quantity: 10, cost_paise: null, value_paise: 100000, as_of: "2026-09-30" };
  const account = soldAccount({ meta: JSON.stringify({ ucid: "TEST0001",
    holdings_source: "cas", holdings_as_of: "2026-08-12" }) });
  const cas = planMerge({ incoming: { kind: "cas", label: "CDSL CAS",
    asOf: "2026-10-31", identity: { kind: "bo", value: DEMAT_BO },
    categories: ["bond"], rows: [{ isin: recorded,
      label: "7.00% ALREADY SOLD BOND 31 Dec 2027", category: "bond",
      quantity: 10, valuePaise: 100000, costPaise: null }] },
    existing: { ...accountFieldState(account, [alreadySold, liveB]),
      holdings: [alreadySold, liveB] },
    today: "2026-11-15" });
  assert.equal(cas.summary.ask, 1, "the statement contradicts the recorded sale");
  const written = casReplacePlan({ parsed: saleParsed,
    existing: [alreadySold, liveB], holdings: [], asOf: saleParsed.asOf,
    events: saleParsed.transactions, assetId: "demat-1", accounts: [DEMAT_BO],
    route: true });
  const broker = planMerge({ incoming: { kind: "motilal",
    label: "Motilal Oswal holdings report", asOf: "2026-11-05",
    identity: { kind: "ucid", value: "TEST0001" }, categories: ["bond"],
    rows: [{ isin: SOLD_ISIN, label: soldLabel, category: "bond", quantity: 10,
      valuePaise: null, costPaise: 200000, purchaseDate: "2024-06-06" }] },
    existing: { ...accountFieldState(account, written.rows), holdings: written.rows },
    today: "2026-11-15" });
  assert.equal(broker.summary.ask, 1, "the broker names the bond the statement sold");
  const plans = groupResolvedPlans([
    resolvedBundle("cas:moved", "cas", ["demat-1"], { locked: true }),
    resolvedBundle("motilal:9990001", "motilal", ["demat-1"]),
  ]);
  assert.equal(plans.length, 2, "neither ask can be accepted from the other's card");
  assert.deepEqual(plans[0].members, ["cas:moved"]);
  assert.deepEqual(plans[1].members, ["motilal:9990001"]);
});

test("a broker imported before a full sale gives the disposal its cost", () => {
  const parsed = saleParsed;
  const live = { security_id: SOLD_ISIN, label: soldLabel, category: "bond",
    quantity: 10, cost_paise: null, value_paise: 100000, as_of: "2026-09-30" };
  const account = soldAccount({ meta: JSON.stringify({ ucid: "TEST0001",
    holdings_source: "broker", holdings_as_of: "2026-09-30" }) });
  const brokerPlan = planMerge({ incoming: { kind: "motilal",
    label: "Motilal Oswal holdings report", asOf: "2026-11-05",
    identity: { kind: "ucid", value: "TEST0001" }, categories: ["bond"],
    rows: [{ isin: SOLD_ISIN, label: soldLabel, category: "bond", quantity: 10,
      valuePaise: null, costPaise: 200000, purchaseDate: "2024-06-06" }] },
    existing: { ...accountFieldState(account, [live]), holdings: [live] },
    today: "2026-11-15" });
  const funded = mergeRowsFromPlan([live], brokerPlan,
    { family: "motilal", label: "Motilal Oswal holdings report", asOf: "2026-11-05" },
    false);
  assert.equal(funded[0].cost_paise, 200000, "the broker is the only source of cost");
  const withCost = casReplacePlan({ parsed, existing: funded, holdings: parsed.holdings,
    asOf: parsed.asOf, events: parsed.transactions, assetId: "demat-1",
    accounts: [DEMAT_BO], route: true });
  const withoutCost = casReplacePlan({ parsed, existing: [{ ...live }],
    holdings: parsed.holdings, asOf: parsed.asOf, events: parsed.transactions,
    assetId: "demat-1", accounts: [DEMAT_BO], route: true });
  assert.equal(withCost.rows.find((row) => row.disposed_at).disposed_cost_paise, 200000);
  assert.equal(withoutCost.rows.find((row) => row.disposed_at).disposed_cost_paise, null);
});

// --- the plan's net count, not the sum of its files ------------------------

test("the plan's net count says one added holding, not an add and an update", () => {
  const composed = planImportChains({
    chains: [{ accountId: "demat-1", account: planAccount(), holdings: [],
      contributions: [casContribution(), brokerContribution()] }],
    today: "2026-11-15",
  });
  assert.equal(composed.net.added, 1);
  assert.equal(composed.net.updated, 0);
  assert.equal(composed.net.kept, 0);
  assert.equal(composed.summary.added, 1, "the receipts still say what each file did");
});

test("a holding both files change counts once as updated", () => {
  const account = planAccount({ meta: JSON.stringify({
    ucid: "TEST0001", holdings_source: "broker", holdings_as_of: "2026-11-12",
    cost_source: "motilal", cost_as_of: "2026-10-01",
  }) });
  const holdings = [{ security_id: isin(1), label: "9.00% TEST BOND 31 Dec 2026",
    category: "bond", quantity: 8, cost_paise: 150000, value_paise: null,
    purchase_date: "", value_source: "Motilal Oswal holdings report",
    as_of: "2026-11-12" }];
  const composed = planImportChains({
    chains: [{ accountId: "demat-1", account, holdings,
      contributions: [casContribution({ rows: [{ isin: isin(1),
        label: "9.00% TEST BOND 31 Dec 2026", category: "bond", quantity: 10,
        valuePaise: 120000, costPaise: null }] }), brokerContribution()] }],
    today: "2026-11-15",
  });
  assert.equal(composed.net.added, 0);
  assert.equal(composed.net.updated, 1);
  assert.equal(composed.net.kept, 0);
});

test("a matured row moved to history is not also counted as updated", () => {
  const account = planAccount({ meta: JSON.stringify({
    ucid: "TEST0001", holdings_source: "broker", holdings_as_of: "2026-09-30",
  }) });
  const holdings = [{ security_id: other(7), label: "7.00% MATURE BOND 31 Aug 2026",
    category: "bond", quantity: 5, cost_paise: 50000, value_paise: 50000,
    as_of: "2026-09-30" }];
  const composed = planImportChains({
    chains: [{ accountId: "demat-1", account, holdings,
      contributions: [brokerContribution({ rows: [] })] }],
    today: "2026-11-15",
  });
  assert.equal(composed.net.history, 1);
  assert.equal(composed.net.updated, 0);
});

// --- the broker-first gate -------------------------------------------------

const gateBroker = (over = {}) => ({
  key: "motilal:9990001", label: "Motilal", accountId: "demat-1",
  changes: [{ isin: other(2), group: "cost", field: "cost" }], blocked: false, ...over,
});

test("a movement statement gates on the broker that funds a disposed ISIN", () => {
  assert.deepEqual(movementGate({ accounts: ["demat-1"], disposed: [other(2)],
    brokers: [gateBroker()] }), { key: "motilal:9990001", label: "Motilal" });
});

test("a broker with nothing to write does not trap the statement", () => {
  assert.equal(movementGate({ accounts: ["demat-1"], disposed: [other(2)],
    brokers: [gateBroker({ changes: [] })] }), null);
  assert.equal(movementGate({ accounts: ["demat-1"], disposed: [other(2)],
    brokers: [gateBroker({ changes: [
      { isin: other(2), group: "cost", field: "purchase" }] })] }), null);
  assert.equal(movementGate({ accounts: ["demat-1"], disposed: [other(2)],
    brokers: [gateBroker({ changes: [
      { isin: other(2), group: "snapshot", field: "quantity" }] })] }), null);
});

test("a broker on another account or another ISIN does not gate", () => {
  assert.equal(movementGate({ accounts: ["demat-1"], disposed: [other(2)],
    brokers: [gateBroker({ accountId: "demat-2" })] }), null);
  assert.equal(movementGate({ accounts: ["demat-1"], disposed: [other(2)],
    brokers: [gateBroker({ changes: [
      { isin: other(9), group: "cost", field: "cost" }] })] }), null);
  assert.equal(movementGate({ accounts: ["demat-1"], disposed: [],
    brokers: [gateBroker()] }), null);
});

test("a date-blocked broker does not gate, and a later broker still can", () => {
  assert.equal(movementGate({ accounts: ["demat-1"], disposed: [other(2)],
    brokers: [gateBroker({ blocked: true })] }), null);
  assert.deepEqual(movementGate({ accounts: ["demat-1"], disposed: [other(2)],
    brokers: [gateBroker({ blocked: true }),
      gateBroker({ key: "zerodha:z", label: "Zerodha" })] }),
  { key: "zerodha:z", label: "Zerodha" });
});

test("a broker for another statement account does not fund this disposal", () => {
  const disposed = [{ isin: other(2), accountId: "demat-1" }];
  assert.equal(movementGate({ accounts: ["demat-1", "demat-2"], disposed,
    brokers: [gateBroker({ accountId: "demat-2" })] }), null);
  assert.deepEqual(movementGate({ accounts: ["demat-1", "demat-2"], disposed,
    brokers: [gateBroker({ accountId: "demat-1" })] }),
  { key: "motilal:9990001", label: "Motilal" });
});

test("the reviewer's pair gates the statement before the cost is lost", () => {
  const live = { security_id: SOLD_ISIN, label: soldLabel, category: "bond",
    quantity: 10, cost_paise: null, value_paise: 100000, as_of: "2026-09-30" };
  const written = casReplacePlan({ parsed: saleParsed, existing: [live],
    holdings: saleParsed.holdings, asOf: saleParsed.asOf,
    events: saleParsed.transactions, assetId: "demat-1", accounts: [DEMAT_BO],
    route: true });
  const disposed = written.rows.filter((row) => row.disposed_at)
    .map((row) => ({ isin: row.security_id || row.isin, accountId: "demat-1" }));
  const account = soldAccount({ meta: JSON.stringify({ ucid: "TEST0001",
    holdings_source: "cas", holdings_as_of: "2026-09-30" }) });
  const broker = planMerge({ incoming: { kind: "motilal",
    label: "Motilal Oswal holdings report", asOf: "2026-11-05",
    identity: { kind: "ucid", value: "TEST0001" }, categories: ["bond"],
    rows: [{ isin: SOLD_ISIN, label: soldLabel, category: "bond", quantity: 10,
      valuePaise: null, costPaise: 200000, purchaseDate: "2024-06-06" }] },
    existing: { ...accountFieldState(account, [live]), holdings: [live] },
    today: "2026-11-15" });
  const changes = broker.decisions.flatMap((decision) =>
    (decision.changes || []).map((change) => ({ isin: decision.isin,
      group: change.group, field: change.field })));
  assert.deepEqual(movementGate({ accounts: ["demat-1"], disposed,
    brokers: [{ key: "motilal:9990001", label: "Motilal", accountId: "demat-1",
      changes }] }), { key: "motilal:9990001", label: "Motilal" });
});

test("the same pair with the cost already on file does not trap the statement", () => {
  const live = { security_id: SOLD_ISIN, label: soldLabel, category: "bond",
    quantity: 10, cost_paise: 200000, purchase_date: "2024-06-06",
    value_paise: 100000, as_of: "2026-09-30" };
  const written = casReplacePlan({ parsed: saleParsed, existing: [live],
    holdings: saleParsed.holdings, asOf: saleParsed.asOf,
    events: saleParsed.transactions, assetId: "demat-1", accounts: [DEMAT_BO],
    route: true });
  const disposed = written.rows.filter((row) => row.disposed_at)
    .map((row) => ({ isin: row.security_id || row.isin, accountId: "demat-1" }));
  const account = soldAccount({ meta: JSON.stringify({ ucid: "TEST0001",
    holdings_source: "broker", holdings_as_of: "2026-11-05",
    cost_source: "motilal", cost_as_of: "2026-11-05" }) });
  const broker = planMerge({ incoming: { kind: "motilal",
    label: "Motilal Oswal holdings report", asOf: "2026-11-05",
    identity: { kind: "ucid", value: "TEST0001" }, categories: ["bond"],
    rows: [{ isin: SOLD_ISIN, label: soldLabel, category: "bond", quantity: 10,
      valuePaise: null, costPaise: 200000, purchaseDate: "2024-06-06" }] },
    existing: { ...accountFieldState(account, [live]), holdings: [live] },
    today: "2026-11-15" });
  assert.equal(broker.summary.added + broker.summary.updated
    + broker.summary.history, 0, "the broker has nothing to write");
  const changes = broker.decisions.flatMap((decision) =>
    (decision.changes || []).map((change) => ({ isin: decision.isin,
      group: change.group, field: change.field })));
  assert.equal(movementGate({ accounts: ["demat-1"], disposed,
    brokers: [{ key: "motilal:9990001", label: "Motilal", accountId: "demat-1",
      changes }] }), null);
});

test("statement accounts count a shared resolved target once", () => {
  assert.deepEqual(statementAccounts([{ targetId: "legacy" }, { targetId: "legacy" }]),
    { resolved: ["legacy"], unresolved: 0, count: 1 });
  assert.deepEqual(statementAccounts([{ targetId: "demat-1" }, { targetId: "" },
    { targetId: "" }]), { resolved: ["demat-1"], unresolved: 2, count: 3 });
  assert.deepEqual(statementAccounts([]), { resolved: [], unresolved: 0, count: 0 });
});

// --- a movement account the statement itself lists -------------------------
// A consolidated statement lists a demat in its holdings table and names the
// same demat on its movements. The card offered to create that account and, in
// the same breath, refused to import until it existed. It may create it: the
// writer creates the account before it writes the disposals, so the movement has
// a home in the same import. A movement account the statement never lists has
// no rows to build an account from, and stays blocked.

const BO_MOVED = "IN99990001344321";
const BO_OTHER = "IN99990008997777";

const dematAccount = (over = {}) => ({ id: "demat-1", category: "demat",
  number: BO_MOVED, holdings: [], ...over });
const casTarget = (over = {}) => ({ boId: BO_MOVED, targetId: "", tie: false,
  createChoice: false, rows: [{ isin: isin(1), quantity: 10, valuePaise: 100000 }],
  ...over });
const casMovement = (bo = BO_MOVED, over = {}) => ({ isin: isin(9),
  security: "TEST SOLD", date: "2026-09-14", type: "SALE", description: "SALE",
  quantity: 2, creditPaise: 0, debitPaise: 20000, openingPaise: 20000,
  closingPaise: 0, account: bo, ...over });
const gap = (input) => movementAccountGap(input);

test("a statement that lists an account may create it and record its movements", () => {
  const out = gap({ movements: [casMovement()], accounts: [], targets: [casTarget()] });
  assert.equal(out.blocked, false);
  assert.equal(out.reason, "");
  assert.deepEqual(out.missing, []);
});

test("a movement account the statement does not list in its holdings stays blocked", () => {
  const out = gap({ movements: [casMovement()], accounts: [],
    targets: [casTarget({ rows: [] })] });
  assert.equal(out.blocked, true);
  assert.deepEqual(out.missing, [BO_MOVED]);
  assert.equal(out.reason, "No demat on file for the movement account …4321. "
    + "Add that account, then import again.");
});

test("a movement account no target names stays blocked", () => {
  const out = gap({ movements: [casMovement()], accounts: [], targets: [] });
  assert.equal(out.blocked, true);
  assert.deepEqual(out.missing, [BO_MOVED]);
});

test("a movement that would land in an account with another number stays blocked", () => {
  const out = gap({
    movements: [casMovement()],
    accounts: [dematAccount({ id: "demat-2", number: BO_OTHER })],
    targets: [casTarget({ targetId: "demat-2" })],
  });
  assert.equal(out.blocked, true);
  assert.deepEqual(out.missing, [BO_MOVED]);
});

test("an account on file takes its movement without a holding row", () => {
  const out = gap({
    movements: [casMovement()],
    accounts: [dematAccount({ holdings: [{ security_id: isin(1) }] })],
    targets: [casTarget({ targetId: "demat-1", rows: [] })],
  });
  assert.equal(out.blocked, false);
});

test("an account with no number yet takes the statement's number, so its movement lands", () => {
  const out = gap({
    movements: [casMovement()],
    accounts: [dematAccount({ id: "demat-3", number: "" })],
    targets: [casTarget({ targetId: "demat-3", rows: [] })],
  });
  assert.equal(out.blocked, false);
});

test("an undecided account choice is a choice, not a missing demat", () => {
  const out = gap({ movements: [casMovement()], accounts: [],
    targets: [casTarget({ tie: true, createChoice: false })] });
  assert.equal(out.blocked, false);
  assert.equal(out.pending, true);
});

test("a movements-only statement with no account on file stays blocked", () => {
  const out = gap({ movements: [casMovement("")], accounts: [],
    targets: [casTarget({ rows: [] })] });
  assert.equal(out.blocked, true);
  assert.equal(out.reason, "No account on file can take this statement's movements. "
    + "Add the demat account the statement names, then import again.");
});

test("two movement accounts the statement omits are both named", () => {
  const out = gap({ movements: [casMovement(BO_MOVED), casMovement(BO_OTHER)],
    accounts: [], targets: [casTarget({ rows: [] })] });
  assert.deepEqual(out.missing, [BO_MOVED, BO_OTHER]);
  assert.match(out.reason, /movement accounts …4321 and …7777/);
});

// --- a fund movement belongs to its folio, not to a demat -------------------
// A CDSL CAS prints a mutual-fund SIP with no BO ID because the folio owns it.
// The demat movements beside it name their BO. Counting the fund movement as an
// account-less demat movement blocked the whole statement: the card said "No
// account on file can take this statement's movements" and disabled Import.

const BO_SECOND = "1200000098765432";
const FUND_ISIN = "INF000000901";
const FUND_FOLIO = "91062983856/0";
const folioTarget = (over = {}) => ({
  boId: "mf:test amc:91062983856", folio: true, targetId: "", tie: false,
  createChoice: false,
  rows: [{ isin: FUND_ISIN, label: "TEST FUND GROWTH", kind: "mf",
    quantity: 103.394, valuePaise: 500000, folio: FUND_FOLIO, amc: "TEST AMC" }],
  ...over,
});
const fundMovement = (over = {}) => ({
  isin: FUND_ISIN, security: "TEST FUND GROWTH", date: "2026-09-16",
  type: "Systematic Investment", description: "Systematic Investment",
  side: "credit", quantity: 3.394, account: "", ...over,
});
const statementTargets = () => [
  casTarget(),
  casTarget({ boId: BO_SECOND, rows: [{ isin: isin(2), label: "TEST BOND",
    kind: "bond", quantity: 5, valuePaise: 50000 }] }),
  folioTarget(),
];

test("a fund movement with no demat account is a folio movement, not a gap", () => {
  const out = gap({
    movements: [casMovement(), fundMovement()],
    accounts: [],
    targets: statementTargets(),
  });
  assert.equal(out.blocked, false);
  assert.equal(out.reason, "");
  assert.deepEqual(out.missing, []);
  assert.equal(out.folio, 1);
});

test("an account-less equity movement still blocks beside a folio movement", () => {
  const out = gap({
    movements: [casMovement(), fundMovement(), casMovement("", { isin: isin(8) })],
    accounts: [],
    targets: statementTargets(),
  });
  assert.equal(out.blocked, true);
  assert.deepEqual(out.missing, []);
  assert.equal(out.folio, 1);
  assert.equal(out.reason, "No account on file can take this statement's movements. "
    + "Add the demat account the statement names, then import again.");
});

test("an account-less movement whose ISIN is a folio row is not a demat gap", () => {
  const out = gap({
    movements: [casMovement(), fundMovement({ isin: isin(7) })],
    accounts: [],
    targets: [
      casTarget(),
      folioTarget({ rows: [{ isin: isin(7), label: "TEST FUND", kind: "mf",
        quantity: 10, valuePaise: 50000, folio: FUND_FOLIO, amc: "TEST AMC" }] }),
    ],
  });
  assert.equal(out.blocked, false);
  assert.equal(out.folio, 1);
});

test("the folio's own plan applies the fund movement, not the demat's", () => {
  const fundRow = { isin: FUND_ISIN, label: "TEST FUND GROWTH", kind: "mf",
    quantity: 103.394, valuePaise: 500000, folio: FUND_FOLIO, amc: "TEST AMC",
    account: BO_SECOND };
  const equityRow = { isin: isin(1), label: "TEST EQUITY", kind: "equity",
    quantity: 10, valuePaise: 100000, account: BO_MOVED };
  const parsed = {
    asOf: "2026-09-30", transactions: [casMovement(), fundMovement()],
    holdings: [equityRow, fundRow], counts: { rows: 2, quarantined: 0 },
    printedTotalPaise: null,
  };
  const folio = casReplacePlan({ parsed, existing: [], holdings: [fundRow],
    events: parsed.transactions, assetId: "folio-1", accounts: [], route: true,
    asOf: parsed.asOf });
  const demat = casReplacePlan({ parsed, existing: [], holdings: [equityRow],
    events: parsed.transactions, assetId: "demat-1", accounts: [BO_MOVED],
    route: true, asOf: parsed.asOf });
  assert.deepEqual(folio.events.map((event) => event.isin), [FUND_ISIN]);
  assert.equal(folio.events[0].kind, "purchase");
  assert.equal(demat.events.some((event) => event.isin === FUND_ISIN), false);
  assert.equal(folio.rows.find((row) => row.security_id === FUND_ISIN).quantity,
    103.394);
});

test("the writer creates the account from the statement's rows before the disposal", () => {
  const rows = [
    { isin: isin(1), label: "TEST EQUITY ONE", kind: "equity", quantity: 10,
      valuePaise: 100000 },
    { isin: isin(2), label: "TEST EQUITY TWO", kind: "equity", quantity: 4,
      valuePaise: 40000 },
  ];
  const parsed = {
    depository: "CDSL", demat: BO_MOVED, asOf: "2026-09-30",
    counts: { rows: 2, quarantined: 0 }, printedTotalPaise: null,
    accounts: [{ boId: BO_MOVED, dpName: "Zerodha", holdings: rows }],
    holdings: rows,
    // A bond sold in full is absent from the holdings table; only its movement
    // names the account. It still needs a disposal record.
    transactions: [casMovement(BO_MOVED, { isin: isin(3), security: "SOLD BOND" })],
  };
  const route = casRoute(parsed, []);
  assert.ok(route.homeless.length, "the demat is not on file yet");
  assert.equal(route.homeless[0].boId, BO_MOVED);
  // The page creates the account from that group, then writes with its id.
  const created = { id: "cas-demat-4321", number: BO_MOVED };
  const plan = casReplacePlan({ parsed, existing: [], holdings: parsed.holdings,
    events: parsed.transactions, assetId: created.id, accounts: [created.number],
    route: true, asOf: parsed.asOf, confirmed: false });
  const sold = plan.rows.find((row) => row.disposed_at);
  assert.ok(sold, "the disposal is written to the account the import created");
  assert.equal(sold.security_id, isin(3));
  assert.equal(sold.disposed_quantity, 2);
});

// --- the card's warning wall ----------------------------------------------

const creditRefusal = (id, wording = "") => `${id}: a credit with no purchase or `
  + `transfer-in wording is not added${wording ? ` (${wording})` : ""}.`;
const creditWarning = (n) => creditRefusal(isin(n), `PAYOUT-CR CM ${n}`);

// One settlement wording on every credit, the way a statement prints it, and a
// report of what the owner read: nineteen refused credits over ten securities.
const SETTLED = "PAYOUT-CR CM M51766 TM/CP SETT";
const REPEATS = [4, 3, 2, 2, 2, 1, 1, 1, 1, 2];
function repeatedCredits() {
  const warnings = [];
  REPEATS.forEach((count, at) => {
    for (let n = 0; n < count; n += 1) warnings.push(creditRefusal(isin(700 + at), SETTLED));
  });
  return warnings;
}

test("repeated credit warnings collapse into one line and a disclosure", () => {
  const warnings = Array.from({ length: 17 }, (_, at) => creditWarning(100 + at));
  const digest = importWarningDigest(warnings);
  assert.deepEqual(digest.lines, []);
  assert.equal(digest.groups.length, 1);
  assert.equal(digest.groups[0].count, 17);
  assert.equal(digest.groups[0].summary,
    "17 credits were not added because they name no purchase or transfer-in.");
  // Seventeen securities with seventeen printed wordings: nothing repeats, so
  // every refusal keeps its own line.
  assert.deepEqual(digest.groups[0].detail,
    warnings.map((_, at) => `${isin(100 + at)} · PAYOUT-CR CM ${100 + at}`));
});

test("one ISIN's repeated credits become one line with their count", () => {
  const warnings = repeatedCredits();
  assert.equal(warnings.length, 19);
  const digest = importWarningDigest(warnings);
  const detail = digest.groups[0].detail;
  assert.equal(detail.length, 10);
  assert.equal(detail[0], `${isin(700)} · 4 credits · ${SETTLED}`);
  assert.equal(detail[1], `${isin(701)} · 3 credits · ${SETTLED}`);
  assert.equal(detail[2], `${isin(702)} · 2 credits · ${SETTLED}`);
  // A security refused once names no count; the wording still stands on its line.
  assert.equal(detail[5], `${isin(705)} · ${SETTLED}`);
  // The count line still counts credits, not lines.
  assert.equal(digest.groups[0].count, 19);
  assert.equal(digest.groups[0].summary,
    "19 credits were not added because they name no purchase or transfer-in.");
});

test("the reason is stated once, above the detail", () => {
  const digest = importWarningDigest(repeatedCredits());
  const group = digest.groups[0];
  assert.match(group.summary, /no purchase or transfer-in/);
  for (const line of group.detail) {
    assert.equal(/no purchase or transfer-in/.test(line), false, line);
  }
});

test("one ISIN with two printed wordings keeps two lines", () => {
  const settled = creditRefusal(isin(9), SETTLED);
  const interest = creditRefusal(isin(9), "INT-CR CM 40121 TRF");
  const digest = importWarningDigest([settled, interest, settled]);
  assert.deepEqual(digest.groups[0].detail, [
    `${isin(9)} · 2 credits · ${SETTLED}`,
    `${isin(9)} · INT-CR CM 40121 TRF`,
  ]);
  assert.equal(digest.groups[0].count, 3);
});

test("a credit refused without printed wording is named by its ISIN alone", () => {
  const digest = importWarningDigest([creditRefusal(isin(11))]);
  assert.deepEqual(digest.groups[0].detail, [isin(11)]);
});

test("one credit warning reads as one credit", () => {
  const digest = importWarningDigest([creditWarning(5)]);
  assert.equal(digest.groups[0].count, 1);
  assert.equal(digest.groups[0].summary,
    "1 credit was not added because it names no purchase or transfer-in.");
});

test("other warnings keep their own line", () => {
  const date = "This CAS is older than the broker data on file.";
  const skippedCredit = `${isin(1)}: no holding to add this purchase to.`;
  const digest = importWarningDigest([date, creditWarning(5), skippedCredit]);
  assert.deepEqual(digest.lines, [date, skippedCredit]);
  assert.equal(digest.groups[0].count, 1);
});

test("the writer's own credit warnings are the ones the digest collapses", () => {
  const parsed = {
    asOf: "2026-09-30", counts: { rows: 0, quarantined: 0 }, printedTotalPaise: null,
    holdings: [],
    // Fourteen payouts over four securities, all printed the same way.
    transactions: Array.from({ length: 14 }, (_, at) => ({
      isin: isin(200 + (at % 4)), security: `TEST BOND ${at % 4}`, date: "2026-09-14",
      type: "PAYOUT-CR", description: SETTLED, quantity: 5,
      creditPaise: 1234, debitPaise: 0, openingPaise: 0, closingPaise: 0,
      account: BO_MOVED,
    })),
  };
  const plan = casReplacePlan({ parsed, existing: [], holdings: [],
    events: parsed.transactions, assetId: "demat-1", accounts: [BO_MOVED],
    route: true, asOf: parsed.asOf });
  assert.equal(plan.warnings.length, 14);
  const digest = importWarningDigest(plan.warnings);
  assert.deepEqual(digest.lines, []);
  assert.equal(digest.groups[0].count, 14);
  assert.equal(digest.groups[0].summary,
    "14 credits were not added because they name no purchase or transfer-in.");
  assert.deepEqual(digest.groups[0].detail, [
    `${isin(200)} · 4 credits · ${SETTLED}`,
    `${isin(201)} · 4 credits · ${SETTLED}`,
    `${isin(202)} · 3 credits · ${SETTLED}`,
    `${isin(203)} · 3 credits · ${SETTLED}`,
  ]);
});
