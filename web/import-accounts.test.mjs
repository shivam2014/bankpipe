import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isSecuritiesAccount, isImportAccount, isDepositoryAccount } from "./assets.js";
import { accountMatches, bondGapBanner, bondImportOf, groupBundles,
  importAccountGaps, importAccountSummary, importPlanPrimary, normalizeAccount,
  IMPORT_REPORT_GUIDE } from "./import-flow.js";

// Synthetic identifiers only. The real files are never committed.
const isin = (n) => `INE${String(n).padStart(9, "0")}`;

const account = (over = {}) => ({
  id: "acct", label: "Account", category: "demat", subtype: "equity",
  number: "IN99990001344321", meta: "", ...over,
});
const row = (n, over = {}) => ({
  security_id: isin(n), quantity: 1, as_of: "2026-10-31", ...over,
});
const meta = (value) => JSON.stringify(value);

// --- what counts as an import target ---------------------------------------

test("a demat, a bond portfolio and a fund folio are securities accounts", () => {
  assert.equal(isSecuritiesAccount(account()), true);
  assert.equal(isSecuritiesAccount(account({ subtype: "mutual fund" })), true);
  assert.equal(isSecuritiesAccount(account({ category: "bonds", subtype: "bond" })), true);
  assert.equal(isSecuritiesAccount(account({ category: "bank", subtype: "savings" })), false);
  assert.equal(isSecuritiesAccount(account({ category: "fd", subtype: "fd" })), false);
});

test("the import list is every securities account except a cost-only record", () => {
  const accounts = [
    account({ id: "demat-1" }),
    account({ id: "bonds-1", category: "bonds", subtype: "bond" }),
    account({ id: "folio-1", subtype: "mutual fund" }),
    account({ id: "legacy-bond", category: "", type: "bond" }),
    account({ id: "bank-1", category: "bank", subtype: "savings" }),
    account({ id: "fd-1", category: "fd", subtype: "fd" }),
    account({ id: "cost-1", category: "bonds", subtype: "bond",
      meta: meta({ cost_only: true }) }),
  ];
  assert.deepEqual(accounts.filter(isImportAccount).map((a) => a.id),
    ["demat-1", "bonds-1", "folio-1", "legacy-bond"]);
});

test("a cost-only record is excluded whether its meta is text or an object", () => {
  assert.equal(isImportAccount(account({ meta: meta({ cost_only: true }) })), false);
  assert.equal(isImportAccount(account({ meta: { cost_only: true } })), false);
  assert.equal(isImportAccount(account({ meta: "{not json" })), true);
});

test("only a demat or a fund folio can receive a CAS", () => {
  assert.equal(isDepositoryAccount(account()), true);
  assert.equal(isDepositoryAccount(account({ subtype: "mutual fund" })), true);
  assert.equal(isDepositoryAccount(account({ category: "bonds", subtype: "bond" })), false);
  assert.equal(isDepositoryAccount(account({ category: "bank", subtype: "savings" })), false);
  assert.equal(isDepositoryAccount(account({ meta: meta({ cost_only: true }) })), false);
});

// --- matching ---------------------------------------------------------------

test("a bond portfolio matches an ISIN it holds", () => {
  const bonds = account({ id: "bonds-1", label: "Bonds · portfolio 1",
    category: "bonds", subtype: "bond", number: "",
    holdings: [row(1), row(2)] });
  const result = accountMatches({ rows: [{ isin: isin(1) }] }, [bonds]);
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0].id, "bonds-1");
  assert.equal(result.matches[0].hits, 1);
  assert.equal(result.bestId, "bonds-1");
});

test("a legacy bond account matches too", () => {
  const legacy = account({ id: "legacy-bond", category: "", type: "bond",
    number: "", holdings: [row(3)] });
  const result = accountMatches({ rows: [{ isin: isin(3) }] }, [legacy]);
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0].id, "legacy-bond");
});

test("a bank account with the same ISIN never matches", () => {
  const bank = account({ id: "bank-1", category: "bank", subtype: "savings",
    holdings: [row(1)] });
  const result = accountMatches({ rows: [{ isin: isin(1) }] }, [bank]);
  assert.equal(result.matches.length, 0);
  assert.equal(result.bestId, "");
});

test("an FD never matches, even when the file names its number", () => {
  const fd = account({ id: "fd-1", category: "fd", subtype: "fd",
    number: "FD0001", holdings: [row(1)] });
  const result = accountMatches({ accountKey: "FD0001", accountKind: "client",
    rows: [{ isin: isin(1) }] }, [fd]);
  assert.equal(result.matches.length, 0);
});

test("a cost-only bond record is not a match target", () => {
  const cost = account({ id: "cost-1", category: "bonds", subtype: "bond",
    number: "", meta: meta({ cost_only: true }), holdings: [row(1)] });
  assert.equal(accountMatches({ rows: [{ isin: isin(1) }] }, [cost]).matches.length, 0);
  assert.equal(accountMatches({ rows: [{ isin: isin(1) }] }, [cost],
    { forCas: true }).matches.length, 0);
});

test("a CAS matches the demat, not a bond portfolio holding the same ISIN", () => {
  const demat = account({ id: "demat-1", holdings: [row(1), row(2)] });
  const bonds = account({ id: "bonds-1", label: "Bonds · portfolio 1",
    category: "bonds", subtype: "bond", number: "",
    holdings: [row(1), row(2)] });
  const file = { rows: [{ isin: isin(1) }, { isin: isin(2) }] };

  const cas = accountMatches(file, [bonds, demat], { forCas: true });
  assert.deepEqual(cas.matches.map((match) => match.id), ["demat-1"]);
  assert.equal(cas.bestId, "demat-1");
  assert.equal(cas.tie, false);

  // The broker path keeps the wider list: both accounts still match there.
  const broker = accountMatches(file, [bonds, demat]);
  assert.deepEqual(broker.matches.map((match) => match.id).sort(),
    ["bonds-1", "demat-1"]);
});

test("a CAS ignores a linked bond portfolio and preserves the best demat", () => {
  const linked = account({ id: "linked-bonds", category: "bonds", subtype: "bond",
    number: "", meta: meta({ linked_asset: "demat-2" }), holdings: [row(1), row(2)] });
  const best = account({ id: "demat-1", number: "IN99990006111111",
    holdings: [row(1), row(2)] });
  const partial = account({ id: "demat-2", number: "IN99990007222222",
    holdings: [row(1)] });
  const result = accountMatches({ rows: [{ isin: isin(1) }, { isin: isin(2) }] },
    [linked, partial, best], { forCas: true });
  assert.deepEqual(result.matches.map((match) => match.id), ["demat-1", "demat-2"]);
  assert.equal(result.matches[0].hits, 2);
  assert.equal(result.bestId, "demat-1");
});

// --- a folio is identity -----------------------------------------------------

test("a folio identity matches the account that carries that folio", () => {
  const mirae = account({ id: "mirae", label: "Mirae Asset mutual fund",
    subtype: "mutual fund", number: "99999999999",
    meta: meta({ folios: ["99999999999"] }), holdings: [row(1)] });
  const other = account({ id: "other", label: "Mirae Asset mutual fund",
    subtype: "mutual fund", number: "88888888888",
    meta: meta({ folios: ["88888888888"] }), holdings: [] });
  const file = { accountKey: "99999999999", accountKind: "folio",
    rows: [{ isin: isin(9) }] };
  const result = accountMatches(file, [other, mirae], { forCas: true });
  assert.deepEqual(result.matches.map((match) => match.id), ["mirae"]);
  assert.equal(result.matches[0].identityKind, "folio");
  assert.equal(result.bestId, "mirae");
});

test("a folio identity never falls through to ISIN overlap", () => {
  const wrongFolio = account({ id: "wrong-folio", label: "Mirae Asset mutual fund",
    subtype: "mutual fund", number: "11111111111",
    meta: meta({ folios: ["11111111111"] }), holdings: [row(1)] });
  const file = { accountKey: "22222222222", accountKind: "folio",
    rows: [{ isin: isin(1) }] };
  const result = accountMatches(file, [wrongFolio], { forCas: true });
  assert.equal(result.matches.length, 0);
  assert.equal(result.bestId, "");
});

test("a folio identity prefers the account of its own AMC", () => {
  const one = account({ id: "one", label: "AMC One mutual fund",
    subtype: "mutual fund", number: "99999999999",
    meta: meta({ amc: "AMC One", folios: ["99999999999"] }), holdings: [] });
  const two = account({ id: "two", label: "AMC Two mutual fund",
    subtype: "mutual fund", number: "99999999999",
    meta: meta({ amc: "AMC Two", folios: ["99999999999"] }), holdings: [] });
  const file = { accountKey: "99999999999", accountKind: "folio", amc: "AMC Two",
    rows: [{ isin: isin(9) }] };
  const result = accountMatches(file, [one, two], { forCas: true });
  assert.equal(result.matches[0].id, "two");
  assert.equal(result.bestId, "two");
  assert.equal(result.identityId, "two");
});

test("normalizeAccount exposes the folios an account carries but not a BO ID", () => {
  const fund = normalizeAccount(account({ subtype: "mutual fund", number: "A/1",
    meta: meta({ folios: ["B/2"] }) }));
  assert.deepEqual(fund.folios.sort(), ["a/1", "b/2"]);
  const demat = normalizeAccount(account({ number: "IN99990001344321" }));
  assert.deepEqual(demat.folios, []);
});

// --- the status line --------------------------------------------------------

test("CAS verified with two holdings shows the count", () => {
  const status = importAccountSummary(
    account({ meta: meta({ holdings_source: "cas", holdings_as_of: "2026-10-31" }) }),
    [row(1), row(2)], (value) => value);
  assert.equal(status.label, "CAS verified");
  assert.equal(status.kind, "good");
  assert.equal(status.count, 2);
  assert.equal(status.countText, "2 holdings");
  assert.equal(status.dates, "CAS 2026-10-31");
});

test("broker-only with one holding says one holding", () => {
  const status = importAccountSummary(
    account({ meta: meta({ broker_only: "1" }) }), [row(1)]);
  assert.equal(status.label, "Broker-only");
  assert.equal(status.kind, "warn");
  assert.equal(status.count, 1);
  assert.equal(status.countText, "1 holding");
});

test("newer broker data outranks a CAS and keeps the count", () => {
  const status = importAccountSummary(account({ meta: meta({
    holdings_source: "cas", holdings_as_of: "2026-10-31",
    cost_source: "broker", cost_as_of: "2026-11-12",
  }) }), [row(1), row(2), row(3)], (value) => value);
  assert.equal(status.label, "Newer broker data");
  assert.equal(status.kind, "warn");
  assert.equal(status.count, 3);
  assert.equal(status.countText, "3 holdings");
  assert.match(status.dates, /CAS 2026-10-31/);
  assert.match(status.dates, /Broker 2026-11-12/);
});

test("an empty account is the only one that says No holdings yet", () => {
  const empty = importAccountSummary(account(), []);
  assert.equal(empty.label, "No holdings yet");
  assert.equal(empty.count, 0);
  assert.equal(empty.matured, 0);
  assert.equal(empty.countText, "");

  const unmarked = importAccountSummary(account({ category: "bonds" }),
    [{ security_id: isin(1), quantity: 1 }]);
  assert.notEqual(unmarked.label, "No holdings yet");
  assert.equal(unmarked.label, "Holdings");
  assert.equal(unmarked.count, 1);
  assert.equal(unmarked.countText, "1 holding");
});

