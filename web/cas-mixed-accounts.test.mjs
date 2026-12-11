import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { accountFieldState, accountMatches, groupBundles, movementAccountGap,
  planImportChains, planMerge, planNetChange } from "./import-flow.js";
import { casAccountAsOf, casClosedRow, casGroupByAsset, casHoldingLabel,
  casImportHoldings,
  casImportUnits, casManualTargetEvents, casPreviewAccounts, casReceiptCounts,
  casReplacePlan, casSafety,
  casWritableHoldings, linkedCostPortfolios, planLinkedSales } from "./cas-apply.js";
import { casRoute } from "./cas.js";
import { boId } from "./bo-id.js";
import { folioAdoptionPlan, folioKey, folioTail, isFolioAccount, normalizeFolio }
  from "./folio.js";
import { casSoldLines } from "./sold-view.js";
import { escapeHtml as esc, jsArg } from "./escape.js";
import { createLine, createProposal, matchLine, tail } from "./import-queue.js";
import { categoryOf, isDepositoryAccount } from "./assets.js";
import { todayIso } from "./dates.js";

// A statement can name four demats where one is already on file. The one on
// file attaches; the other three are new and each is created. One press writes
// all four. The card says the split before the press, and a genuine candidate
// still stops it. The page's own resolver and card run over a synthetic
// statement; every name, ISIN and number here is invented.

const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const between = (start, end) => {
  const from = html.indexOf(start);
  const to = html.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `could not read ${start} … ${end}`);
  return html.slice(from, to);
};

const AS_OF = "2026-10-31";
const TODAY = "2026-11-19";
const EXISTING_BO = "IN99990001344321";
const NEW_BOS = ["9999000012345678", "9999000098765432", "9999000043218765"];
const isin = (n) => `INE${String(n).padStart(9, "0")}`;

function pageHarness(state) {
  const source = [
    between("function shortDp", "window.bpCasFiles"),
    between("function bpImportBundleLabel", "function bpImportBrokerName"),
    between("function bpImportPlanFor(", "function bpImportAggregatePlans"),
    between("function bpImportAggregatePlans", "function bpImportResolveBroker"),
    between("function bpImportDematPlanRows", "function bpImportResolveCas"),
    between("function bpImportResolveCas", "function bpImportPlanFiles"),
    between("function bpImportCasContribution", "function bpImportBrokerChain"),
    between("function bpImportCasExpected", "async function bpImportApplyCas"),
    between("function bpImportCasTargetLabel", "function bpImportFieldLabel"),
    between("function bpImportFileIsins", "function bpImportAccountControlHtml"),
    between("function casFolioOfferHtml", "// In-memory only"),
    between("function casEventLines", "function casSaleHtml"),
    between("function bpImportCasRow(", "function bpImportInboxPassword"),
  ].join("\n");
  return new Function(
    "accountMatches", "planMerge", "accountFieldState", "bpImportAccountRow",
    "bpImportInboxState", "folioAdoptionPlan", "folioKey", "casClosedRow",
    "casManualTargetEvents", "casWritableHoldings", "casReplacePlan",
    "linkedCostPortfolios", "planLinkedSales", "casPreviewAccounts",
    "movementAccountGap", "casSafety", "isFolioAccount", "isDepositoryAccount",
    "normalizeFolio", "folioTail", "esc", "jsArg", "money", "casSoldLines",
    "casHoldingLabel", "boId", "createLine", "createProposal", "matchLine", "tail",
    "casAccountAsOf", "metaOf", "categoryOf", "todayIso",
    "planImportChains", "planNetChange",
    `${source}
     return { bpImportResolveCas, bpImportCasRow, bpImportCasAccountsHtml,
       bpImportCasContribution, bpImportCasExpected,
       bpImportAccountRow: (id) => bpImportAccountRow(id) };`,
  )(accountMatches, planMerge, accountFieldState,
    (id) => (state.accountRows || []).find((row) => row.account.id === id) || null,
    () => state, folioAdoptionPlan, folioKey, casClosedRow, casManualTargetEvents,
    casWritableHoldings, casReplacePlan, linkedCostPortfolios, planLinkedSales,
    casPreviewAccounts, movementAccountGap, casSafety, isFolioAccount,
    isDepositoryAccount, normalizeFolio, folioTail, esc, jsArg, money, casSoldLines,
    casHoldingLabel, boId, createLine, createProposal, matchLine, tail, casAccountAsOf,
    metaOf, categoryOf, todayIso, planImportChains, planNetChange);
}

// planMerge is only called by the plan builder the page already ships. The
// harness takes it as a dependency so the resolver runs unchanged.
const money = (paise) => String(paise);
function metaOf(account) {
  if (!account || !account.meta) return {};
  if (typeof account.meta === "object") return account.meta;
  try { return JSON.parse(account.meta) || {}; } catch (e) { return {}; }
}

const holding = (n, bo, over = {}) => ({
  isin: isin(n), label: `TEST EQUITY ${n}`, kind: "equity",
  quantity: 10, valuePaise: 100000, costPaise: null, purchaseDate: "",
  couponPct: null, frequency: "", maturity: "", faceValuePaise: null,
  account: bo, folio: "", amc: "", amcFull: "", ...over,
});

const stored = (n, quantity = 10) => ({
  security_id: isin(n), label: `TEST EQUITY ${n}`, category: "equity",
  quantity, cost_paise: null, value_paise: 100000, purchase_date: "",
  as_of: AS_OF, value_source: "cas", source: "report",
});

const statement = () => {
  const accounts = [
    { boId: EXISTING_BO, dpName: "Test DP One",
      holdings: [holding(101, EXISTING_BO), holding(102, EXISTING_BO),
        holding(103, EXISTING_BO)] },
    { boId: NEW_BOS[0], dpName: "Test DP Two",
      holdings: [holding(201, NEW_BOS[0]), holding(202, NEW_BOS[0])] },
    { boId: NEW_BOS[1], dpName: "Test DP Three",
      holdings: [holding(301, NEW_BOS[1]), holding(302, NEW_BOS[1])] },
    { boId: NEW_BOS[2], dpName: "Test DP Four",
      holdings: [holding(401, NEW_BOS[2])] },
  ];
  const holdings = accounts.flatMap((account) => account.holdings);
  return {
    depository: "CDSL", demat: EXISTING_BO, asOf: AS_OF, accounts, holdings,
    transactions: [], counts: { rows: holdings.length, quarantined: 0 },
    printedTotalPaise: holdings.reduce((total, row) => total + row.valuePaise, 0),
  };
};

const existingAccount = (bo = EXISTING_BO, rows = [stored(101), stored(102)]) => ({
  id: "demat-existing", label: "Demat · Test DP One · …4321", bank: "Test DP One",
  category: "demat", subtype: "equity", type: "equity", number: bo,
  meta: JSON.stringify({ depository: "CDSL", dp: "Test DP One",
    holdings_source: "cas", holdings_as_of: AS_OF }),
  rows,
});

function casBundle(page, parsed) {
  const rowOf = (row) => page.bpImportCasRow(row);
  const entry = {
    kind: "cas", name: "cas.pdf", asOf: AS_OF, accountKey: EXISTING_BO,
    accountKind: "bo",
    rows: parsed.holdings.map(rowOf), parsed,
    accounts: parsed.accounts.map((account) => ({ boId: account.boId,
      dpName: account.dpName, rows: account.holdings.map(rowOf) })),
    entryId: "cas-entry",
  };
  const bundle = groupBundles([entry])[0];
  bundle.acceptAsk = false;
  return bundle;
}