test("a matured row is not counted and is named in the count", () => {
  const current = { security_id: isin(1), label: "TEST EQUITY", category: "equity",
    quantity: 5 };
  const matured = { security_id: isin(2), label: "7.15% TEST BOND 15 May 2020",
    category: "bond", quantity: 10 };
  const status = importAccountSummary(account(), [current, matured],
    (value) => value, "2026-11-14");
  assert.equal(status.label, "Holdings");
  assert.equal(status.count, 1);
  assert.equal(status.matured, 1);
  assert.equal(status.countText, "1 holding · 1 matured");

  const history = importAccountSummary(account(), [matured], (value) => value,
    "2026-11-14");
  assert.equal(history.label, "No current holdings");
  assert.equal(history.count, 0);
  assert.equal(history.matured, 1);
  assert.equal(history.countText, "1 matured");
});

test("a disposed row with a past maturity is sold, not matured", () => {
  const sold = { security_id: isin(2), label: "7.15% TEST BOND 15 May 2020",
    category: "bond", quantity: 0, disposed_at: "2026-06-01" };
  const status = importAccountSummary(account(), [sold], (value) => value,
    "2026-11-14");
  assert.equal(status.count, 0);
  assert.equal(status.matured, 0);
  assert.equal(status.countText, "");
  assert.equal(status.label, "No current holdings");
});

test("a stored maturity outranks a series date in the bond name", () => {
  const row = { security_id: isin(2), label: "7.15% TEST SERIES 15 May 2020",
    category: "bond", quantity: 10, maturity: "2032-05-15" };
  const status = importAccountSummary(account(), [row], (value) => value,
    "2026-11-14");
  assert.equal(status.count, 1);
  assert.equal(status.matured, 0);
  assert.equal(status.countText, "1 holding");
});

test("a zero-quantity row is history, not an active holding", () => {
  const closed = { security_id: isin(1), label: "TEST EQUITY", category: "equity",
    quantity: 0 };
  const status = importAccountSummary(account(), [closed], (value) => value,
    "2026-11-14");
  assert.equal(status.label, "No current holdings");
  assert.equal(status.count, 0);
  assert.equal(status.matured, 0);
  assert.equal(status.countText, "");
});

// --- bank files stay out of the holdings inbox ------------------------------

test("groupBundles drops a bank file and keeps the securities bundle", () => {
  const bundles = groupBundles([
    { kind: "bank", name: "statement.csv", rows: [{ date: "2026-11-01" }] },
    { kind: "zerodha-holdings", name: "holdings.xlsx", asOf: "2026-11-12",
      rows: [{ isin: isin(1), quantity: 5 }] },
  ]);
  assert.equal(bundles.length, 1);
  assert.equal(bundles[0].family, "zerodha");
  assert.equal(bundles[0].rows.length, 1);
});

// --- the page wiring --------------------------------------------------------

const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const between = (start, end) => {
  const from = html.indexOf(start);
  const to = html.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `could not read ${start} … ${end}`);
  return html.slice(from, to);
};

test("both account loaders use one import-account rule", () => {
  const load = between("window.bpImportAccountsLoad = async", "function bpImportAccountRow");
  const prepare = between("async function bpImportInboxPrepare", "function bpImportInboxEntryError");
  for (const [name, body] of [["load", load], ["prepare", prepare]]) {
    assert.match(body, /filter\(isImportAccount\)/, `${name} uses isImportAccount`);
    assert.doesNotMatch(body, /categoryOf\(a\) === "demat"/,
      `${name} must not filter on a demat category`);
  }
});

test("the CAS resolver asks the matcher for depository targets only", () => {
  const cas = between("function bpImportResolveCas", "async function bpImportInboxPrepare");
  const calls = cas.match(/accountMatches\(/g) || [];
  const guarded = cas.match(/\}, accounts, \{ forCas: true \}\)/g) || [];
  assert.equal(calls.length, 2, "the demat and folio matches are both in the CAS resolver");
  assert.equal(guarded.length, 2, "both CAS matches pass forCas");
  const broker = between("function bpImportResolveBroker", "function bpImportResolveCas");
  assert.doesNotMatch(broker, /forCas/, "a broker file keeps the wider list");
});

test("a broker file attaches or creates only on the shared match rule", () => {
  const broker = between("function bpImportResolveBroker", "function bpImportResolveCas");
  assert.match(broker, /bundle\.match\.attachId/, "the broker resolver uses the shared attach id");
  assert.doesNotMatch(broker, /bundle\.match\.bestId/, "a weak best match is not a target");
  assert.match(broker, /bundle\.canCreate = bundle\.match\.matches\.length === 0/);
  assert.match(broker, /bundle\.create = bundle\.canCreate/,
    "only a file that matches nothing may create an account");
  assert.match(broker, /bundle\.needsChoice = !targetId && bundle\.match\.matches\.length > 0/,
    "a weak overlap is a question");
});