// The writer creates one account per homeless BO ID, then routes again. The
// same three steps the page runs before bpCasImport: scope, create, re-route.
function writeAll(parsed, targets, assets, { create = true } = {}) {
  const scoped = casImportHoldings({ parsed, targets });
  const cas = { ...parsed, accounts: scoped.accounts, holdings: scoped.holdings };
  const all = [...assets];
  const first = casRoute(cas, all);
  const units = casImportUnits({ accounts: all, routeAccounts: first.accounts,
    groups: [...first.groups, ...first.homeless], movements: [] });
  if (create) {
    for (const group of first.homeless) {
      if (!group.boId || !units.has(`bo:${group.boId}`)) continue;
      if (all.some((account) => boId(account.number).boId === boId(group.boId).boId)) continue;
      all.push({ id: `created-${group.boId}`, label: `Demat · …${group.boId.slice(-4)}`,
        category: "demat", subtype: "equity", number: group.boId });
    }
  }
  const route = casRoute(cas, all);
  const byAsset = casGroupByAsset({ holdings: cas.holdings, groups: route.groups,
    importDay: TODAY, picked: units });
  const writes = new Map();
  for (const account of all) {
    const rows = byAsset.get(account.id) || [];
    const plan = casReplacePlan({ parsed: cas, existing: account.rows || [],
      holdings: rows, events: [], assetId: account.id, accounts: [account.number],
      route: true, asOf: AS_OF, confirmed: true });
    writes.set(account.id, plan);
  }
  return { cas, all, route, units, byAsset, writes };
}

test("one press attaches the matched demat and creates the other three", () => {
  const parsed = statement();
  const account = existingAccount();
  const state = { accountRows: [{ account, holdings: account.rows }],
    choices: {}, acceptAsk: {} };
  const page = pageHarness(state);
  const bundle = casBundle(page, parsed);
  page.bpImportResolveCas(bundle);

  assert.equal(bundle.casTargets.length, 4);
  assert.equal(bundle.ready, true, "the statement is one press, not a chooser");
  assert.equal(bundle.needsChoice, false);
  assert.equal(bundle.createAccounts, 3);

  const matched = bundle.casTargets.find((target) => target.boId === EXISTING_BO);
  assert.equal(matched.targetId, account.id, "the BO ID attaches the account on file");
  assert.equal(matched.action, "update");
  assert.equal(matched.autoCreate, false);
  for (const bo of NEW_BOS) {
    const target = bundle.casTargets.find((item) => item.boId === bo);
    assert.equal(target.targetId, "", `${bo} has no account on file`);
    assert.equal(target.action, "create");
    assert.equal(target.autoCreate, true, `${bo} is safe to create without a question`);
  }

  const card = page.bpImportCasAccountsHtml(bundle);
  assert.equal(card, "", "a settled statement leaves the chooser empty");

  const assets = [{ ...account, holdings: account.rows }];
  const written = writeAll(parsed, bundle.casTargets, assets);
  assert.equal(written.all.length, 4,
    "one existing demat plus the three the statement creates");
  assert.deepEqual(written.all.map((item) => boId(item.number).boId).sort(),
    [EXISTING_BO, ...NEW_BOS].sort(), "the four accounts are the four the statement names");
  assert.equal(written.all.filter((item) => item.number === EXISTING_BO).length, 1,
    "the matched demat is not duplicated");

  const existingWrite = written.writes.get(account.id);
  assert.equal(existingWrite.ok, true);
  assert.deepEqual(existingWrite.rows.map((row) => row.security_id).sort(),
    [isin(101), isin(102), isin(103)], "the matched demat gained the row it did not hold");
  for (const bo of NEW_BOS) {
    const created = written.all.find((item) => item.number === bo);
    const plan = written.writes.get(created.id);
    assert.equal(plan.ok, true);
    assert.ok(plan.rows.length > 0, `${bo} was created with its rows`);
  }
});

const FOLIO_NO = "99990003001";
const FUND_ISIN = "INF000000901";
const fundRow = (over = {}) => holding(901, "", { isin: FUND_ISIN, kind: "mf",
  label: "TEST FUND ONE", category: "mf", valuePaise: 1000000,
  folio: FOLIO_NO, amc: "TESTAMC1", amcFull: "Test AMC One", ...over });

function folioStatement(rows = [fundRow()]) {
  return {
    depository: "CDSL", demat: "", asOf: AS_OF, accounts: [], holdings: rows,
    transactions: [], counts: { rows: rows.length, quarantined: 0 },
    printedTotalPaise: rows.reduce((total, row) => total + row.valuePaise, 0),
  };
}

function folioAccount(rows) {
  return {
    id: "mf-existing", label: "Test AMC One mutual fund · folio …3001",
    category: "demat", subtype: "mutual fund", type: "mf", number: FOLIO_NO,
    meta: JSON.stringify({ amc: "TESTAMC1", amc_full: "Test AMC One",
      folios: [FOLIO_NO], holdings_source: "cas", holdings_as_of: "2026-09-30" }),
    rows,
  };
}

function folioCard(page, bundle, target) {
  const row = target.targetId ? page.bpImportAccountRow(target.targetId) : null;
  return planImportChains({
    chains: [{ accountId: target.targetId, account: row?.account || null,
      holdings: row?.holdings || [],
      contributions: [page.bpImportCasContribution(bundle, target)] }],
    today: TODAY,
  });
}

function storedFolioNet(parsed, target, existing) {
  const stored = casReplacePlan({ parsed, existing,
    holdings: target.eventPlan?.rows || target.rows || [], events: [],
    assetId: target.targetId || "", accounts: [], route: true, merge: true,
    asOf: AS_OF, confirmed: false,
    existingAsOf: target.targetId ? "2026-09-30" : "" });
  return planNetChange(existing, stored.rows);
}

test("a new folio add: the card, the writer and the receipt count one holding", () => {
  const parsed = folioStatement();
  const state = { accountRows: [], choices: {}, acceptAsk: {} };
  const page = pageHarness(state);
  const bundle = casBundle(page, parsed);
  page.bpImportResolveCas(bundle);
  const target = bundle.casTargets.find((item) => item.folio);
  assert.ok(target, "the statement's folio is a target");
  assert.equal(target.action, "create");
  assert.ok(target.eventPlan, "the folio's receipt plan is the writer's plan");
  assert.equal(target.eventPlan.rows.length, 1, "the writer's plan holds the add");

  const stored = storedFolioNet(parsed, target, []);
  const chain = folioCard(page, bundle, target);
  assert.equal(chain.net.added, stored.added, "the card counts the stored add");
  assert.equal(chain.net.updated, stored.updated);
  const expected = page.bpImportCasExpected([target]);
  const receipt = casReceiptCounts({ expected, actual: stored });
  assert.equal(receipt.differs, false);
  assert.equal(receipt.note, "");
  assert.equal(page.bpImportCasExpected([{ ...target, eventPlan: undefined }]).added,
    stored.added, "a target without a receipt plan still reads its merge plan");
});

test("a same-position newer-date folio re-import: the card counts the stored date change", () => {
  const parsed = folioStatement();
  const existingRow = {
    security_id: FUND_ISIN, label: "TEST FUND ONE", category: "mf",
    quantity: 100, value_paise: 1000000, cost_paise: null, purchase_date: "",
    as_of: "2026-09-30", value_source: "cas", source: "cas",
  };
  const account = folioAccount([existingRow]);
  const state = { accountRows: [{ account, holdings: account.rows }],
    choices: {}, acceptAsk: {} };
  const page = pageHarness(state);
  const bundle = casBundle(page, parsed);
  page.bpImportResolveCas(bundle);
  const target = bundle.casTargets.find((item) => item.folio);

  const stored = storedFolioNet(parsed, target, account.rows);
  const chain = folioCard(page, bundle, target);
  assert.equal(chain.net.updated, stored.updated,
    "the newer statement date is the change the writer stores");
  assert.equal(stored.updated, 1);
  assert.equal(chain.net.added, stored.added);
  assert.ok(target.eventPlan, "the folio's receipt plan is the writer's plan");
  const receipt = casReceiptCounts({
    expected: page.bpImportCasExpected([target]), actual: stored });
  assert.equal(receipt.differs, false);
  assert.equal(receipt.note, "");
});