test("a demat already on file is not offered a second account", () => {
  const broker = between("function bpImportResolveBroker", "function bpImportResolveCas");
  assert.match(broker, /fileIdentity\(\{ accountKey: bundle\.accountKey,/,
    "the create offer reads the same identity the matcher does");
  assert.match(broker, /const printedDemat = !!printed && \(printed\.kind === "bo"/);
  assert.match(broker, /const dematOnFile = bundle\.match\.matches\.some\(\(match\) => match\.identity\)/);
  assert.match(broker,
    /bundle\.createOffered = !!bundle\.base && !\(printedDemat && dematOnFile\)/,
    "a UCID or client match still allows a second demat under that client");
});

test("the CAS resolver reads the same threshold from the matcher", () => {
  const cas = between("function bpImportResolveCas", "async function bpImportInboxPrepare");
  assert.match(cas, /match\.attachId/);
  assert.doesNotMatch(cas, /share >= 0\.8/, "the threshold lives in the matcher, not here");
});

test("the status line renders the holding count before the rest of the metadata", () => {
  const render = between("function bpImportAccountsHtml", "function bpImportAccountsRender");
  assert.match(render, /const bits = \[status\.countText,/);
  assert.match(html, /importAccountSummary\(row\.account, row\.holdings, dateLabel\)/);
});

test("Import still reads the accounts the rows will target", () => {
  assert.match(html, /bpImportAccountsLoad\?\.\(true\)/);
  assert.doesNotMatch(html, /<h2>Securities accounts<\/h2>/,
    "the account card is no longer a second job on the import screen");
});

// --- what one account is missing --------------------------------------------
// The gap list is computed from provenance already stored: holdings_source,
// holdings_as_of, cost_source, cost_as_of, plus each row's own fields. No new
// field remembers a gap and no score ranks the account.

const gapText = (value) => value.gaps.map((gap) => gap.text);

test("an account with current quantities, cost and terms names no gap", () => {
  const gaps = importAccountGaps(account({ meta: meta({
    holdings_source: "cas", holdings_as_of: "2026-10-31",
    cost_source: "motilal", cost_as_of: "2026-10-31",
  }) }), [
    { ...row(1), quantity: 5, cost_paise: 500000, source: "motilal" },
    { security_id: isin(2), label: "7.15% TEST BOND 15 May 2032", category: "bond",
      quantity: 10, cost_paise: 1000000, yield_bps: 715, as_of: "2026-10-31",
      source: "motilal" },
  ], (value) => value, "2026-11-14");
  assert.deepEqual(gaps, { manual: false, gaps: [] });
});

test("no cost is named on the holdings that lack it", () => {
  const gaps = importAccountGaps(account({ meta: meta({ holdings_source: "cas",
    holdings_as_of: "2026-10-31", cost_source: "motilal", cost_as_of: "2026-10-31" }) }),
    [{ ...row(1), cost_paise: 100 }, row(2)], (value) => value, "2026-11-14");
  assert.deepEqual(gapText(gaps), ["No cost on 1 holding"]);
  const both = importAccountGaps(account({ meta: meta({ holdings_source: "cas",
    holdings_as_of: "2026-10-31", cost_source: "motilal", cost_as_of: "2026-10-31" }) }),
    [row(1), row(2)], (value) => value, "2026-11-14");
  assert.deepEqual(gapText(both), ["No cost on 2 holdings"]);
});

test("cost behind the quantities names both dates", () => {
  const fmt = (value) => ({ "2026-11-05": "5 Nov 2026", "2026-11-12": "12 Nov 2026" }[value] || value);
  const stale = importAccountGaps(account({ meta: meta({ holdings_source: "cas",
    holdings_as_of: "2026-11-12", cost_source: "motilal", cost_as_of: "2026-11-05" }) }),
    [{ ...row(1), cost_paise: 100 }], fmt, "2026-11-14");
  assert.deepEqual(gapText(stale),
    ["Cost from 5 Nov 2026, older than the 12 Nov 2026 holdings"]);
  const even = importAccountGaps(account({ meta: meta({ holdings_source: "cas",
    holdings_as_of: "2026-11-12", cost_source: "motilal", cost_as_of: "2026-11-12" }) }),
    [{ ...row(1), cost_paise: 100 }], fmt, "2026-11-14");
  assert.deepEqual(even.gaps, []);
});

test("a bond with no coupon and no maturity is named once", () => {
  const gaps = importAccountGaps(account({ meta: meta({ holdings_source: "cas",
    holdings_as_of: "2026-10-31" }) }), [
    { security_id: isin(2), label: "TEST BOND", category: "bond", quantity: 10,
      cost_paise: 100, as_of: "2026-10-31" },
    { security_id: isin(3), label: "TEST BOND TWO", category: "bond", quantity: 5,
      cost_paise: 100, as_of: "2026-10-31" },
  ], (value) => value, "2026-11-14");
  assert.deepEqual(gapText(gaps), ["A coupon or maturity is missing on 2 bonds"]);
});

test("one term is a gap: bondAnalytics needs both", () => {
  // A coupon without a date, or a date without a coupon, cannot be estimated
  // and the card cannot compute its anchor.
  const gaps = importAccountGaps(account({ meta: meta({ holdings_source: "cas",
    holdings_as_of: "2026-10-31" }) }), [
    { security_id: isin(2), label: "7.15% TEST BOND", category: "bond", quantity: 1,
      cost_paise: 1, as_of: "2026-10-31" },
    { security_id: isin(3), label: "TEST BOND 15 May 2032", category: "bond", quantity: 1,
      cost_paise: 1, as_of: "2026-10-31" },
  ], (value) => value, "2026-11-14");
  assert.deepEqual(gapText(gaps), ["A coupon or maturity is missing on 2 bonds"]);
});

test("a matured or disposed row is history, not a gap", () => {
  const matured = { security_id: isin(2), label: "TEST BOND 15 May 2020", category: "bond",
    quantity: 10, as_of: "2026-10-31" };
  const sold = { ...matured, security_id: isin(3), quantity: 0, disposed_at: "2026-06-01" };
  const gaps = importAccountGaps(account({ meta: meta({ holdings_source: "cas",
    holdings_as_of: "2026-10-31" }) }), [matured, sold], (value) => value, "2026-11-14");
  assert.deepEqual(gaps.gaps, []);
});

test("a typed account is offered what it could add, not told what is missing", () => {
  const gaps = importAccountGaps(account({ meta: "" }), [
    { security_id: isin(1), label: "TEST EQUITY", category: "equity", quantity: 5,
      as_of: "2026-10-01" },
    { security_id: isin(2), label: "TEST BOND", category: "bond", quantity: 10,
      as_of: "2026-10-01" },
  ], (value) => value, "2026-11-14");
  assert.equal(gaps.manual, true);
  assert.deepEqual(gapText(gaps),
    ["Could add cost for 2 holdings", "Could add the missing coupon or maturity for 1 bond"]);
  for (const gap of gaps.gaps) assert.doesNotMatch(gap.text, /^No /);
});

test("a typed account with dated rows is not called broker-only", () => {
  // A row date must not turn "no report yet" into a broker's name. The broker
  // pill and its warning are for an account a file actually named.
  const typed = importAccountSummary(account({ meta: "" }),
    [{ security_id: isin(1), quantity: 5, as_of: "2026-10-01" }],
    (value) => value, "2026-11-14");
  assert.equal(typed.label, "Holdings");
  assert.equal(typed.brokerOnly, false);
  const filed = importAccountSummary(account({ meta: meta({ holdings_source: "zerodha",
    holdings_as_of: "2026-10-01" }) }),
    [{ security_id: isin(1), quantity: 5, as_of: "2026-10-01" }], (value) => value,
    "2026-11-14");
  assert.equal(filed.label, "Broker-only", "a broker file still names its account");
});

test("a row a statement named is not a typed account", () => {
  // cas-apply stamps value_source and leaves the row source empty. That is
  // provenance, so the account is not hand-typed just because its meta is thin.
  const gaps = importAccountGaps(account({ meta: "" }),
    [{ ...row(1), cost_paise: 100, value_source: "CAS" }], (value) => value, "2026-11-14");
  assert.equal(gaps.manual, false);
  assert.deepEqual(gaps.gaps, []);
});

test("a hand-entered or fetched value does not file a typed account", () => {
  const typed = account({ meta: "" });
  const manual = [{ security_id: isin(2), label: "TEST BOND", category: "bond",
    quantity: 5, cost_paise: null, value_paise: 2500000, value_source: "Manual",
    as_of: "2026-10-01" }];
  const gaps = importAccountGaps(typed, manual, (value) => value, "2026-11-14");
  assert.equal(gaps.manual, true);
  assert.deepEqual(gapText(gaps),
    ["Could add cost for 1 holding", "Could add the missing coupon or maturity for 1 bond"]);
  assert.equal(bondGapBanner(typed, manual, "2026-11-14").text,
    "1 bond needs cost and terms — import a dealer report",
    "a typed demat is still an import account");
  const bse = [{ ...manual[0], value_source: "BSE" }];
  assert.equal(importAccountGaps(typed, bse, (value) => value, "2026-11-14").manual,
    true, "a fetched price is not a file");
});

test("a CAS row with an empty source is not called unsourced", () => {
  // cas-apply writes every CAS row with an empty row source; the statement is
  // the account's source and the meta line already carries its date.
  const gaps = importAccountGaps(account({ meta: meta({ holdings_source: "cas",
    holdings_as_of: "2026-10-31", identity_source: "cas" }) }),
    [{ ...row(1), cost_paise: 100, value_source: "CAS", source: "" }],
    (value) => value, "2026-11-14");
  assert.deepEqual(gaps.gaps, []);
});

// A CAS-only bond lot: the name, ISIN, units and statement value arrived; the
// cost, coupon and maturity did not.
const bondLot = (n, over = {}) => ({
  security_id: isin(n), label: `TEST BOND ${n}`, category: "bond", quantity: 10,
  value_paise: 2500000, value_source: "CAS", as_of: "2026-10-31", ...over,
});
const filed = account({ meta: meta({ holdings_source: "cas",
  holdings_as_of: "2026-10-31" }) });

test("the banner names sixteen bonds that a dealer report fills", () => {
  const lots = Array.from({ length: 16 }, (_, index) => bondLot(index + 20));
  const banner = bondGapBanner(filed, lots, "2026-11-14");
  assert.equal(banner.count, 16);
  assert.equal(banner.text,
    "16 bonds need cost and terms — import a dealer report");
  const singular = bondGapBanner(filed, [bondLot(21)], "2026-11-14");
  assert.equal(singular.text, "1 bond needs cost and terms — import a dealer report");
});

test("the banner is quiet when there is nothing a report can fill", () => {
  assert.equal(bondGapBanner(filed, [], "2026-11-14"), null);
  const complete = [bondLot(20, { cost_paise: 1000,
    label: "7.15% TEST BOND 15 May 2030" })];
  assert.equal(bondGapBanner(filed, complete, "2026-11-14"), null);
  const matured = [bondLot(21, { label: "TEST BOND 15 May 2020" })];
  assert.equal(bondGapBanner(filed, matured, "2026-11-14"), null,
    "a matured lot is awaiting payment, not work");
});

test("the banner says which input is missing when the lots disagree", () => {
  const mixed = [
    bondLot(20, { label: "7.15% TEST BOND 15 May 2030" }),
    bondLot(21, { cost_paise: 1000 }),
  ];
  assert.equal(bondGapBanner(filed, mixed, "2026-11-14").text,
    "2 bonds need cost or terms — import a dealer report");
  const costOnly = [bondLot(20, { label: "7.15% TEST BOND 15 May 2030" })];
  assert.equal(bondGapBanner(filed, costOnly, "2026-11-14").text,
    "1 bond needs cost — import a dealer report");
  const termsOnly = [bondLot(21, { cost_paise: 1000 })];
  assert.equal(bondGapBanner(filed, termsOnly, "2026-11-14").text,
    "1 bond needs terms — import a dealer report");
});

test("a typed demat is an import account and gets the banner", () => {
  const typed = account({ meta: "" });
  const lots = [bondLot(20, { value_source: "", source: "" })];
  assert.equal(bondGapBanner(typed, lots, "2026-11-14").text,
    "1 bond needs cost and terms — import a dealer report");
});

test("a bonds portfolio gets the banner, a cost-only record does not", () => {
  const bonds = account({ id: "bonds-1", category: "bonds", subtype: "bond" });
  assert.equal(bondGapBanner(bonds, [bondLot(20)], "2026-11-14").text,
    "1 bond needs cost and terms — import a dealer report");
  const cost = account({ id: "cost-1", category: "bonds", subtype: "bond",
    meta: meta({ cost_only: true }) });
  assert.equal(bondGapBanner(cost, [bondLot(20)], "2026-11-14"), null);
});

test("the import gate follows the account, not the category", () => {
  assert.deepEqual(bondImportOf(account({ id: "demat-1", category: "demat" }),
    "demat-1"), { importable: true, importTarget: "demat-1", importVia: "broker" });
  assert.deepEqual(bondImportOf(account({ id: "typed-1", category: "demat",
    meta: "" }), "typed-1"),
  { importable: true, importTarget: "typed-1", importVia: "broker" });
  assert.deepEqual(bondImportOf(account({ id: "bonds-1", category: "bonds",
    subtype: "bond" }), "bonds-1"),
  { importable: true, importTarget: "bonds-1", importVia: "page" });
  assert.deepEqual(bondImportOf(account({ id: "cost-1", category: "bonds",
    subtype: "bond", meta: meta({ cost_only: true }) }), "cost-1"),
  { importable: false, importTarget: "", importVia: "page" });
});

test("a purchase yield alone is not a coupon in the gap list", () => {
  const gaps = importAccountGaps(filed, [bondLot(20, { cost_paise: 1000,
    label: "TEST BOND", yield_bps: 900 })], (value) => value, "2026-11-14");
  assert.deepEqual(gapText(gaps), ["A coupon or maturity is missing on 1 bond"]);
});

test("the disclosure prints the account sentences before the bond rows", () => {
  // The page's initial import gaps and the account card's sentences are one
  // function, so the two screens cannot drift.
  const lots = [bondLot(20), bondLot(21)];
  const gaps = importAccountGaps(filed, lots, (value) => value, "2026-11-14");
  assert.deepEqual(gaps.gaps.map((gap) => gap.text),
    ["No cost on 2 holdings", "A coupon or maturity is missing on 2 bonds"]);
  const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const card = html.slice(html.indexOf("function holdingsCard"),
    html.indexOf("// A demat account's holdings arrive"));
  assert.match(card, /const importGaps = importAccountGaps\(account, rows, dateLabel,\n\s*new Date\(\)\.toISOString\(\)\.slice\(0, 10\),\n\s*\{ accounts: window\.bpGapAccountRows \|\| \[\],/);
  assert.match(card, /const attention = importGaps\.gaps/);
  assert.match(card, /attention\.map\(\(gap\) =>/);
  assert.match(card, /esc\(gap\.text\)/);
  assert.match(card, /needWord\[missing\[0\]\]/,
    "the disclosure names only the first missing fact");
  assert.doesNotMatch(card, /missing\.map\(/,
    "a bond is not listed with every missing fact at once");
  assert.ok(card.indexOf("attention.map") < card.indexOf("needRows.map"),
    "the account sentences lead the per-bond rows");
});

test("the holdings card owns one status line, its disclosure and the summary", () => {
  const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const card = html.slice(html.indexOf("function holdingsCard"),
    html.indexOf("// A demat account's holdings arrive"));
  assert.match(html, /function holdingsCard\(allRows, assetId, account\)/);
  assert.match(html, /holdingsCard\(shown, assetId, asset\)/);
  assert.match(html, /holdingsCard\(list, assetId, asset\)/);
  const sort = html.slice(html.indexOf("window.bpBondSort"),
    html.indexOf("// One press for the whole portfolio"));
  assert.match(sort, /window\.bpAssetsForFocus \|\| \[\]\)\.find/,
    "a re-render looks the account up again");
  assert.match(card, /const need = bondNeedsDetails\(rows\)/);
  assert.match(card, /const needCount = need\.need/);
  assert.match(card, /const statusText = `\$\{s\.count\} holding/);
  assert.match(card, /<details class="hold-needs needs-details">/);
  assert.match(card, /<summary><span>\$\{statusText\}<\/span>/);
  assert.match(card, /onclick="bpBondFetchAll\(\$\{jsArg\(assetId\)\}\)">\$\{fetching \? "Fetching…" : "Fetch online"\}<\/button>/);
  assert.match(card, /<button class="btn" onclick="\$\{importAction\}">Import<\/button>/);
  assert.doesNotMatch(card, /bondGapBannerHtml/, "the banner is gone");
  assert.doesNotMatch(card, /const banner = /, "no second gap sentence survives");
  assert.doesNotMatch(card, /Which bonds need details\?/,
    "the second overlapping line is gone");
  assert.doesNotMatch(card, /needsFetch/, "the old flag is gone");
  assert.match(card, /const importOf = bondImportOf\(account, assetId\)/);
  assert.match(card, /const \{ importTarget, importVia \} = importOf/);
  assert.match(card, /const atCost = assetAtCost\(account\)/,
    "the card follows the account's at-cost measure");
  assert.match(card, /atCost: atCost \|\| \(v\.value === null && v\.cost !== null\)/,
    "a cost-only lot stays at cost when a neighbour has a price");
  assert.match(card, /id="bond-fetch-btn"/, "Fetch online stays in the header");
  assert.match(card, /id="holding-select-toggle"/, "holdings can be ticked");
  assert.match(card, /summaryFigures/);
  assert.match(card, /data-empty="true"/, "an empty summary bar drops its chrome");
  assert.match(card, /bondCoverageText\(summary\.costed, summary\.count, "costed"\)/);
  assert.match(card, /class="bs-scope"/);
  assert.match(card, /data-scope="true"/);
  const disclosure = card.indexOf("<details class=\"hold-needs");
  const summary = card.indexOf("${summaryBar}");
  assert.ok(disclosure > -1 && summary > disclosure,
    "the summary bar follows the one disclosure");
  const css = html.slice(0, html.indexOf("</style>"));
  assert.match(css, /\.bond-gap-line\{[^}]*font-size:13\.5px/);
  assert.match(css, /\.hold-needs > summary\{[^}]*border-radius:9px/);
  assert.match(css, /\.bond-summary\[data-empty="true"\]\{position:static;border:0;background:none;padding:0;justify-content:flex-end\}/);
  assert.match(css, /\.bond-summary\[data-scope="true"\]\{flex-wrap:wrap\}/);
  assert.match(css, /\.bond-summary \.bs-scope\{[^}]*font-size:11px/);
  assert.match(css, /\.bond-matured-gap\{[^}]*font-size:12px/);
});

test("the guide names three reports and claims nothing live", () => {
  assert.equal(IMPORT_REPORT_GUIDE.sources.length, 3);
  const names = IMPORT_REPORT_GUIDE.sources.map((source) => source.source).join("|");
  assert.match(names, /CAS/);
  assert.match(names, /Broker holdings report/);
  assert.match(names, /Transaction statement/);
  assert.match(IMPORT_REPORT_GUIDE.note, /month-end quantities/);
  assert.match(IMPORT_REPORT_GUIDE.note, /on your schedule/);
  assert.doesNotMatch(IMPORT_REPORT_GUIDE.note, /live|real-time|automatic/i);
});

test("the accounts card names gaps and holds one closed guide", () => {
  const render = between("function bpImportAccountsHtml", "function bpImportAccountsRender");
  assert.match(render, /importAccountGaps\(row\.account, row\.holdings, dateLabel,\n\s*new Date\(\)\.toISOString\(\)\.slice\(0, 10\),\n\s*\{ accounts: state\.accountRows,/);
  assert.match(render, /import-account-gap/);
  assert.match(render, /<summary>Which report\?<\/summary>/);
  assert.match(render, /IMPORT_REPORT_GUIDE\.sources/);
  assert.match(render, /!gap\.manual && gap\.gaps\.length/,
    "the guide appears only when a file can fill a gap");
  assert.equal((html.match(/Which report\?/g) || []).length, 1,
    "one disclosure on the card, not one per account");
});

// --- one plan per resolved account ------------------------------------------

test("the inbox groups resolved files into plans, not family bundles", () => {
  const prepare = between("async function bpImportInboxPrepare", "function bpImportInboxEntryError");
  assert.match(prepare, /state\.plans = bpImportPlans\(/,
    "the prepare step regroups once resolution has run");
  const plans = between("function bpImportPlans", "async function bpImportInboxPrepare");
  assert.match(plans, /groupResolvedPlans\(/,
    "the grouping key is the account each file resolved to");
  assert.match(html, /function bpImportPlanForBundles\(/);
});

test("a plan with nothing to write says so on its own row and offers no import", () => {
  const status = between("function bpImportPlanStatus", "function bpImportPlanAccountDetails");
  assert.match(status, /if \(plan\.noWork\)/);
  assert.match(status, /label: "Nothing new"/);
  assert.match(status, /plan\.noWorkCopy\?\.reason/);
  assert.match(html, /const noWork = !splitCas && !extraBlocked/);
  assert.match(html, /const removal = bpImportRemovals\(head\)/);
  assert.match(html, /\+ \(composed\.summary\.ask \|\| 0\) \+ removal\.count/);
  assert.match(html, /writes === 0 && !identityChange/);
  const actions = between("function bpImportPlanActions", "function bpImportPlanRowHtml");
  assert.doesNotMatch(actions, /status\.key === "empty"[\s\S]{0,80}btn primary/,
    "a plan with nothing to write never gets an Import action");
});

test("the pending card has one reason, one row per decision, and no not-change block", () => {
  const card = between("function bpImportPlanHtml", "function bpImportInboxSettleStatus");
  assert.match(card, /<summary>More<\/summary>/);
  assert.doesNotMatch(card, /What will not change/,
    "the not-change block is gone from the card");
  assert.doesNotMatch(card, /Other accounts with overlapping ISINs/,
    "the chosen account row already says which account changes");
  assert.match(card, /bpImportDecisionsHtml\(askItems\)/);
  assert.match(card, /import-reason/);
  assert.match(card, /Use the file's values · \$\{summary\.ask\}/);
});

test("a decision row is a name with one line per changed field", () => {
  const fields = between("function bpImportDecisionField", "function bpImportDecisionFact");
  assert.match(fields, /quantity: "Quantity"/);
  assert.match(fields, /cost: "Cost"/);
  assert.match(fields, /purchase: "Date bought"/);
  const fact = between("function bpImportDecisionFact", "function bpImportDecisionFactText");
  assert.match(fact, /"Not recorded"/, "an empty left side is named");
  assert.match(fact, /"Not in file"/, "an empty right side is named");
  assert.match(fact, / → \$\{to\}/, "the arrow is spaced, never glued to a dash");
  const row = between("function bpImportDecisionRow", "function bpImportDecisionDetail");
  assert.match(row, /import-decision-facts/);
  assert.match(row, /import-decision-label/);
  assert.match(row, /import-decision-value/);
  assert.doesNotMatch(row, /import-decision-line/,
    "the one-line grid that clipped long values is gone");
  const detail = between("function bpImportDecisionParts", "function bpImportDecisionRow");
  assert.match(detail, /source/);
  assert.match(detail, /fromSource/);
  assert.match(detail, /asOf/);
  assert.match(detail, /label/);
});

test("a small update set names the rows instead of a bare count", () => {
  const names = between("function bpImportPlanUpdateNames", "function bpImportReceiptsHtml");
  assert.match(names, /names\.length <= 3/);
  assert.match(names, /Update \$\{count\}: \$\{names\.join\(", "\)\}/);
  assert.match(names, /length <= 48/);
  assert.match(names, /names.join\(", "\)/,
    "a hidden list is still spelled out in the disclosure");
});

test("a broker file with no match attaches to its broker's demat instead of creating one", () => {
  const resolve = between("function bpImportResolveBroker", "function bpImportResolveCas");
  assert.match(resolve, /brokerDematAccounts\(bundle\.family, accounts\)/);
  assert.match(resolve, /brokerAccount: true/);
  assert.match(resolve, /bundle\.create = bundle\.canCreate && !!bundle\.base/);
  assert.match(html, /Attach to \$\{label\}/);
});

test("the file line names both formats when one tradebook arrived twice", () => {
  assert.match(html, /duplicateFileLabel\(file\)/);
  assert.match(html, /const meta = \(file\.duplicates \|\| \[\]\)\.length/);
});

test("dropping one format drops the copy it was folded into", () => {
  const helper = between("function bpImportBundleEntryIds",
    "function bpImportBrokerContribution");
  assert.match(helper, /file\.duplicates/);
  const drop = between("window.bpImportDropPlan", "function bpImportScrollBehavior");
  assert.match(drop, /bpImportBundleEntryIds\(bundles\)/);
  const entry = between("window.bpImportDropEntry", "window.bpImportInboxRetry");
  assert.match(entry, /bpImportBundleEntryIds\(bundles\)/);
  assert.match(entry, /duplicate\.entryId/);
});

test("a matched row's account line is the control that can change it", () => {
  const row = between("function bpImportPlanRowHtml", "function bpImportLooseType");
  assert.match(row, /bpImportAccountControlHtml\(bundle, target\)/);
  const control = between("function bpImportAccountControlHtml",
    "function bpImportPlanStatus");
  assert.match(control, /<details class="import-row-account-control">/);
  assert.match(control, /<span class="import-row-account">/);
  assert.match(control, /bpImportAccountMenuHtml\(bundle\)/);
  const menu = between("function bpImportSingleAccountMenu",
    "function bpImportAccountMenuHtml");
  assert.match(menu, /creating: true/);
  assert.match(menu, /bpImportAccountOptionHtml/);
  const choose = between("window.bpImportChoose = async", "window.bpImportAccept");
  assert.match(choose, /delete state\.acceptAsk\[bundle\.key\]/,
    "a new target cannot inherit an answer for the old one");
});

test("the chosen account is a compact line that says Change", () => {
  const control = between("function bpImportAccountControlHtml", "function bpImportPlanStatus");
  assert.match(control, /<details class="import-row-account-control">/);
  assert.match(control, /class="import-row-change"><span class="import-row-change-closed">Change</);
  assert.match(control, /class="import-row-open-label">Choose the account</);
  assert.doesNotMatch(control, /sr-only">Change/, "the word is visible now");
  assert.doesNotMatch(control, /import-pill good">Recommended/,
    "a settled match no longer marks a choice");
  const summary = html.match(/\.import-row-account-control summary\{([^}]*)\}/);
  assert.ok(summary);
  assert.match(summary[1], /border:0/,
    "the settled line is not a card");
  assert.match(summary[1], /border-radius:0/);
  assert.match(html, /\.import-row-account-control\{[^}]*margin-top:6px/,
    "the settled line sits under the meta");
  assert.match(html, /\.import-row-account-control \.import-row-account\{[^}]*white-space:normal/,
    "the settled account name may take a second line");
  assert.doesNotMatch(html, /\[open\] summary::before\{[\s\S]*?background:var\(--green\)/,
    "opening adds no second green mark");
});

test("both choosers print the same option row", () => {
  const option = between("function bpImportAccountOptionHtml",
    "function bpImportSingleAccountMenu");
  assert.match(option, /import-pill good">Recommended/);
  assert.match(option, /chosen \? "Selected" : ""/);
  assert.match(option, /import-choice-check/, "the chosen row carries a check, not a border");
  assert.match(option, /import-choice-footer/);
  assert.match(option, /import-choice-use/);
  assert.match(option, /Use this account/);
  assert.match(option, /suggested \? "primary" : "ghost"/,
    "the recommended option is the primary action");
  assert.match(option, /import-choice-footer[\s\S]*bpImportChoiceHoldingsHtml\(match, bundle\)/,
    "View holdings sits beside the select action");
  assert.doesNotMatch(option, /Current/, "a choice is not a stored state");
  const menu = between("function bpImportSingleAccountMenu",
    "function bpImportAccountMenuHtml");
  assert.match(menu, /bpImportAccountOptionHtml/);
  assert.doesNotMatch(menu, /listbox/, "the menu keeps the bordered rows");
  const first = between("function bpImportMatchHtml", "function bpImportCasAccountsHtml");
  assert.match(first, /bpImportAccountOptionHtml/);
  assert.doesNotMatch(first, /Best match/, "one word for the suggestion");
  assert.doesNotMatch(html, /import-account-listbox\{/, "the borderless menu is gone");
});

test("the pending chooser asks once, in body ink", () => {
  const status = between("function bpImportPlanStatus", "function bpImportPlanAccountDetails");
  assert.match(status, /const radio = bpImportAccountRadioChoice\(bundle\)/);
  assert.match(status,
    /note: radio \? "Which account holds this file\?" : "Choose an account for this file\."/);
  assert.match(status, /noteDetail: radio \? "" : count > 1/,
    "the radio list has no second count line");
  const details = between("function bpImportPlanAccountDetails",
    "function bpImportPlanReviewDetails");
  assert.match(details, /<div class="import-row-account-picker">/);
  assert.match(details, /bpImportAccountRadioListHtml\(bundle, plan\.key\)/);
  assert.doesNotMatch(details, /<summary>Choose the account<\/summary>/,
    "the chooser is not a second prompt");
  assert.match(html, /\.import-row-note\.prompt\{[^}]*color:var\(--ink\)/);
  assert.match(html, /\.import-row-note-detail\{[^}]*color:var\(--muted\)/);
});

test("the pending account chooser is a preselected radio list with one press", () => {
  const list = between("function bpImportAccountRadioListHtml",
    "function bpImportAccountOptionHtml");
  assert.match(list, /role="radiogroup"/);
  assert.match(list, /selectedId = bpImportPendingTargetId\(bundle\)/);
  assert.match(list, /bpImportAccountRadioRowHtml/);
  const row = between("function bpImportAccountRadioRowHtml",
    "function bpImportAccountRadioListHtml");
  assert.match(row, /type="radio"/);
  assert.match(row, /<label class="import-account-radio">/,
    "each row is one label");
  assert.match(row, /selected \? " checked" : ""/);
  assert.match(row, /import-pill good">Recommended/);
  assert.match(row, /bpImportChoiceHoldingsHtml\(match, bundle\)/);
  assert.doesNotMatch(row, /import-choice-use|bpImportAccountOptionHtml/,
    "the pending row has no per-row write");
  const pending = between("function bpImportPendingTargetId", "function bpImportRadioPressText");
  assert.match(pending, /bpImportSuggestedId\(bundle\)/,
    "the recommended account is the preselection");
  assert.match(pending, /state\.pendingTargets/);
  const actions = between("function bpImportPlanActions", "function bpImportPlanRowHtml");
  assert.match(actions, /import-radio-press/);
  assert.match(actions, /bpImportRadioImport\(/);
  const press = between("window.bpImportRadioImport", "// The row's Create");
  assert.match(press, /state\.choices\[bundleKey\] = target/);
  assert.match(press, /bpImportInboxPrepare/);
  assert.match(press, /bpImportApplyPlan/);
  assert.match(press, /entry\.key === bundleKey/,
    "the merged plan is found by the stable bundle key");
  const pick = between("window.bpImportRadioPick", "window.bpImportRadioImport");
  assert.match(pick, /pendingTargets\[choiceKey\]/);
  assert.doesNotMatch(pick, /bpImportInboxPrepare|bpImportApplyPlan/,
    "moving the radio does not write");
  assert.match(html, /\.import-account-radio-row:focus-within\{[^}]*outline:2px solid/);
  assert.match(html, /\.import-account-radio-row\.on\{[^}]*border-color:var\(--muted\)/);
  assert.match(html, /\.import-radio-press\{[^}]*min-height:44px/);
});

test("the account chooser carries no demat comparison or warning", () => {
  assert.doesNotMatch(html, /bpImportDematWarning|bpImportDematEvidence|bpImportDematGap/,
    "the chooser no longer compares account numbers");
  assert.doesNotMatch(html, /import-choice-warning/,
    "the amber demat warning is gone");
  assert.doesNotMatch(html, /bpImportCreateSourceLine/,
    "the New account row carries no demat description");
  const row = between("function bpImportAccountRadioRowHtml",
    "function bpImportAccountRadioListHtml");
  assert.match(row, /`\$\{rowCount\} holding\$\{rowCount === 1 \? "" : "s"\}`/,
    "the New account row says only what it would hold");
  assert.doesNotMatch(row, /Demat|From this file|sourceLine/);
  const press = between("function bpImportRadioPressText",
    "function bpImportAccountRadioRowHtml");
  assert.match(press, /"Create a new account and import"/);
});

test("Remove sits in the row header, not under the menu", () => {
  const row = between("function bpImportPlanRowHtml",
    "function bpImportPasswordRowHtml");
  assert.match(row,
    /<div class="import-row-head">[\s\S]*?import-row-remove[\s\S]*?import-row-pill/);
  const actions = between("function bpImportPlanActions", "function bpImportPlanRowHtml");
  assert.doesNotMatch(actions, /import-row-remove/);
});

test("the import cards cap on a wide desktop", () => {
  assert.match(html,
    /@media \(min-width:1100px\)\{[\s\S]*?\.import-shell, \.import-queue-card\{max-width:760px\}/,
    "the row and the source tiles stop at a readable column");
});

test("a broker file that matches something can still start a new account", () => {
  const broker = between("function bpImportResolveBroker", "function bpImportResolveCas");
  assert.match(broker, /bundle\.createOffered = !!bundle\.base/);
  assert.match(broker, /targetId \|\| \(bundle\.createOffered && createChoice\)/);
  const menu = between("function bpImportSingleAccountMenu",
    "function bpImportAccountMenuHtml");
  assert.match(menu, /!!bundle\.createOffered && \(bundle\.rows \|\| \[\]\)\.length > 0/,
    "a matched broker file offers Create when it has a row to put there");
  assert.match(html, /Create a new account/);
});

test("a CAS create answer is not taken back by the automatic match", () => {
  const cas = between("function bpImportResolveCas", "async function bpImportInboxPrepare");
  assert.match(cas, /if \(!createChoice && !targetId && match\.identityId\)/,
    "the identity fallback must not override an explicit Create");
  assert.match(cas, /if \(!createChoice && !targetId && match\.attachId\)/,
    "the attach fallback must not override an explicit Create");
});

test("a CAS demat already on file is not offered a second account under the same id", () => {
  const menu = between("function bpImportSingleAccountMenu",
    "function bpImportAccountMenuHtml");
  assert.match(menu, /!target\?\.targetId && \(target\?\.rows \|\| \[\]\)\.length > 0/,
    "the BO ID is the account identity, so Create only applies when nothing carries it");
});

test("the change menu adds depository accounts, not bond portfolios", () => {
  const candidates = between("function bpImportAccountCandidates",
    "function bpImportChoiceEvidence");
  assert.match(candidates, /!isDepositoryAccount\(row\.account\)/,
    "a bond portfolio cannot receive a demat snapshot");
});

test("the inbox renders one row per file and one confirmation per plan", () => {
  const render = between("function bpImportInboxRender", "function bpImportBatchState");
  assert.match(render, /plan\.files\.map\(\(file, index\)/);
  assert.match(render, /bpImportPlanRowHtml\(plan, file, index === 0\)/);
  assert.equal(/bpImportApplyBundle/.test(html), false,
    "the per-family-bundle confirmation is gone");
  const apply = between("window.bpImportApplyPlan = async", "window.bpImportApplyAll");
  assert.match(apply, /for \(const extra of plan\.extras\)/);
  assert.match(apply, /bpImportApplyBroker\(/);
});

test("a plan checks every file before the head writer runs", () => {
  const apply = between("window.bpImportApplyPlan = async", "window.bpImportApplyAll");
  const guard = apply.indexOf("bpImportPlanBlockedReceipt(plan)");
  const write = apply.indexOf("bpImportApplyCas(plan.head");
  assert.ok(guard >= 0, "the plan has a blocked-file pre-flight");
  assert.ok(write > guard, "the pre-flight runs before any writer");
  assert.match(apply, /Nothing was written/);
});

test("a plan's extra receipt is planned after the head file's rows", () => {
  const plans = between("function bpImportPlanForBundles", "function bpImportPlans");
  assert.match(plans, /planImportChains\(\{/);
  assert.match(plans, /extras/);
});

// --- a statement with movements stays its own card --------------------------

test("the inbox locks a statement that records movements", () => {
  const plans = between("function bpImportPlans", "async function bpImportInboxPrepare");
  assert.match(plans, /locked:/,
    "a statement with movements is locked out of a broker's plan");
  assert.match(plans, /base\?\.parsed\?\.transactions/);
  assert.match(html, /import it first to keep its cost on the disposal/);
});

test("the card shows every ask it can accept", () => {
  const asks = between("function bpImportAskDecisions", "function bpImportPlanAskItems");
  assert.doesNotMatch(asks, /\.slice\(/, "the head's ask list is not truncated");
  const planAsks = between("function bpImportPlanAskItems", "function bpImportDecisionsHtml");
  assert.doesNotMatch(planAsks, /\.slice\(/, "the extras' ask list is not truncated");
});

test("the card counts the net plan change, not the sum of its files", () => {
  const items = between("function bpImportPlanItems", "function bpImportReceiptsHtml");
  assert.match(items, /const net = plan\.net \|\| \{\}/);
  assert.match(items, /net\.added/);
  assert.match(items, /net\.updated/);
  assert.match(items, /net\.history/);
  assert.match(items, /plan\.removals/);
  assert.match(items, /bpImportRemovalLine\(plan\)/,
    "the removal the writer will perform is a named line, not a hidden count");
  assert.doesNotMatch(items, /summary\.added|summary\.updated|summary\.history/,
    "the headline is the net, not the summed receipts");
  assert.equal(/adds \$\{summary\.added\}|updates \$\{summary\.updated\}/.test(items), false,
    "per-file lines do not repeat additive counts");
});

test("the card and the receipt count every account the plan writes", () => {
  const plans = between("function bpImportPlanForBundles", "function bpImportPlans");
  // A folio that is kept or still undecided writes no account, so it must not
  // inflate the count.
  assert.match(plans, /statementAccounts\(\(head\.casTargets \|\| \[\]\)\.filter/);
  assert.match(plans, /target\.action !== "kept" && target\.action !== "decide"/);
  assert.match(html, /plan\.accountCount > 1/);
  const apply = between("window.bpImportApplyPlan = async", "window.bpImportApplyAll");
  assert.match(apply, /plan\.accountCount > 1/);
});

test("a movement statement's card is gated on the broker that funds its disposal", () => {
  const plans = between("function bpImportPlans", "async function bpImportInboxPrepare");
  assert.match(plans, /movementGate\(\{/);
  assert.match(plans, /plan\.gate = /);
  assert.match(plans, /if \(plan\.gate\) plan\.ready = false/);
  assert.match(plans, /eventPlan\?\.rows/, "the gate reads the disposal the writer will make");
  assert.match(plans, /row\.disposed_at/);
  assert.match(plans, /!target\.plan\?\.identityOnly/);
  assert.match(plans, /accountId: target\.targetId/);
  assert.match(html, /function bpImportPlanChanges/);
  assert.match(html, /function bpImportPlanDateBlocked/);
  assert.match(html, /Import the \$\{esc\(plan\.gate\.label\)\} report first/);
  assert.match(html, /bpImportGoToPlan/);
  const apply = between("window.bpImportApplyPlan = async", "window.bpImportApplyAll");
  assert.match(apply, /if \(plan\.gate\)/);
});

test("the batch imports only the rows that are ready and reports each one", () => {
  const batch = between("window.bpImportQueueImport = async", "// One password gate exists");
  assert.match(batch, /filter\(\(plan\) => plan\.ready && !plan\.noWork\)/);
  assert.match(batch, /filter\(\(entry\) =>\s*entry\.status === "ready" && !entry\.duplicateOf\)/);
  assert.match(batch, /await window\.bpBatchImport\?\.\(\)/);
  assert.match(batch, /await window\.bpImportApplyPlan\(plan\.key, \{ silent: true \}\)/);
  const receipt = between("const receipt = bpImportReceipt", "if \(!opts.silent\)");
  assert.match(receipt, /state\.receipts\.push/);
});

const batchPlan = (key) => ({ key, ready: true, noWork: false,
  files: [{ entryId: `${key}-file` }] });

function batchHarness(plans, apply, { banks = [], importBanks } = {}) {
  const state = { plans, entries: [], receipts: [], batchBusy: false,
    message: "", messageKind: "" };
  const status = (text, kind = "") => {
    state.message = text || "";
    state.messageKind = kind;
  };
  const window = { bpBatch: { entries: banks },
    bpBatchImport: importBanks || (async () => {}), bpImportApplyPlan: apply };
  const helpers = between("function bpImportReceiptNoChange",
    "function bpImportHistoryRowHtml");
  const source = between("window.bpImportQueueImport = async",
    "// One password gate exists");
  const factory = new Function("window", "bpImportInboxState", "bpImportInboxStatus",
    "bpImportInboxRender", `${helpers}
      ${source}
      return window.bpImportQueueImport;`);
  return { state, status, run: factory(window, () => state, status, () => {}) };
}

test("a batch does not call a file imported when its receipt says Nothing added", async () => {
  const batch = batchHarness([batchPlan("kept")], async () => {
    batch.state.receipts.push({ name: "cas.pdf", headline: "Nothing added",
      facts: ["Folio …1234 kept; the manual total stays"] });
  });
  await batch.run();
  assert.equal(batch.state.message, "1 file finished with nothing added.");
});

test("a batch reports the write and the no-change finish in one line", async () => {
  const batch = batchHarness([batchPlan("write"), batchPlan("kept")], async (key) => {
    batch.state.receipts.push(key === "write"
      ? { name: "tradebook.xlsx", headline: "3 holdings into Demat · Zerodha" }
      : { name: "cas.pdf", headline: "Nothing added", facts: ["Folio …1234 kept"] });
  });
  await batch.run();
  assert.equal(batch.state.message, "1 file imported. 1 finished with nothing added.");
});

test("a batch does not call a bank file imported when it inserted nothing", async () => {
  const bank = { name: "statement.csv", status: "ready", result: null };
  const batch = batchHarness([], async () => {}, {
    banks: [bank],
    importBanks: async () => {
      bank.status = "done";
      bank.result = { inserted: 0, duplicates: 3 };
    },
  });
  await batch.run();
  assert.equal(batch.state.message, "1 file finished with nothing added.");
});

test("a batch keeps the writer's specific refusal", async () => {
  const batch = batchHarness([batchPlan("movement")], async () => {
    batch.status("The statement's movement has no account or folio that can record it. "
      + "Add its account, then import again.", "bad");
  });
  await batch.run();
  assert.match(batch.state.message, /movement has no account or folio/);
  assert.doesNotMatch(batch.state.message, /Nothing was imported\. Check the rows\./);
  assert.equal(batch.state.messageKind, "bad");
});

test("a batch keeps a plan's own nothing-to-change sentence", async () => {
  const sentence = "Nothing to change: every fact in these files is already on the account.";
  const batch = batchHarness([batchPlan("noop")], async () => batch.status(sentence));
  await batch.run();
  assert.equal(batch.state.message, sentence);
});

test("a finished import is a headline and one fact per bullet", () => {
  const source = between("function bpImportReceipt({", "window.bpImportApplyPlan");
  const { bpImportReceipt } = new Function(`${source}
    return { bpImportReceipt };`)();
  const receipt = bpImportReceipt({ live: 17, label: "4 accounts", created: 3,
    facts: ["Folio …3856 adopted into Axis mutual fund",
      "Axis mutual fund manual total replaced by the statement",
      "1 sale or transfer recorded"] });
  assert.equal(receipt.headline, "Created 4 accounts with 17 holdings",
    "a created account is the headline, not a bullet");
  assert.deepEqual(receipt.facts, [
    "Folio …3856 adopted into Axis mutual fund",
    "Axis mutual fund manual total replaced by the statement",
    "1 sale or transfer recorded",
  ], "three one-fact bullets; the creation is not repeated");
  const empty = bpImportReceipt({ live: 0, label: "Demat · X", created: 1 });
  assert.deepEqual(empty.facts, ["1 account created"],
    "an account made with nothing in it keeps the count as a fact");
  const repeat = bpImportReceipt({ live: 2, label: "one account",
    facts: ["2 holdings into one account", "1 account created"] });
  assert.deepEqual(repeat.facts, ["1 account created"],
    "a bullet never repeats the headline");
});

test("a history row keeps the file name, the time, the headline and its bullets", () => {
  const source = [
    between("function bpImportWhen", "function bpImportHistoryRowHtml"),
    between("function bpImportHistoryRowHtml", "function bpImportQueueReceipts"),
  ].join("\n");
  const { bpImportHistoryRowHtml } = new Function("esc", `${source}
    return { bpImportHistoryRowHtml };`)((value) => String(value ?? ""));
  const row = bpImportHistoryRowHtml({ name: "cas-synthetic.pdf",
    at: new Date().toISOString(), headline: "17 holdings into 4 accounts",
    facts: ["3 accounts created"] });
  assert.match(row, /cas-synthetic\.pdf/);
  assert.match(row, /today \d{2}:\d{2}/);
  assert.match(row, /17 holdings into 4 accounts/);
  assert.match(row, /<ul class="import-history-facts"><li>3 accounts created<\/li><\/ul>/);
});

test("a history row that added nothing says No change, not Imported", () => {
  const source = between("function bpImportWhen", "function bpImportQueueReceipts");
  const { bpImportHistoryRowHtml } = new Function("esc", `${source}
    return { bpImportHistoryRowHtml };`)((value) => String(value ?? ""));
  const kept = bpImportHistoryRowHtml({ name: "cas.pdf", at: new Date().toISOString(),
    headline: "Nothing added", facts: ["Folio …1234 kept; the manual total stays"] });
  assert.match(kept, />No change</);
  assert.doesNotMatch(kept, />Imported</);
  const bank = bpImportHistoryRowHtml({ name: "statement.csv",
    at: new Date().toISOString(), headline: "No new transactions into HDFC" });
  assert.match(bank, />No change</);
  const wrote = bpImportHistoryRowHtml({ name: "cas.pdf", at: new Date().toISOString(),
    headline: "3 holdings into Demat · Zerodha" });
  assert.match(wrote, />Imported</);
});

test("the history summary counts finished files, not only writes", () => {
  const source = [
    between("function bpImportWhen", "function bpImportQueueReceipts"),
    between("function bpImportQueueReceipts", "function bpImportQueueCounts"),
  ].join("\n");
  const factory = new Function("esc", "window", "bpImportInboxState",
    "bpImportBankReceipt", `${source}
      return { bpImportQueueReceipts };`);
  const receipts = factory((value) => String(value ?? ""), { bpBatch: { entries: [] } },
    () => ({ receipts: [{ name: "cas.pdf", headline: "Nothing added" }] }),
    () => null);
  const finished = receipts.bpImportQueueReceipts();
  assert.match(finished, /1 finished</);
  assert.doesNotMatch(finished, /1 imported</);
});

test("the bar renders only when a ready file can run", () => {
  const bar = between("function bpImportBatchBarHtml", "function bpImportInboxRender");
  assert.match(bar, /if \(batchPressOwner\(counts, busy\) !== "bar"\) return ""/,
    "a bar with nothing to run is not drawn");
  assert.match(bar, /importButtonLabel\(\{ files: counts\.readyFiles,/,
    "the bar names imports as imports");
  assert.match(bar, /saves: counts\.readySaves \}\)/, "the bar names saves as saves");
  assert.match(bar, /counts\.ready && !busy \? "" : " disabled"/);
  assert.match(bar, /waitingText\(counts\)/);
  const counts = between("function bpImportQueueCounts", "function bpImportBatchBarHtml");
  assert.match(counts, /entry\.status === "locked"/);
  assert.match(counts, /counts\.password/,
    "a locked file is named but never added to the ready count");
  assert.match(counts, /if \(plan\.payout\) counts\.readySaves \+= n;/,
    "a payout save is counted apart from an import");
  assert.match(counts, /else counts\.readyFiles \+= n;/);
});

test("the row's Create writes the account and its rows in one press", () => {
  const actions = between("function bpImportPlanActions", "function bpImportPlanRowHtml");
  assert.match(actions, /bpImportCreateAndImport\(\$\{jsArg\(plan\.key\)\}/,
    "the primary create control is the one-press path");
  assert.match(actions, /and import<\/button>/,
    "the button names the write it performs");
  const handler = between("window.bpImportCreateAndImport", "window.bpImportAccept");
  assert.match(handler, /const choices = Array\.isArray\(choiceKey\) \? choiceKey : \[choiceKey\]/);
  assert.match(handler, /state\.choices\[key\] = "__create__"/);
  assert.match(handler, /await bpImportInboxPrepare\(\)/);
  assert.match(handler, /await window\.bpImportApplyPlan\(after\.key\)/,
    "the same press applies the plan");
  assert.match(handler, /delete state\.acceptAsk\[bundleKey\]/,
    "an accepted difference for another target does not release this write");
});

test("the batch says ready or names the choice", () => {
  const state = between("function bpImportBatchState", "// One password gate");
  assert.match(state, /Ready to import/);
  assert.match(state, /\$\{choices === 1 \? "" : "s"\} need\$\{choices === 1 \? "s" : ""\} a choice/);
  assert.match(state, /nothing to import/);
});

test("the page status names the first missing thing and counts the rest", () => {
  const settle = between("function bpImportPlanMissing", "function bpImportInboxRender");
  assert.match(settle, /Choose an account for \$\{title\}/);
  assert.match(settle, /and \$\{waiting\.length - 1\} more/);
  assert.match(settle, /Add a file to start\./);
  assert.doesNotMatch(settle, /Check the file messages above/,
    "the page never sends the person hunting for a message");
});

test("the card leads with its title, one metric line and one state line", () => {
  const card = between("function bpImportPlanHtml", "function bpImportPlanMissing");
  assert.doesNotMatch(card, /Selection order does not matter|No CAS is needed/,
    "self-description is gone from the card");
  assert.doesNotMatch(card, /plan\.files\.length[\s\S]{0,40}file/,
    "the file count moved behind More");
  assert.match(card, /Nothing is written until you press Import\./,
    "consent stays visible beside the primary action");
  assert.match(card, /<details class="import-change-more"><summary>More<\/summary>/);
});

test("a sold-sale ask keeps its consequence behind the decision", () => {
  const reason = between("function bpImportAskReason", "function bpImportReceiptRole");
  assert.match(reason, /or a recorded sale/);
  const parts = between("function bpImportDecisionParts", "function bpImportDecisionRow");
  assert.match(parts, /sold-conflict/);
  assert.match(parts, /decision\.reason/,
    "the row detail keeps the consequence of accepting a sold decision");
});

test("a plan of one holding says holding, not holdings", () => {
  assert.equal(importPlanPrimary({ family: "cas", planned: 1 }), "Import 1 holding");
  assert.equal(importPlanPrimary({ family: "cas", planned: 3 }), "Import 3 holdings");
  assert.equal(importPlanPrimary({ family: "motilal", planned: 1 }), "Import 1 holding");
  assert.equal(importPlanPrimary({ family: "zerodha", planned: 1 }), "Import 1 equity");
  assert.equal(importPlanPrimary({ family: "zerodha", planned: 2 }), "Import 2 equities");
  assert.equal(importPlanPrimary({ family: "zerodha", planned: 1,
    categories: ["mf"] }), "Import 1 fund");
  assert.equal(importPlanPrimary({ family: "zerodha", planned: 2,
    categories: ["mf"] }), "Import 2 funds");
  assert.equal(importPlanPrimary({ family: "zerodha", planned: 5,
    categories: ["equity", "mf"] }), "Import 5 holdings");
  assert.equal(importPlanPrimary({ family: "motilal", planned: 1, create: true }),
    "Create account and import 1 holding");
  assert.equal(importPlanPrimary({ family: "cas", planned: 0, sales: 1 }), "Record 1 sale");
  assert.equal(importPlanPrimary({ family: "cas", planned: 0, sales: 2 }), "Record 2 sales");
  assert.equal(importPlanPrimary({ family: "cas", identityOnly: true }),
    "Attach identity and fill empty values");
  assert.equal(importPlanPrimary({ family: "cas" }), "Attach identity");
  // A cost basis on a recorded disposal is not a holding, and a plan with
  // nothing to write says so instead of importing zero of them.
  assert.equal(importPlanPrimary({ family: "motilal", soldCost: 1 }),
    "Record the sold cost basis");
  assert.equal(importPlanPrimary({ family: "motilal", soldCost: 2 }),
    "Record the sold cost basis on 2 disposals");
  assert.equal(importPlanPrimary({ family: "motilal", planned: 1, soldCost: 1 }),
    "Import 1 holding");
  assert.equal(importPlanPrimary({ family: "motilal" }), "Nothing to change");
  assert.equal(importPlanPrimary({ family: "motilal", attachIdentity: true }),
    "Attach the account identity");
});

test("a removal-only CAS names the removal in the primary", () => {
  // The inbox label lives beside the card, so the removal branch is here, not
  // inside importPlanPrimary: a CAS plan with zero adds must not fall through
  // to "Attach identity" while it deletes rows.
  const label = between("function bpImportPrimaryLabel", "function bpImportPlanHtml");
  assert.match(label, /Remove \$\{count\} demat holding/);
  assert.match(label, /and remove \$\{count\}/);
  assert.match(label, /and import/);
  assert.match(html, /: plan\.removals \? bpImportPrimaryLabel\(plan, planned\)/);
});

test("a buy-only movement card says movements, not disposals", () => {
  const plans = between("function bpImportPlanForBundles", "function bpImportPlans");
  assert.match(plans, /hasDebit/);
  assert.match(plans, /This statement records movements/);
  assert.match(plans, /This statement records disposals/);
});

test("a demat identity never matches a fund folio by ISIN overlap", () => {
  const folio = account({ id: "folio-1", label: "Test Mutual Fund",
    subtype: "mutual fund", type: "mf", number: "90000001234",
    meta: meta({ folios: ["90000001234"] }), holdings: [row(1)] });
  const file = { accountKey: "1200000012345678", accountKind: "bo",
    rows: [row(1)] };
  assert.deepEqual(accountMatches(file, [folio], { forCas: true }).matches, []);
  // A broker report is a custody report too, so its BO ID cannot land there.
  assert.deepEqual(accountMatches(file, [folio]).matches, []);
});

test("a fund identity never matches a custody account that carries the number", () => {
  const demat = account({ id: "demat-1", subtype: "equity", type: "equity",
    number: "1200000012345678",
    meta: meta({ folios: ["90000001234"] }), holdings: [row(1)] });
  const file = { accountKey: "90000001234", accountKind: "folio",
    rows: [row(1)] };
  assert.deepEqual(accountMatches(file, [demat], { forCas: true }).matches, []);
});

test("a CAS with no readable account number does not attach to a fund account", () => {
  const folio = account({ id: "folio-1", subtype: "mutual fund", type: "mf",
    number: "90000001234", holdings: [row(1)] });
  assert.deepEqual(accountMatches({ rows: [row(1)] }, [folio],
    { forCas: true }).matches, []);
});

test("the shell is one promise, one drop zone and five teaching bubbles", () => {
  const shell = between("const IMPORT_TYPE_GUIDES", "function renderImport");
  for (const label of ["NSDL/CDSL (CAS)", "Zerodha", "Motilal", "ICICI", "DigiFinn"]) {
    assert.ok(shell.includes(`label: "${label}"`), `${label} has a bubble`);
  }
  assert.equal((shell.match(/label: "/g) || []).length, 5, "exactly five bubbles");
  const page = between("function renderImport", "function slug(s)");
  assert.match(page, /class="import-promise"/);
  assert.match(page, /id="import-inbox-files"/);
  assert.match(page, /class="import-bank-hint"/);
  assert.match(page, /id="import-inbox-host"/);
  assert.doesNotMatch(page, /import-intro|Securities accounts|Bank statements<\/h2>/,
    "the old list, account card and second drop zone are gone");
});

test("the five sources wrap into view, led by where to get each statement", () => {
  const page = between("function renderImport", "function slug(s)");
  assert.match(page, /class="import-types-lead"[^>]*>Where to get each\s+statement</);
  assert.match(page, /aria-labelledby="import-types-lead"/);
  assert.doesNotMatch(page, /import-type-logo|guide\.logo/,
    "no chip mark at a size that cannot be read");
  const group = html.match(/\.import-types\{([^}]*)\}/);
  assert.ok(group, "the source group has a rule");
  assert.doesNotMatch(group[1], /overflow-x/, "the source group never scrolls sideways");
  assert.match(group[1], /flex-wrap:wrap/, "above the phone width it still wraps");
  const phone = html.match(/@media \(max-width:640px\)\{\s*\.import-types\{([^}]*)\}/);
  assert.ok(phone, "phones get a grid, not a scroll row");
  assert.match(phone[1], /grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
  assert.match(phone[1], /grid-auto-rows:1fr/,
    "a wrapped label keeps every chip row the same height");
  assert.match(html, /\.import-type:last-child:nth-child\(odd\)\{grid-column:1\/-1\}/,
    "a lone last chip takes the full row");
});

test("a bubble opens one short guide and never filters the drop zone", () => {
  const guide = between("function bpImportTypeGuideHtml", "window.bpImportTypeToggle");
  assert.match(guide, /data-guide="\$\{guide\.key\}" hidden/);
  assert.match(guide, /guide\.steps/);
  assert.match(guide, /guide\.check/);
  assert.match(guide, /Then drop them above/);
  const toggle = between("window.bpImportTypeToggle", "function renderImport");
  assert.match(toggle, /window\.bpImportTypeOpen === key \? "" : key/);
  assert.match(toggle, /aria-expanded/);
  assert.match(toggle, /guide\.hidden = guide\.dataset\.guide !== open/);
  assert.doesNotMatch(toggle, /scrollIntoView/,
    "opening a guide never scrolls a source into view");
  assert.doesNotMatch(toggle, /import-inbox-files|files|accept=/,
    "a bubble never changes what the drop zone accepts");
});

test("every guide link is the primary button, arrow kept, new tab", () => {
  const guide = between("function bpImportTypeGuideHtml", "window.bpImportTypeToggle");
  assert.match(guide, /<a class="btn primary" href="\$\{esc\(href\)\}" target="_blank"/);
  assert.match(guide, /rel="noopener">\$\{esc\(label\)\}<\/a>/);
  assert.doesNotMatch(html, /\.import-type-links a\{/,
    "the guide row has no text-link rule");
  const row = html.match(/\.import-type-links\{([^}]*)\}/);
  assert.ok(row, "the guide links sit in one row rule");
  assert.match(row[1], /flex-wrap:wrap/, "a pair stacks when the row is too narrow");
  assert.match(row[1], /gap:8px/);
  assert.match(html, /\.import-type-links \.btn\{min-height:44px\}/,
    "every guide button keeps a 44px touch target");
  const labels = between("const IMPORT_TYPE_GUIDES", "function bpImportTypeGuideHtml");
  assert.equal((labels.match(/↗"/g) || []).length, 6,
    "every guide label keeps its external arrow inside the button");
});

test("broker guide external links stay primary buttons, arrow kept, new tab", () => {
  for (const [start, end] of [
    ["function zerodhaImportGuideHtml", "function motilalImportGuideHtml"],
    ["function motilalImportGuideHtml", "function digifinnImportReportsHtml"],
    ["function iciciImportGuideHtml", "function brokerImportBodyHtml"],
  ]) {
    const guide = between(start, end);
    assert.match(guide, /<a class="btn primary" href="\$\{esc\(b\.page\.url\)\}" target="_blank"\s+rel="noopener">Open .+ ↗<\/a>/,
      `${start} opens its page as a primary button`);
  }
});

test("page-opening actions take the primary fill", () => {
  for (const [label, call] of [
    ["Open Settings snapshots", "bpOpenSnapshots\\(\\)"],
    ["Open bank logins", "go\\('logins'\\)"],
    ["Open assets", "go\\('assets'\\)"],
    ["Open Import", "bpBondDealerImport\\("],
    ["Open that account", "bpAsset\\("],
  ]) {
    const action = new RegExp(
      `<button class="btn primary"[^>]*onclick="${call}[^"]*"[^>]*>${label}</button>`);
    assert.match(html, action, `${label} is not the primary fill`);
  }
  assert.match(html,
    /<a class="btn primary" href="backup\.html">Open Google Drive backup<\/a>/);
});

test("the old per-type picker and its file inputs are not in the shell", () => {
  const page = between("function renderImport", "function slug(s)");
  assert.doesNotMatch(page, /What can I add/);
  assert.doesNotMatch(page, /brokerImportBodyHtml/);
  assert.doesNotMatch(page, /bond-cas-input/);
  assert.equal((html.match(/id="import-inbox-files"/g) || []).length, 1,
    "the screen keeps one primary file input");
});

test("the picker carries its broker's steps and format, once", () => {
  const zerodha = between("function zerodhaImportGuideHtml", "function motilalImportGuideHtml");
  assert.match(zerodha, /Format: XLSX, not CSV/);
  assert.match(zerodha, /Console → Holdings/);
  const motilal = between("function motilalImportGuideHtml", "function digifinnImportReportsHtml");
  assert.match(motilal, /Format: PDF, not XLSX or CSV/);
  assert.match(motilal, /Since Inception/);
  const icici = between("function iciciImportGuideHtml", "function brokerImportBodyHtml");
  assert.match(icici, /Stocks → Demat holdings/);
  assert.match(icici, /Format: CSV/);
  assert.match(icici, /bpImportInboxAdd/);
  const digifinn = between("function digifinnImportReportsHtml", "function iciciImportGuideHtml");
  assert.match(digifinn, /<li>Portfolio Report — Profile → Reports\./);
  assert.match(digifinn, /<li>\[Optional\] Upcoming Payouts — the interest calendar\.<\/li>/);
  assert.doesNotMatch(digifinn, /<li>[^<]*(?:Investment|Cashflow)[^<]*<\/li>/,
    "the DigiFinn guide names only the files it uses");
  const typeGuides = between("const IMPORT_TYPE_GUIDES", "function bpImportTypeGuideHtml");
  assert.match(typeGuides,
    /steps: \["Portfolio Report — Profile → Reports\. Your positions, with cost and buy dates\.",\s*"\[Optional\] Upcoming Payouts — the interest calendar\."\]/);
});

test("every source guide numbers its files and the path to each", () => {
  const guides = between("const IMPORT_TYPE_GUIDES", "function bpImportTypeGuideHtml");
  assert.equal((guides.match(/steps: \[/g) || []).length, 5,
    "five guides each carry a file list");
  assert.doesNotMatch(guides, /\bbody:/,
    "no guide falls back to a prose paragraph");
  const files = {
    cas: ["Depository statement PDF — NSDL or CDSL → CAS, after month end."],
    zerodha: ["Holdings XLSX — Console → Holdings → XLSX, top right of the list."],
    motilal: ["Holding Summary PDF — Profile → Reports → Holding Summary - All Assets → Get Reports → Download from Report Status."],
    icici: ["Demat holdings CSV — Stocks → Demat holdings → Download CSV."],
    digifinn: ["Portfolio Report — Profile → Reports. Your positions, with cost and buy dates.",
      "[Optional] Upcoming Payouts — the interest calendar."],
  };
  for (const [key, lines] of Object.entries(files)) {
    for (const line of lines) {
      assert.ok(guides.includes(line), `${key} lists its file: ${line}`);
      // DigiFinn's download arrow decides the format; the reader never picks one.
      if (key !== "digifinn") {
        assert.match(line, /PDF|CSV|XLSX/, `${key} names the format: ${line}`);
      }
    }
    assert.match(lines.join(" "), /→|Reports & Documents/,
      `${key} names where to download it`);
  }
  for (const line of [
    "Password is your PAN in capitals.",
    "A snapshot from the date chip, not a date range, and not the Tradebook.",
    "Not the tradebook.",
  ]) {
    assert.ok(guides.includes(`check: "${line}"`), `the check line stays: ${line}`);
  }
});

test("the Motilal guide opens the Riise app, not the old marketing site", () => {
  const guides = between("const IMPORT_TYPE_GUIDES", "function bpImportTypeGuideHtml");
  const motilal = guides.slice(guides.indexOf('{ key: "motilal"'),
    guides.indexOf('{ key: "icici"'));
  assert.match(motilal, /check: "Password is your PAN in capitals\."/);
  assert.match(motilal, /https:\/\/invest\.motilaloswal\.com\//);
  assert.doesNotMatch(motilal, /www\.motilaloswal\.com/,
    "the guide never sends the reader to the retired marketing site");
});

test("erasing the browser deletes the database file, not just its rows", () => {
  const erase = between('if (b.dataset.act === "erase")', 'location.replace("/")');
  assert.match(erase, /store\.eraseDb\(\)/,
    "an erase must delete the sealed file, or the next visit asks for its passphrase");
  assert.doesNotMatch(erase, /store\.clearAll\(\)/);
  assert.match(erase, /store\.isUnlocked\(\)/,
    "a locked database is not snapshotted, so erasing never asks for its passphrase");
});

test("the account card leads with the choice the app would make", () => {
  const suggest = between("function bpImportSuggestedId",
    "function bpImportAccountOptionHtml");
  assert.match(suggest, /\.attachId/,
    "a match the matcher would attach is the suggestion");
  assert.match(suggest, /return offered \? "__create__" : ""/,
    "with no strong match, creating the account is the suggestion");
  const card = between("function bpImportMatchHtml", "function bpImportCasAccountsHtml");
  assert.match(card, /const suggested = bpImportSuggestedId\(bundle\)/);
  assert.ok(card.includes("createFirst\n    ? [createRow, accountDivider, ...accountRows]")
    || card.includes("createFirst ? [createRow, accountDivider, ...accountRows]"),
  "the suggested row renders first, divided from the accounts");
  assert.match(card, /or choose an account on file/,
    "a leading create card is separated from the accounts on file");
  assert.ok(!card.includes("None of these fits"),
    "the create option says what it makes instead of arguing with the file");
  assert.doesNotMatch(card, /import-section-title">Account/,
    "the chooser is labelled once, by the disclosure that opens it");
  const option = between("function bpImportAccountOptionHtml",
    "function bpImportSingleAccountMenu");
  assert.ok(option.includes('import-pill good">Recommended'),
    "the suggested row carries one mark, not a second colour");
  assert.ok(option.includes('`${rowCount} holding${rowCount === 1 ? "" : "s"}`'),
    "the create option counts the holdings it would hold");
});

test("a weak overlap is recommended and every candidate opens its holdings", () => {
  const suggest = between("function bpImportSuggestedId",
    "function bpImportChoiceHoldingsHtml");
  assert.match(suggest, /!forCas && bundle\.match\?\.bestId/,
    "a weak overlap is still recommended by its own count");
  assert.doesNotMatch(suggest, /^\s*if \(forCas && bundle\.match\?\.bestId\)/m,
    "a CAS target keeps its own suggestion rule");
  const holdings = between("function bpImportChoiceHoldingsHtml",
    "function bpImportAccountOptionHtml");
  assert.match(holdings, /View holdings/);
  assert.match(holdings, /In this file/,
    "the person can see which stored ISINs this file names");
  const option = between("function bpImportAccountOptionHtml",
    "function bpImportSingleAccountMenu");
  assert.match(option, /bpImportChoiceHoldingsHtml\(match, bundle\)/);
  assert.match(option, /import-account-option/, "the option is the card");
  assert.doesNotMatch(option, /import-choice-warning|bpImportDematWarning/,
    "the Change menu no longer carries a demat warning");
  assert.match(option, /import-pill good">Recommended/,
    "the recommendation is the same pill used elsewhere");
  assert.match(html, /\.import-account-option:focus-within\{[^}]*outline:2px solid var\(--green\)/,
    "the focus ring sits on the outer card");
  assert.match(html, /\.import-account-option \.import-account-choice:focus[^{]*\{[^}]*outline:none/,
    "the inner choice does not draw a second ring");
});

test("a create option is separated and never invents a depository participant", () => {
  const menu = between("function bpImportSingleAccountMenu",
    "function bpImportAccountMenuHtml");
  assert.match(menu, /or create a new account/);
  assert.doesNotMatch(menu, /bpImportCreateSourceLine/,
    "the broker create option prints only its holding count");
  assert.doesNotMatch(menu, /createProposal\(/, "the broker create option names no DP");
  const target = between("function bpImportPlanTarget", "function bpImportEntryConsequence");
  assert.match(target, /text: "New account", evidence: ""/);
  assert.doesNotMatch(target, /createProposal\(\{ family: bundle\.family/);
});

test("a suggested create is divided from the accounts on file", () => {
  const match = between("function bpImportMatchHtml", "function bpImportCasAccountsHtml");
  assert.match(match, /createFirst/);
  assert.match(match, /or choose an account on file/,
    "a leading create card does not read as an account");
  assert.match(match, /createRow, accountDivider, \.\.\.accountRows/,
    "the divider follows the leading create card");
});

test("a settled match is a compact line, not a second card", () => {
  const control = between("function bpImportAccountControlHtml", "function bpImportPlanStatus");
  assert.doesNotMatch(control, /import-pill good/,
    "a settled match no longer marks a choice");
  assert.match(control, /import-row-account-control/);
  assert.match(control, /import-row-change/);
  assert.doesNotMatch(control, /View holdings/,
    "the settled summary carries no holdings card");
  assert.match(html, /\.import-row-account-control\{[^}]*margin-top:6px/,
    "the settled line sits 6px under the meta");
  assert.match(html, /\.import-row-account-control summary\{[^}]*border:0/,
    "the settled line has no card border");
  assert.match(html, /\.import-row-account-control \.import-row-account\{[^}]*white-space:normal/,
    "the settled account name may wrap to a second line");
});

test("one account option is one bordered card", () => {
  const card = html.match(/\.import-account-option\{([^}]*)\}/);
  assert.ok(card, "the option card has a rule");
  assert.match(card[1], /border:1px solid var\(--line\)/);
  assert.match(card[1], /border-radius:10px/);
  const inner = html.match(/\.import-account-option \.import-account-choice\{([^}]*)\}/);
  assert.ok(inner, "the inner choice has a rule");
  assert.match(inner[1], /border:0/, "the choice does not draw a second card");
  const holdings = html.match(/\.import-choice-holdings\{([^}]*)\}/);
  assert.ok(holdings);
  assert.match(holdings[1], /border:0/,
    "the footer carries the hairline, not a second edge");
  assert.match(holdings[1], /margin:0/);
  const footer = html.match(/\.import-choice-footer\{([^}]*)\}/);
  assert.ok(footer);
  assert.match(footer[1], /border-top:1px solid var\(--hair\)/,
    "the select action sits inside the card, separated by a hairline");
  assert.doesNotMatch(html, /\.import-choice-meta \.import-pill\{/,
    "the recommendation keeps the standard pill, not a second style");
  assert.doesNotMatch(html, /\.import-batchbar\{[^}]*position:sticky/,
    "the batch bar sits after the rows, never over them");
});

test("one ready file is not a batch", () => {
  const bar = between("function bpImportBatchBarHtml", "function bpImportInboxRender");
  assert.match(bar, /if \(batchPressOwner\(counts, busy\) !== "bar"\) return ""/,
    "a single ready file hides the one-file batch bar");
  const actions = between("function bpImportPlanActions", "function bpImportPlanRowHtml");
  assert.match(actions, /status\.key === "ready" && press/,
    "the row press is gated by the one owner");
  assert.match(actions, /bpImportApplyPlan/);
  assert.match(actions, /Import this file/,
    "the row carries the press the bar used to hold");
  const planRow = between("function bpImportPlanRowHtml", "function bpImportLooseType");
  assert.match(planRow, /planRowOwnsPress\(bpImportQueueCounts\(\)/,
    "the plan row asks the same owner as the bar");
  const bank = between("function bpImportBankRowHtml", "function bpImportBankRows");
  assert.match(bank, /bankRowOwnsPress\(entry, bpImportQueueCounts\(\)/,
    "the bank row asks the same owner for the single press");
  assert.match(bank,
    /if \(press\) \{\s*actions\.push\(`<button class="btn primary"\s*onclick="bpImportQueueImport\(\)">Import this file<\/button>`\);/,
    "a ready bank statement no longer waits on a hidden bar");
});

test("a finished import opens the account it wrote into", () => {
  const apply = between("window.bpImportApplyPlan = async", "window.bpImportApplyAll");
  assert.match(apply, /result\?\.accountId/, "the write result names its account");
  assert.match(apply, /receipt\.facts, accountId \}/,
    "the receipt carries the account the rows went to");
  const receipts = between("function bpImportQueueReceipts", "function bpImportQueueCounts");
  assert.match(receipts, /accountId: receipt\.accountId/);
  const row = between("function bpImportHistoryRowHtml", "function bpImportQueueReceipts");
  assert.match(row, /bpAccount\(\$\{jsArg\(receipt\.accountId\)\}\)/,
    "the receipt opens that account where it stands");
  assert.match(row, /class="btn primary import-history-open"/,
    "the one action left is the primary one");
  assert.match(row, /Open the account/);
});

test("a receipt says whether the import made the account", () => {
  const receipt = between("function bpImportReceipt({", "window.bpImportApplyPlan");
  assert.ok(receipt.includes('`Created ${where} with ${count(live, "holding", "holdings")}`'),
    "a new account is named as created, not as somewhere rows landed");
  const broker = between("async function bpImportApplyBroker", "async function bpImportApplyCas");
  assert.match(broker, /const createdAccount = !targetId/);
  assert.match(broker, /created: createdAccount \? 1 : 0/,
    "the writer reports whether the account was made");
  const row = between("function bpImportHistoryRowHtml", "function bpImportQueueReceipts");
  assert.doesNotMatch(row, /import-history-tag/,
    "the sentence carries the creation, so no badge repeats it");
});