test("a sale in a demat absent from the account table has no difference note", () => {
  const movementBo = "9999000077778888";
  const parsed = statement();
  parsed.accounts = [{ boId: EXISTING_BO, dpName: "Test DP One",
    holdings: [holding(101, EXISTING_BO)] }];
  parsed.holdings = [holding(101, EXISTING_BO)];
  parsed.transactions = [{ isin: isin(701), security: "TEST EQUITY 701",
    date: "2026-10-20", type: "SALE", description: "SALE", quantity: 10,
    creditPaise: 0, debitPaise: 10000, closingPaise: 9000, account: movementBo }];
  parsed.counts = { rows: 1, quarantined: 0 };
  parsed.printedTotalPaise = 100000;
  const matched = existingAccount(EXISTING_BO, [stored(101)]);
  const movement = { ...existingAccount(movementBo,
    [{ ...stored(701, 100), as_of: "2026-09-30" }]),
  id: "demat-movement", label: "Demat · Test DP B · …8888",
  meta: JSON.stringify({ depository: "CDSL", dp: "Test DP B",
    holdings_source: "cas", holdings_as_of: "2026-09-30" }) };
  const state = { accountRows: [
    { account: matched, holdings: matched.rows },
    { account: movement, holdings: movement.rows },
  ], choices: {}, acceptAsk: {} };
  const page = pageHarness(state);
  const bundle = casBundle(page, parsed);
  page.bpImportResolveCas(bundle);

  assert.ok(bundle.saleLines.includes(
    "Sold 10 units of INE000000701 on 2026-10-20: 100 → 90 held"),
  "the card shows the sale");
  assert.equal(bundle.saleEvents.length, 1, "the card counts one sale");
  const storedPlan = casReplacePlan({ parsed, existing: movement.rows, holdings: [],
    events: parsed.transactions, assetId: movement.id, accounts: [movementBo],
    route: true, asOf: AS_OF, confirmed: false, existingAsOf: "2026-09-30" });
  const storedNet = planNetChange(movement.rows, storedPlan.rows);
  assert.equal(storedNet.updated, 1, "the writer changes the movement-only account");
  const receipt = casReceiptCounts({
    expected: page.bpImportCasExpected(bundle.casTargets, bundle.movementPlans),
    actual: storedNet });
  assert.equal(receipt.differs, false, "no difference note");
  assert.equal(receipt.note, "");
  assert.ok(bundle.movementPlans?.some((item) => item.assetId === movement.id),
    "the movement-only account has a receipt plan");
});

test("two existing candidates still ask, even beside three new accounts", () => {
  const parsed = statement();
  const first = existingAccount("9999000011112222");
  const second = { ...existingAccount("9999000033334444"), id: "demat-twin",
    label: "Demat · Test DP Twin · …4444" };
  // Both hold two of the statement's first-account ISINs and neither carries its
  // BO ID. Equal overlap, no identity: a tie, which is the person's choice.
  first.rows = [stored(101), stored(102), stored(103)];
  second.rows = [stored(101), stored(102), stored(103)];
  const state = { accountRows: [
    { account: first, holdings: first.rows },
    { account: second, holdings: second.rows },
  ], choices: {}, acceptAsk: {} };
  const page = pageHarness(state);
  const bundle = casBundle(page, parsed);
  page.bpImportResolveCas(bundle);

  const contested = bundle.casTargets.find((target) => target.boId === EXISTING_BO);
  assert.equal(contested.match.matches.length, 2);
  assert.equal(contested.match.tie, true);
  assert.equal(contested.needsChoice, true, "two look-alike accounts are not a default");
  assert.equal(contested.targetId, "");
  assert.equal(bundle.needsChoice, true);
  assert.equal(bundle.ready, false, "the press waits for the account choice");
  assert.equal(bundle.createAccounts, 3, "the three new accounts do not answer the tie");

  const card = page.bpImportCasAccountsHtml(bundle);
  assert.match(card, /import-account-radios/, "the tie is one radio list");
  assert.match(card, /3 of 3 ISINs match/, "the card shows the overlap");
  assert.match(card, /__create__/, "the tie still offers the explicit create answer");
  assert.match(card, /New account/);
  assert.match(card, /Recommended/);
  assert.equal((card.match(/ checked/g) || []).length, 1,
    "the recommended account is preselected");
  assert.doesNotMatch(card, /import-account-choice on/,
    "the old option card is gone");
});
