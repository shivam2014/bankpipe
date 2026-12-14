#!/usr/bin/env node
// The rebuilt Import screen in its six required states, at 390 and 1280, light
// and dark. Every name, ISIN, number and amount here is invented.
//
//   node scripts/render-import-queue.mjs [--out-dir build/renders]
//
// The page's own reader and planner build each state through the public inbox
// state. The script fails when a row is missing, a pill says the wrong thing,
// the bar counts a file that cannot run, a control is under 44px, or the page
// scrolls sideways.

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { capture, freePort } from "./render-shot.mjs";
import { PDF_PASSWORD_WRONG } from "../web/import-password.js";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const HELP = `usage: node scripts/render-import-queue.mjs [--out-dir build/renders]

  --out-dir  where the PNGs go, default build/renders
`;

const AS_OF = "2026-11-12";
const BO = "1200000012348054";
const CLIENT_ID = "AB1234567";
const UNMATCHED_ID = "ZZ9999999";
const isin = (n) => `INE${String(n).padStart(9, "0")}`;

const rows = Array.from({ length: 17 }, (_, at) => ({
  isin: isin(600 + at), label: `TEST EQUITY ${at + 1}`, category: "equity",
  quantity: 10 + at, valuePaise: 100000 * (at + 1), costPaise: null,
  purchaseDate: "", sourceRow: at,
}));

// The owner's file: 28 holdings under a short alphanumeric client id. The id
// is printed whole, never cut to "…T500", because the missing characters are
// what tell this account apart from another.
const rows28 = Array.from({ length: 28 }, (_, at) => ({
  ...rows[at % rows.length], isin: isin(1200 + at),
  label: `TEST EQUITY ${at + 1}`, quantity: 5 + at,
  valuePaise: 100000 * (at + 1), sourceRow: at,
}));

const account = {
  id: "demat-zerodha", label: "Demat · Zerodha · …8054", bank: "Zerodha",
  category: "demat", subtype: "equity", type: "equity", number: BO,
  holder: "TEST HOLDER",
  meta: JSON.stringify({ depository: "CDSL", dp: "Zerodha Broking Ltd",
    client_id: CLIENT_ID, holdings_source: "cas", holdings_as_of: "2026-09-30" }),
  rows: [],
};

// A second demat the person may want instead of the automatic match. With
// `overlap`, it already holds ten of the broker file's seventeen ISINs, so the
// consequence after re-pointing is seven new and ten updated.
const hdfcAccount = ({ overlap = true } = {}) => ({
  id: "demat-hdfc", label: "Demat · HDFC · …1111", bank: "HDFC Bank",
  category: "demat", subtype: "equity", type: "equity",
  number: "9999000011111111", holder: "TEST HOLDER",
  meta: JSON.stringify({ depository: "CDSL", dp: "HDFC Bank Ltd",
    holdings_source: "zerodha", holdings_as_of: "2026-09-30",
    identity_source: "zerodha" }),
  rows: overlap ? rows.slice(0, 10).map((row) => ({
    security_id: row.isin, label: row.label, category: "equity",
    quantity: 1, cost_paise: null, value_paise: null, purchase_date: "",
    as_of: "2026-09-30", value_source: "zerodha", source: "zerodha",
  })) : [],
});

// A bond portfolio is an import account but not a depository. A demat snapshot
// cannot land there, so it must never appear in a broker file's change menu.
const bondAccount = {
  id: "bonds-portfolio", label: "Bonds · portfolio 1", bank: "",
  category: "bonds", subtype: "bond", type: "bond", number: "",
  holder: "TEST HOLDER", meta: JSON.stringify({}), rows: [],
};

// A payout schedule lands on rows the account already holds. It is a save, not
// an import, so the batch bar has to name it as one.
const payoutAccount = {
  id: "demat-bonds-7001", label: "Demat · Bonds · …7001", bank: "",
  category: "demat", subtype: "equity", type: "equity", number: "",
  holder: "TEST HOLDER", meta: JSON.stringify({ depository: "CDSL", dp: "Test DP" }),
  rows: [{ security_id: isin(900), label: "TEST BOND 8.5% 2030", category: "bond",
    quantity: 10, cost_paise: null, value_paise: null, purchase_date: "",
    as_of: AS_OF, value_source: "cas", source: "cas" }],
};
const payoutEntry = () => ({
  id: "inbox-render-payout", name: "upcoming-payouts.csv", size: 1024,
  status: "ready", kind: "digifinn-payouts", broker: "digifinn", asOf: AS_OF,
  accountKey: "", accountKind: "", rows: [], firstBuyByIsin: {},
  termsByIsin: [], termsByLabel: [], error: "", file: null,
  parsed: { groups: [{ isin: isin(900), frequency: "annual",
    interest_date: "2026-12-01", amount_paise: 100000 }] },
});

const payoutSecondAccount = () => ({
  ...payoutAccount,
  id: "demat-bonds-7002",
  label: "Demat · Bonds · …7002",
  rows: [{ ...payoutAccount.rows[0], security_id: isin(901),
    label: "TEST BOND 9.0% 2031" }],
});
const payoutPendingEntry = () => ({
  ...payoutEntry(),
  id: "inbox-render-payout-pending",
  name: "upcoming-payouts-two.csv",
  parsed: { groups: [
    { isin: isin(900), frequency: "annual", interest_date: "2026-12-01",
      amount_paise: 100000 },
    { isin: isin(901), frequency: "annual", interest_date: "2027-01-01",
      amount_paise: 120000 },
  ] },
});

// The same demat already holds every row the file names, with the same
// quantities and values, so re-pointing to it leaves nothing to import. Its
// label sorts after the Zerodha account, so the automatic match stays there;
// choosing this one is a real re-point.
const fullHdfcAccount = () => ({
  ...hdfcAccount({ overlap: true }),
  label: "Zzz HDFC · …1111",
  meta: JSON.stringify({ depository: "CDSL", dp: "HDFC Bank Ltd",
    holdings_source: "zerodha", holdings_as_of: AS_OF, identity_source: "zerodha",
    client_id: CLIENT_ID }),
  rows: rows.map((row) => ({
    security_id: row.isin, label: row.label, category: "equity",
    quantity: row.quantity, cost_paise: null, value_paise: row.valuePaise,
    purchase_date: "", as_of: AS_OF, value_source: "zerodha", source: "zerodha",
  })),
});

// The automatic match holds the same ISINs with stale quantities, so it has
// work; the Zzz account matches every row exactly and has none.
const staleZerodhaAccount = () => ({
  ...account,
  meta: JSON.stringify({ depository: "CDSL", dp: "Zerodha Broking Ltd",
    client_id: CLIENT_ID, holdings_source: "zerodha", identity_source: "zerodha",
    holdings_as_of: "2026-09-30" }),
  rows: rows.map((row) => ({
    security_id: row.isin, label: row.label, category: "equity",
    quantity: 1, cost_paise: null, value_paise: 1, purchase_date: "",
    as_of: "2026-09-30", value_source: "zerodha", source: "zerodha",
  })),
});

// A keyless holdings file has only its ISINs. These two accounts hold 16 and 4
// of its 16 rows, so the first is the largest overlap and the second is the
// candidate the person can open and choose instead.
const overlapRows = rows.slice(0, 16);
const overlapAccount = (id, label, dpLabel, count) => ({
  id, label, bank: "", category: "demat", subtype: "equity", type: "equity",
  number: "", holder: "TEST HOLDER",
  meta: JSON.stringify({ depository: "CDSL", dp: dpLabel }),
  rows: overlapRows.slice(0, count).map((row, at) => ({
    security_id: row.isin, label: row.label, category: "equity",
    quantity: 9 - (at % 2), cost_paise: null, value_paise: null,
    purchase_date: "", as_of: "2026-09-30", value_source: "zerodha",
    source: "zerodha",
  })),
});
const zerodhaOverlapAccount = () => overlapAccount("demat-zerodha-8002",
  "Demat · Zerodha · …8002", "Zerodha Broking Ltd", 16);
const iciciOverlapAccount = () => overlapAccount("demat-icici-3122",
  "ICICI Direct · …3122", "ICICI Bank Ltd", 4);
// The same 16 ISINs under a demat the file did not print. The overlap is full,
// so the account is still the best candidate, but its demat is not the file's.
const mismatchedDematAccount = () => ({
  ...overlapAccount("demat-zerodha-0907", "Demat · Zerodha · …8002",
    "Zerodha Broking Ltd", 16),
  number: "9999000000008002",
});
// The same mismatched account carrying the client id a ready broker file can
// match, so a ready file and a pending file resolve to one account and merge.
const mismatchedClientAccount = () => ({
  ...mismatchedDematAccount(),
  meta: JSON.stringify({ depository: "CDSL", dp: "Zerodha Broking Ltd",
    client_id: CLIENT_ID, holdings_source: "zerodha", holdings_as_of: "2026-09-30" }),
});
const digifinnDematEntry = (demat, entryRows) => ({
  ...brokerEntry(demat, entryRows),
  id: `inbox-render-demat-${demat}`,
  name: `holdings-${demat}.xlsx`,
  kind: "digifinn-portfolio", broker: "digifinn", accountKind: "bo",
});

const holding = (over = {}) => ({
  isin: isin(600), label: "TEST EQUITY 1", kind: "equity", quantity: 10,
  valuePaise: 100000, costPaise: null, purchaseDate: "",
  couponPct: null, frequency: "", maturity: "", faceValuePaise: null,
  account: BO, folio: "", amc: "", amcFull: "", ...over,
});

const brokerEntry = (accountKey = CLIENT_ID, entryRows = rows) => ({
  id: `inbox-render-${accountKey}`,
  name: `holdings-${accountKey || "unknown"}.xlsx`, size: 2048, status: "ready",
  kind: "zerodha-holdings", broker: "zerodha", asOf: AS_OF,
  accountKey, accountKind: accountKey ? "client" : "", rows: entryRows,
  firstBuyByIsin: {}, termsByIsin: [], termsByLabel: [], error: "", file: null,
});

// A one-account CAS. The holdings table is what the planner reads; no movement
// rows, so this statement groups with the broker file that lands on the same
// account.
const CAS_HOLDINGS = rows.slice(0, 12).map((row, at) => holding({
  isin: row.isin, label: row.label, quantity: row.quantity,
  valuePaise: row.valuePaise, account: BO,
}));
const casEntry = () => {
  const parsed = {
    depository: "CDSL", demat: BO, asOf: "2026-10-31",
    accounts: [{ boId: BO, dpName: "Zerodha Broking Ltd", holdings: CAS_HOLDINGS }],
    holdings: CAS_HOLDINGS, transactions: [],
    counts: { rows: CAS_HOLDINGS.length, quarantined: 0 },
    printedTotalPaise: CAS_HOLDINGS.reduce((total, row) => total + row.valuePaise, 0),
  };
  return {
    id: "inbox-render-cas", name: "cdsl-cas-oct-2026.pdf", size: 4096,
    status: "ready", kind: "cas", broker: "", asOf: parsed.asOf,
    accountKey: BO, accountKind: "bo",
    rows: CAS_HOLDINGS.map((row) => ({
      isin: row.isin, label: row.label, category: row.kind,
      quantity: row.quantity, valuePaise: row.valuePaise, costPaise: null,
      purchaseDate: "", couponPct: null, frequency: "", maturity: "",
      facePaise: null, account: row.account, folio: "", amc: "", amcFull: "",
      sourceRow: 0,
    })),
    firstBuyByIsin: {}, termsByIsin: [], termsByLabel: [], error: "", parsed,
    casAccounts: parsed.accounts.map((item) => ({
      boId: item.boId, dpName: item.dpName,
      rows: item.holdings.map((row) => ({
        isin: row.isin, label: row.label, category: row.kind,
        quantity: row.quantity, valuePaise: row.valuePaise, costPaise: null,
        purchaseDate: "", couponPct: null, frequency: "", maturity: "",
        facePaise: null, account: row.account, folio: "", amc: "", amcFull: "",
        sourceRow: 0,
      })),
    })),
    file: null,
  };
};

// The row geometry the owner reads: the settled account line may wrap to two
// lines, a 44px Change flush with the status pill, every bubble the same
// height, and no empty band before the bar.
function importLayoutWrong(state) {
  const wrong = [];
  for (const item of state.accountLines || []) {
    const line = Number.parseFloat(item.lineHeight) || 19;
    // The name may wrap to two lines now that a settled match is a line, not a
    // card. Three lines is a block again, so that is the boundary.
    const nameHeight = item.nameH || item.h;
    if (nameHeight > line * 2.3 + 0.5) {
      wrong.push(`the account name wraps past two lines at ${state.width}: ${nameHeight}px`);
    }
    if (item.whiteSpace === "nowrap" && item.textOverflow !== "ellipsis") {
      wrong.push(`a one-line account is not ellipsized at ${state.width}`);
    }
  }
  // Every chooser shot asserts the settled summary is a line, not a card. An
  // open control is a chooser again, so its full option cards are expected.
  for (const card of state.accountCards || []) {
    if (card.open) continue;
    if (card.border !== "0px") {
      wrong.push(`a settled match has a card border at ${state.width}: ${JSON.stringify(card)}`);
    }
    if (card.pill) {
      wrong.push(`a settled match carries a Recommended pill at ${state.width}: ${JSON.stringify(card)}`);
    }
    if (/ISIN/i.test(card.evidence)) {
      wrong.push(`a settled match repeats the overlap count at ${state.width}: ${JSON.stringify(card)}`);
    }
  }
  (state.changeRects || []).forEach((item, index) => {
    if (item.h < 44) wrong.push(`Change is ${item.h}px high at ${state.width}`);
    const pill = (state.pillRights || [])[index];
    if (pill != null && Math.abs(item.right - pill) > 1) {
      wrong.push(`Change right ${item.right} is not flush with the pill ${pill} `
        + `at ${state.width}`);
    }
  });
  if (state.barTop != null && state.lastRowBottom != null
    && state.barTop < state.lastRowBottom) {
    wrong.push(`the batch bar covers the last row at ${state.width}`);
  }
  if (state.rows === 1 && state.removeBottom != null && state.barTop != null) {
    const gap = state.barTop - state.removeBottom;
    if (gap < 0 || gap > 13) {
      wrong.push(`the gap after Remove is ${gap}px at ${state.width}`);
    }
  }
  const heights = (state.bubbleMetrics || []).map((item) => item.h);
  if (heights.length && Math.max(...heights) - Math.min(...heights) > 1) {
    wrong.push(`bubble heights differ at ${state.width}: ${JSON.stringify(heights)}`);
  }
  // At 320 the NSDL/CDSL (CAS) label wraps to two lines while the other four
  // stay on one. That render is accepted: the chip is the touch target and the
  // equal-height check above is the invariant, not the label box.
  const menu = state.menuRows || [];
  if (menu.length) {
    const rows = menu.map((item) => item.h);
    if (Math.min(...rows) < 44) {
      wrong.push(`an option row is under 44px at ${state.width}: ${JSON.stringify(rows)}`);
    }
    const selected = menu.filter((item) => item.selected);
    if (selected.length > 1) {
      wrong.push(`selected options: ${selected.length} at ${state.width}`);
    } else if (selected.length === 1) {
      if (selected[0].check !== "✓") {
        wrong.push(`the selected row has no check at ${state.width}`);
      }
      if (selected[0].badge !== "Selected") {
        wrong.push(`the selected badge is ${selected[0].badge} at ${state.width}`);
      }
    }
  }
  if (state.menuLastBottom != null && state.barTop != null) {
    const gap = state.barTop - state.menuLastBottom;
    if (gap < 0 || gap > 13) {
      wrong.push(`the gap after the menu is ${gap}px at ${state.width}`);
    }
  }
  // A chooser shows a select action on every option. The recommended option's
  // action is primary, the rest are ghost, and View holdings stays beside it.
  for (const card of state.menuCards || []) {
    if (!card.footer) {
      wrong.push(`an option has no footer at ${state.width}: ${card.name}`);
      continue;
    }
    if (card.use !== "Use this account" && card.use !== "Selected") {
      wrong.push(`an option has no select button at ${state.width}: ${JSON.stringify(card)}`);
    }
    if (card.use && card.useHeight < 44) {
      wrong.push(`an option select button is under 44px at ${state.width}: ${card.useHeight}`);
    }
    if (card.recommended && !card.usePrimary) {
      wrong.push(`the recommended option's button is not primary at ${state.width}: ${card.name}`);
    }
    if (!card.recommended && !card.useGhost) {
      wrong.push(`a non-recommended option's button is not ghost at ${state.width}: ${card.name}`);
    }
    if (card.holdingsInside && !card.holdingsInFooter) {
      wrong.push(`View holdings is not beside the select button at ${state.width}: ${card.name}`);
    }
  }
  // Every radio is the small box inside its label. A broad menu-input rule
  // once stretched it to the row width and 44px high, collapsing the name.
  for (const row of state.radios || []) {
    if (row.inputWidth > 24 || row.inputHeight > 24
      || row.inputWidth >= row.rowWidth) {
      wrong.push(`a radio box is stretched at ${state.width}: ${JSON.stringify(row)}`);
    }
  }
  return wrong;
}

const SCENARIOS = [
  {
    name: "empty",
    seed: null,
    entries: [],
    wide: true,
    checks: (state) => {
      const wrong = [];
      if (state.rows !== 0) wrong.push(`rows: ${state.rows}`);
      if (state.cardShown) wrong.push("the empty queue card is on screen");
      if (state.bar !== "") {
        wrong.push(`bar: ${JSON.stringify(state.bar)} (an inert bar is not drawn)`);
      }
      if (state.emptyText !== "") {
        wrong.push(`empty copy: ${JSON.stringify(state.emptyText)}`);
      }
      return wrong;
    },
  },
  {
    name: "one-file",
    seed: account,
    entries: [brokerEntry()],
    wide: true,
    checks: (state) => {
      const wrong = [];
      if (state.rows !== 1) wrong.push(`rows: ${state.rows}`);
      if (!state.cardShown) wrong.push("the first file did not bring the queue card back");
      if (state.pills[0] !== "Ready") wrong.push(`pill: ${JSON.stringify(state.pills)}`);
      if (!/17 holdings/.test(state.facts[0] || "")) {
        wrong.push(`consequence: ${JSON.stringify(state.facts)}`);
      }
      if (!/Matches Demat · Zerodha · …8054/.test(state.accounts[0] || "")) {
        wrong.push(`account: ${JSON.stringify(state.accounts)}`);
      }
      if (state.bar !== "") {
        wrong.push(`bar: ${JSON.stringify(state.bar)} (one ready file hides the bar)`);
      }
      return wrong;
    },
  },
  {
    name: "cas-one-file",
    seed: account,
    entries: [casEntry()],
    checks: (state) => {
      const wrong = [];
      if (state.rows !== 1) wrong.push(`rows: ${state.rows}`);
      if (state.pills[0] !== "Ready") wrong.push(`pill: ${JSON.stringify(state.pills)}`);
      if (!/NSDL\/CDSL \(CAS\)/.test(state.facts[0] || "")) {
        wrong.push(`the row type is not NSDL/CDSL (CAS): ${JSON.stringify(state.facts)}`);
      }
      if (!/12 holdings/.test(state.facts[0] || "")) {
        wrong.push(`consequence: ${JSON.stringify(state.facts)}`);
      }
      if (!/Matches Demat · Zerodha · …8054/.test(state.accounts[0] || "")) {
        wrong.push(`account: ${JSON.stringify(state.accounts)}`);
      }
      if (state.bar !== "") {
        wrong.push(`bar: ${JSON.stringify(state.bar)} (one ready file hides the bar)`);
      }
      return wrong;
    },
  },
  {
    name: "matched-change-open",
    seed: [account, hdfcAccount(), bondAccount],
    entries: [brokerEntry()],
    menu: true,
    wide: true,
    checks: (state) => {
      const wrong = [];
      if (state.rows !== 1) wrong.push(`rows: ${state.rows}`);
      if (state.pills[0] !== "Ready") wrong.push(`pill: ${JSON.stringify(state.pills)}`);
      const current = state.radios.find((row) => /Demat · Zerodha · …8054/.test(row.name));
      if (!current || !current.checked || !current.recommended) {
        wrong.push(`current account choice: ${JSON.stringify(state.radios)}`);
      }
      if (!current || !/client ID match/.test(current.meta)) {
        wrong.push(`the current row lost its client ID evidence: ${JSON.stringify(current)}`);
      }
      const replacement = state.radios.find((row) => /Demat · HDFC · …1111/.test(row.name));
      if (!replacement || !/10 of 17 ISINs match/.test(replacement.meta)) {
        wrong.push(`replacement account choice: ${JSON.stringify(state.radios)}`);
      }
      if (state.radios.some((row) => /Bonds · portfolio/.test(row.name))) {
        wrong.push(`a bond portfolio was offered: ${JSON.stringify(state.radios)}`);
      }
      const create = state.radios.find((row) => /^New account/.test(row.name));
      if (!create || create.meta !== "17 holdings") {
        wrong.push(`create choice: ${JSON.stringify(state.radios)}`);
      }
      if (state.bar !== "") {
        wrong.push(`bar: ${JSON.stringify(state.bar)} (one ready file hides the bar)`);
      }
      return wrong;
    },
  },
  {
    name: "keyless-overlap",
    seed: [zerodhaOverlapAccount(), iciciOverlapAccount()],
    entries: [brokerEntry("", overlapRows)],
    menu: true,
    wide: true,
    checks: (state) => {
      const wrong = [];
      if (state.rows !== 1) wrong.push(`rows: ${state.rows}`);
      if (state.pills[0] !== "Ready") wrong.push(`pill: ${JSON.stringify(state.pills)}`);
      if (!/Matches Demat · Zerodha · …8002/.test(state.accounts[0] || "")) {
        wrong.push(`the largest overlap is not the target: ${JSON.stringify(state.accounts)}`);
      }
      if (/ISINs? match/.test(state.accounts[0] || "")) {
        wrong.push(`the settled line repeats the overlap count: ${JSON.stringify(state.accounts)}`);
      }
      if (!state.radios.some((row) => /Demat · Zerodha · …8002/.test(row.name)
        && /16 of 16 ISINs match/.test(row.meta) && row.recommended && row.checked)) {
        wrong.push(`the largest overlap is not recommended: ${JSON.stringify(state.radios)}`);
      }
      if (!state.radios.some((row) => /ICICI Direct · …3122/.test(row.name)
        && /4 of 16 ISINs match/.test(row.meta))) {
        wrong.push(`the 4-of-16 candidate is missing: ${JSON.stringify(state.radios)}`);
      }
      if (state.docWidth > state.width + 1) {
        wrong.push(`sideways scroll: ${state.docWidth} > ${state.width}`);
      }
      return wrong;
    },
  },
  {
    name: "demat-mismatch",
    seed: [mismatchedDematAccount(), iciciOverlapAccount()],
    entries: [digifinnDematEntry("9999000000000907", overlapRows)],
    focus: true,
    wide: true,
    checks: (state) => {
      const wrong = [];
      if (state.rows !== 1) wrong.push(`rows: ${state.rows}`);
      if (state.pills[0] !== "Needs an account") {
        wrong.push(`pill: ${JSON.stringify(state.pills)}`);
      }
      const prompt = state.prompts[0];
      if (!state.picker || state.oldChooser) {
        wrong.push(`the chooser is not one section: ${JSON.stringify({
          picker: state.picker, oldChooser: state.oldChooser })}`);
      }
      if (!prompt || !/^Which account holds this file\?$/.test(prompt.text)) {
        wrong.push(`the chooser prompt is not the question: ${JSON.stringify(prompt)}`);
      } else {
        if (prompt.color !== prompt.bodyColor) {
          wrong.push(`the chooser prompt is not body ink: ${JSON.stringify(prompt)}`);
        }
        if (prompt.size < 13.5) {
          wrong.push(`the chooser prompt is ${prompt.size}px`);
        }
      }
      if (state.noteDetails[0]) {
        wrong.push(`the chooser repeats a count: ${JSON.stringify(state.noteDetails)}`);
      }
      if (!state.radioGroups.length
        || state.radioGroups[0].role !== "radiogroup"
        || state.radioGroups[0].label !== "Which account holds this file?") {
        wrong.push(`the radio group is missing: ${JSON.stringify(state.radioGroups)}`);
      }
      const zerodha = state.radios.find((row) => /Demat · Zerodha · …8002/.test(row.name));
      const icici = state.radios.find((row) => /ICICI Direct · …3122/.test(row.name));
      const create = state.radios.find((row) => /New account/.test(row.name));
      if (!zerodha) {
        wrong.push(`the 16-of-16 account is missing: ${JSON.stringify(state.radios)}`);
      } else {
        if (!/16 of 16 ISINs match/.test(zerodha.meta)) wrong.push(`zerodha meta: ${zerodha.meta}`);
        if (!/names demat …0907, not this account/.test(zerodha.meta)) {
          wrong.push(`zerodha does not name the mismatch: ${zerodha.meta}`);
        }
        if (zerodha.recommended) wrong.push("a mismatched account carries the recommendation");
        if (zerodha.checked) wrong.push("a mismatched account is preselected");
        if (zerodha.inputType !== "radio" || !zerodha.label) {
          wrong.push(`the candidate row is not one radio label: ${JSON.stringify(zerodha)}`);
        }
        if (!/View holdings \(16\)/.test(zerodha.holdings) || !zerodha.holdingsInside) {
          wrong.push(`the 16 holdings are not in the row: ${JSON.stringify(zerodha)}`);
        }
        if (zerodha.border === "0px") wrong.push("the radio row has no border");
        if (zerodha.useButtons) wrong.push("the pending row has a per-row button");
        if (zerodha.warning) wrong.push(`the demat warning is back: ${zerodha.warning}`);
      }
      if (!icici) wrong.push(`the 4-of-16 candidate is missing: ${JSON.stringify(state.radios)}`);
      else {
        if (!/4 of 16 ISINs match/.test(icici.meta)) wrong.push(`icici meta: ${icici.meta}`);
        if (icici.checked) wrong.push("a non-recommended row is preselected");
        if (icici.recommended) wrong.push("a second row carries the recommendation");
      }
      // A printed demat that matches nothing on file is the one case that
      // offers Create, and the honest answer is that the account is missing.
      // The nearest overlap stays a candidate; it is never preselected.
      if (!create) wrong.push(`the New account row is missing: ${JSON.stringify(state.radios)}`);
      else {
        if (!/names demat …0907, which is not on file/.test(create.meta)) {
          wrong.push(`the create row does not name the missing demat: ${create.meta}`);
        }
        if (!/16 holdings/.test(create.meta)) {
          wrong.push(`the create row does not count the holdings: ${create.meta}`);
        }
        if (/DigiFinn demat/.test(`${create.name} ${create.meta}`)) {
          wrong.push(`the create row invented a DP: ${JSON.stringify(create)}`);
        }
        if (!create.recommended) wrong.push("the missing account is not recommended");
        if (!create.checked) wrong.push("the missing account is not preselected");
        if (create.pressLabel !== "Create a new account and import") {
          wrong.push(`the create row has no named press: ${create.pressLabel}`);
        }
      }
      if (state.radios.some((row) => row.useButtons)) {
        wrong.push("a pending radio row carries a write button");
      }
      if (state.radios.some((row) => row.warning)) {
        wrong.push("a pending radio row carries a demat warning");
      }
      const groupNames = new Set(state.radios.map((row) => row.inputName));
      if (groupNames.size !== 1 || ![...groupNames][0]) {
        wrong.push(`the radio rows do not share one group: ${JSON.stringify([...groupNames])}`);
      }
      if (state.radioPress !== "Create a new account and import"
        || !state.radioPressVisible) {
        wrong.push(`the one press does not name the choice: ${JSON.stringify(state.radioPress)}`);
      }
      const focused = state.radios.find((row) => row.focus);
      if (!focused) wrong.push("the focused radio row is missing");
      else if (focused.outlineStyle !== "solid" || focused.outline !== "2px") {
        wrong.push(`the radio row has no focus ring: ${JSON.stringify(focused)}`);
      }
      if (state.docWidth > state.width + 1) {
        wrong.push(`sideways scroll: ${state.docWidth} > ${state.width}`);
      }
      return wrong;
    },
  },
  {
    name: "payout-and-import",
    seed: [account, payoutAccount],
    entries: [brokerEntry(), payoutEntry()],
    checks: (state) => {
      const wrong = [];
      if (state.rows !== 2) wrong.push(`rows: ${state.rows}`);
      if (state.pills.some((pill) => pill !== "Ready")) {
        wrong.push(`pills: ${JSON.stringify(state.pills)}`);
      }
      if (state.bar !== "Import 1 ready file and save 1 payout") {
        wrong.push(`bar: ${JSON.stringify(state.bar)}`);
      }
      if (state.proposals.length !== 0) {
        wrong.push(`a row primary sits beside the bar: ${JSON.stringify(state.proposals)}`);
      }
      if (state.accountCards.length !== 2) {
        wrong.push(`account controls: ${JSON.stringify(state.accountCards)}`);
      }
      if (state.barTop != null && state.lastRowBottom != null
        && state.barTop < state.lastRowBottom) {
        wrong.push("the bar covers the rows");
      }
      return wrong;
    },
  },
  {
    name: "payout-pending",
    seed: [payoutAccount, payoutSecondAccount()],
    entries: [payoutPendingEntry()],
    wide: true,
    checks: (state) => {
      const wrong = [];
      if (state.rows !== 1) wrong.push(`rows: ${state.rows}`);
      if (state.pills[0] !== "Needs an account") {
        wrong.push(`pill: ${JSON.stringify(state.pills)}`);
      }
      if (state.prompts[0]?.text !== "Which account holds this file?") {
        wrong.push(`prompt: ${JSON.stringify(state.prompts)}`);
      }
      if (/80%/.test(state.notes[0] || "")) {
        wrong.push(`the threshold sentence is back: ${JSON.stringify(state.notes)}`);
      }
      if (state.radios.length !== 2) {
        wrong.push(`payout radios: ${JSON.stringify(state.radios)}`);
      }
      if (state.radios.some((row) => row.inputType !== "radio" || !row.label)) {
        wrong.push(`a payout row is not one radio label: ${JSON.stringify(state.radios)}`);
      }
      if (state.radios.some((row) => row.useButtons)) {
        wrong.push("a payout radio row carries a write button");
      }
      if (state.radios.some((row) => row.warning)) {
        wrong.push("a payout radio row carries a demat warning");
      }
      if (!state.radios.some((row) => /1 of 2 ISINs match/.test(row.meta))) {
        wrong.push(`the overlap count is missing: ${JSON.stringify(state.radios)}`);
      }
      const selected = state.radios.find((row) => row.checked);
      if (!selected || !selected.recommended) {
        wrong.push(`the recommended payout account is not preselected: ${
          JSON.stringify(selected)}`);
      }
      if (!/^Save to /.test(state.radioPress || "") || !state.radioPressVisible) {
        wrong.push(`the payout press: ${JSON.stringify(state.radioPress)}`);
      }
      if (state.docWidth > state.width + 1) {
        wrong.push(`sideways scroll: ${state.docWidth} > ${state.width}`);
      }
      return wrong;
    },
  },
  {
    name: "locked",
    seed: null,
    entries: [{
      id: "inbox-render-locked", name: "cdsl-cas-oct-2026.pdf", size: 4096,
      status: "locked", kind: "cas", broker: "", asOf: "", accountKey: "",
      accountKind: "", rows: [], firstBuyByIsin: {}, termsByIsin: [],
      termsByLabel: [], error: PDF_PASSWORD_WRONG, file: null,
    }],
    checks: (state) => {
      const wrong = [];
      if (state.rows !== 1) wrong.push(`rows: ${state.rows}`);
      if (state.pills[0] !== "Needs password") wrong.push(`pill: ${JSON.stringify(state.pills)}`);
      if (!state.passwordInput) wrong.push("the password field is not in the row");
      if (!/Usually your PAN in capitals · used once, not stored/.test(state.passwordHint || "")) {
        wrong.push(`hint: ${JSON.stringify(state.passwordHint)}`);
      }
      if (state.accounts.length) wrong.push("a locked file named an account before it opened");
      if (state.bar !== "") {
        wrong.push(`bar: ${JSON.stringify(state.bar)} (an inert bar is not drawn)`);
      }
      return wrong;
    },
  },
  {
    name: "no-account",
    seed: null,
    entries: [brokerEntry(UNMATCHED_ID)],
    checks: (state) => {
      const wrong = [];
      if (state.rows !== 1) wrong.push(`rows: ${state.rows}`);
      if (state.pills[0] !== "Needs an account") wrong.push(`pill: ${JSON.stringify(state.pills)}`);
      if (!/Create Zerodha demat …9999 and import/.test(state.proposals.join(" "))) {
        wrong.push(`proposal: ${JSON.stringify(state.proposals)}`);
      }
      if (state.accounts.length) wrong.push("an unresolved file named a target account");
      if (state.bar !== "") {
        wrong.push(`bar: ${JSON.stringify(state.bar)} (an inert bar is not drawn)`);
      }
      return wrong;
    },
  },
  {
    name: "create-first-radio",
    seed: [account],
    entries: [brokerEntry(UNMATCHED_ID)],
    checks: (state) => {
      const wrong = [];
      if (state.rows !== 1) wrong.push(`rows: ${state.rows}`);
      if (state.pills[0] !== "Needs an account") {
        wrong.push(`pill: ${JSON.stringify(state.pills)}`);
      }
      const create = state.radios[0];
      if (!create || !/^New account/.test(create.name)) {
        wrong.push(`the create row is not first: ${JSON.stringify(state.radios)}`);
      } else {
        if (!create.checked || !create.recommended) {
          wrong.push(`the create row is not the preselect: ${JSON.stringify(create)}`);
        }
        if (create.meta !== "17 holdings") {
          wrong.push(`the create row is not only its count: ${create.meta}`);
        }
        if (/Demat|From this file/.test(`${create.name} ${create.meta}`)) {
          wrong.push(`the create row carries demat text: ${JSON.stringify(create)}`);
        }
      }
      if (!state.radios.some((row) => /Zerodha/.test(row.name))) {
        wrong.push(`the account on file is missing: ${JSON.stringify(state.radios)}`);
      }
      if (state.radios.some((row) => row.useButtons)) {
        wrong.push("a pending radio row carries a write button");
      }
      if (state.radioPress !== "Create a new account and import") {
        wrong.push(`the one press: ${JSON.stringify(state.radioPress)}`);
      }
      return wrong;
    },
  },
  {
    name: "create-target",
    seed: null,
    entries: [brokerEntry("SYN500", rows28)],
    choices: { "zerodha:SYN500": "__create__" },
    checks: (state) => {
      const wrong = [];
      if (state.rows !== 1) wrong.push(`rows: ${state.rows}`);
      if (state.pills[0] !== "Ready") wrong.push(`pill: ${JSON.stringify(state.pills)}`);
      if (state.accounts[0] !== "New account") {
        wrong.push(`account line: ${JSON.stringify(state.accounts)}`);
      }
      if (state.accounts.some((line) => /^·| · /.test(line))) {
        wrong.push(`the evidence starts with a separator: ${JSON.stringify(state.accounts)}`);
      }
      if (state.bar !== "") {
        wrong.push(`bar: ${JSON.stringify(state.bar)} (one ready file hides the bar)`);
      }
      return wrong;
    },
  },
  {
    name: "two-files",
    seed: account,
    entries: [casEntry(), brokerEntry()],
    checks: (state) => {
      const wrong = [];
      if (state.rows !== 2) wrong.push(`rows: ${state.rows}`);
      if (state.plans !== 1) wrong.push(`plans: ${state.plans}`);
      if (state.pills.some((pill) => pill !== "Ready")) {
        wrong.push(`pills: ${JSON.stringify(state.pills)}`);
      }
      if (state.groups[0] !== "Goes with the NSDL/CDSL (CAS) above") {
        wrong.push(`group: ${JSON.stringify(state.groups)}`);
      }
      if (state.bar !== "Import 2 ready files") wrong.push(`bar: ${state.bar}`);
      if (state.barDisabled) wrong.push("the two-file bar is disabled");
      if (state.proposals.some((line) => /^Import this file$/.test(line))) {
        wrong.push(`the plan row repeats the batch press: ${JSON.stringify(state.proposals)}`);
      }
      return wrong;
    },
  },
  {
    name: "failure",
    seed: null,
    entries: [{
      id: "inbox-render-failure", name: "notes.txt", size: 128,
      status: "error", kind: "", broker: "", asOf: "", accountKey: "",
      accountKind: "", rows: [], firstBuyByIsin: {}, termsByIsin: [],
      termsByLabel: [],
      error: "This file is not a CAS, broker holdings report or bank statement. Nothing was read.",
      file: null,
    }],
    checks: (state) => {
      const wrong = [];
      if (state.rows !== 1) wrong.push(`rows: ${state.rows}`);
      if (state.pills[0] !== "Couldn't read") wrong.push(`pill: ${JSON.stringify(state.pills)}`);
      if (!/not a CAS, broker holdings report or bank statement/.test(state.notes[0] || "")) {
        wrong.push(`note: ${JSON.stringify(state.notes)}`);
      }
      if (state.bar !== "") {
        wrong.push(`bar: ${JSON.stringify(state.bar)} (an inert bar is not drawn)`);
      }
      return wrong;
    },
  },
];

function pageScript(scenario) {
  return `(async () => {
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
  const store = await import("./db.js");
  await store.clearAll();
  const seed = ${JSON.stringify(scenario.seed)};
  const seeds = Array.isArray(seed) ? seed : (seed ? [seed] : []);
  for (const item of seeds) {
    const { rows: seedRows, ...fields } = item;
    await store.createAccount(fields);
    if (seedRows.length) await store.replaceHoldings(fields.id, seedRows, "2026-09-30");
  }
  go("import");
  await sleep(900);
  const state = window.bpImportInbox;
  state.entries.length = 0;
  state.bundles.length = 0;
  state.plans.length = 0;
  state.choices = ${JSON.stringify(scenario.choices || {})};
  state.acceptAsk = {};
  state.receipts = [];
  state.accountRows = null;
  state.entries.push(...${JSON.stringify(scenario.entries)});
  // Re-entering the page runs the real planner over the staged entries. Nothing
  // here writes a plan by hand.
  go("import");
  await sleep(1400);
  if (${scenario.menu ? "true" : "false"}) {
    const control = document.querySelector(
      "#import-inbox-host .import-row details.import-row-account-control");
    control?.querySelector("summary")?.click();
    await sleep(250);
  }
  if (${scenario.focus ? "true" : "false"}) {
    const choice = document.querySelector(
      ".import-account-radio-row.on .import-radio-input")
      || document.querySelector(".import-account-radio-row .import-radio-input")
      || document.querySelector(".import-account-option.on .import-account-choice")
      || document.querySelector(".import-account-option .import-account-choice");
    choice?.focus();
    await sleep(150);
  }

  const text = (node) => (node?.textContent || "").replace(/\\s+/g, " ").trim();
  const host = document.getElementById("import-inbox-host");
  const rows = [...host.querySelectorAll(".import-row")];
  const bar = host.querySelector(".import-batchbar .btn");
  const bubbles = [...document.querySelectorAll(".import-type")];
  const drop = document.getElementById("import-inbox-drop");
  const empty = host.querySelector(".import-empty");
  const controls = [...document.querySelectorAll(".import-type, .import-batchbar .btn, .import-row .btn, .import-row-pw input, .import-row-account-control summary, .import-row-account select, .import-row-account-menu select, .import-row-account-menu input:not([type='radio']), .import-drop")]
    .filter((node) => !node.closest("details:not([open])"))
    .filter((node) => {
      const style = getComputedStyle(node);
      return style.display !== "none" && style.visibility !== "hidden"
        && node.getClientRects().length > 0;
    })
    .map((node) => ({ tag: node.tagName, text: text(node).slice(0, 40),
      height: Math.round(node.getBoundingClientRect().height) }));
  const short = controls.filter((item) => item.height > 0 && item.height < 44);
  const accountLines = [...document.querySelectorAll(".import-row-account")]
    .filter((node) => node.tagName === "SPAN")
    .map((node) => {
      const box = node.getBoundingClientRect();
      const name = node.querySelector("b");
      const style = getComputedStyle(node);
      return { h: Math.round(box.height),
        nameH: name ? Math.round(name.getBoundingClientRect().height) : 0,
        lineHeight: style.lineHeight,
        whiteSpace: style.whiteSpace, textOverflow: style.textOverflow,
        scrollW: node.scrollWidth, clientW: node.clientWidth };
    })
    .filter((item) => item.h > 0);
  const accountCards = [...host.querySelectorAll(".import-row-account-control")]
    .map((control) => {
      const summary = control.querySelector("summary");
      return { open: !!control.open,
        border: summary ? getComputedStyle(summary).borderTopWidth : "",
        pill: !!(summary && summary.querySelector(".import-pill")),
        evidence: text(summary && summary.querySelector(".import-row-facts")) };
    });
  const radioGroups = [...host.querySelectorAll(".import-account-radios")]
    .map((group) => ({ role: group.getAttribute("role"),
      label: group.getAttribute("aria-label"),
      choiceKey: group.dataset.choiceKey || "" }));
  const radios = [...host.querySelectorAll(".import-account-radio-row")]
    .map((row) => {
      const input = row.querySelector(".import-radio-input");
      const details = row.querySelector(".import-choice-holdings");
      return { name: text(row.querySelector(".import-choice-name")),
        meta: text(row.querySelector(".import-choice-meta")),
        checked: !!input?.checked,
        inputName: input?.name || "",
        inputType: input?.type || "",
        inputWidth: input ? Math.round(input.getBoundingClientRect().width) : 0,
        inputHeight: input ? Math.round(input.getBoundingClientRect().height) : 0,
        rowWidth: Math.round(row.getBoundingClientRect().width),
        label: !!row.querySelector("label.import-account-radio"),
        recommended: !!row.querySelector(".import-pill.good"),
        holdings: details ? text(details.querySelector("summary")) : "",
        holdingsInside: !!details,
        pressLabel: row.dataset.pressLabel || "",
        useButtons: row.querySelectorAll(".import-choice-use").length,
        warning: text(row.querySelector(".import-choice-warning")),
        focus: row.contains(document.activeElement),
        border: getComputedStyle(row).borderTopWidth,
        outline: getComputedStyle(row).outlineWidth,
        outlineStyle: getComputedStyle(row).outlineStyle };
    });
  const radioPress = host.querySelector(".import-radio-press");
  const radioPressVisible = !!radioPress?.getClientRects().length;
  const changeRects = [...document.querySelectorAll(".import-row-change")]
    .map((node) => {
      // The control's border is the row edge; the Change word sits inside its
      // padding, so measure the summary it belongs to.
      const summary = node.closest("summary") || node;
      const box = summary.getBoundingClientRect();
      return { h: Math.round(node.getBoundingClientRect().height),
        right: Math.round(box.right) };
    });
  const pillRights = [...document.querySelectorAll(".import-row-pill")]
    .map((node) => Math.round(node.getBoundingClientRect().right));
  const bubbleMetrics = bubbles.map((node) => {
    const label = node.querySelector(".import-type-name");
    return { h: Math.round(node.getBoundingClientRect().height),
      labelH: label ? Math.round(label.getBoundingClientRect().height) : 0 };
  });
  const optionCards = [...host.querySelectorAll(".import-account-option")]
    .filter((node) => {
      const details = node.closest("details");
      return (!details || details.open) && node.getClientRects().length > 0;
    });
  const menuRowNodes = optionCards.map((card) =>
    card.querySelector(".import-account-choice")).filter(Boolean);
  const menuRows = menuRowNodes.map((node) => {
    const box = node.getBoundingClientRect();
    const hits = node.querySelector(".import-choice-hits");
    const hitsBox = hits?.getBoundingClientRect();
    return { h: Math.round(box.height),
      hitsLeft: hitsBox ? Math.round(hitsBox.left) : null,
      selected: node.classList.contains("on"),
      check: text(node.querySelector(".import-choice-check")),
      badge: text(hits),
      name: text(node.querySelector(".import-choice-name")) };
  });
  const changeMenuList = host.querySelector(
    ".import-row-account-control[open] .import-account-list");
  const menuLastBottom = changeMenuList
    ? Math.round(changeMenuList.getBoundingClientRect().bottom) : null;
  const menuCards = optionCards.map((card) => {
    const choice = card.querySelector(".import-account-choice");
    const pill = choice?.querySelector(".import-pill.good");
    const details = card.querySelector(".import-choice-holdings");
    const use = card.querySelector(".import-choice-use");
    const footer = card.querySelector(".import-choice-footer");
    return {
      name: text(card.querySelector(".import-choice-name")),
      meta: text(card.querySelector(".import-choice-meta")),
      recommended: !!pill,
      pillBorder: pill ? getComputedStyle(pill).borderTopWidth : "",
      pillTransform: pill ? getComputedStyle(pill).textTransform : "",
      warning: text(card.querySelector(".import-choice-warning")),
      holdings: details ? text(details.querySelector("summary")) : "",
      holdingsInside: !!details,
      holdingsInFooter: !!(footer && details && footer.contains(details)),
      footer: !!footer,
      use: text(use),
      usePrimary: !!use && use.classList.contains("primary"),
      useGhost: !!use && use.classList.contains("ghost"),
      useHeight: use ? Math.round(use.getBoundingClientRect().height) : 0,
      cardBorder: getComputedStyle(card).borderTopWidth,
      choiceBorder: choice ? getComputedStyle(choice).borderTopWidth : "",
      cardFocus: card.contains(document.activeElement),
      cardOutline: getComputedStyle(card).outlineWidth,
      cardOutlineStyle: getComputedStyle(card).outlineStyle,
      choiceOutline: choice ? getComputedStyle(choice).outlineWidth : "",
      choiceOutlineStyle: choice ? getComputedStyle(choice).outlineStyle : "",
    };
  });
  const createDivider = text(host.querySelector(".import-account-or"));
  const decisionCards = [...host.querySelectorAll(".import-account-option")]
    .filter((card) => !card.closest("details"))
    .map((card) => text(card.querySelector(".import-choice-name")));
  const lastRowBottom = rows.length
    ? Math.round(rows[rows.length - 1].getBoundingClientRect().bottom) : null;
  const actionButtons = [...host.querySelectorAll(".import-row-actions .btn")];
  const barBox = host.querySelector(".import-batchbar");
  const removeBottom = actionButtons.length
    ? Math.round(actionButtons[actionButtons.length - 1].getBoundingClientRect().bottom)
    : null;
  const barTop = barBox ? Math.round(barBox.getBoundingClientRect().top) : null;
  // The bar sits at the bottom of the queue; bring the top of the queue into
  // view so one shot carries the drop zone, the bubbles and the first rows.
  // An open account menu is the thing to read, so that row leads instead.
  const focus = ${scenario.menu ? "true" : "false"}
    ? document.querySelector("#import-inbox-host .import-row")
    : document.querySelector(".import-shell");
  focus.scrollIntoView({ block: "start" });
  window.scrollBy(0, -80);

  return JSON.stringify({
    width: innerWidth,
    theme: document.documentElement.dataset.theme || "system",
    bubbles: bubbles.length,
    bubbleLabels: bubbles.map(text),
    drop: !!drop,
    cardShown: !!document.querySelector(".import-queue-card")?.getClientRects().length,
    rows: rows.length,
    plans: (state.plans || []).length,
    pills: rows.map((row) => text(row.querySelector(".import-row-pill"))),
    facts: rows.map((row) => text(row.querySelector(".import-row-facts"))),
    accounts: rows.map((row) => text(row.querySelector("span.import-row-account")))
      .filter(Boolean),
    notes: rows.map((row) => text(row.querySelector(".import-row-note"))),
    prompts: rows.map((row) => {
      const node = row.querySelector(".import-row-note.prompt");
      return node ? { text: text(node), color: getComputedStyle(node).color,
        bodyColor: getComputedStyle(document.body).color,
        size: Math.round(Number.parseFloat(getComputedStyle(node).fontSize) * 10) / 10 }
        : null;
    }),
    noteDetails: rows.map((row) => text(row.querySelector(".import-row-note-detail"))),
    groups: rows.map((row) => text(row.querySelector(".import-row-group"))).filter(Boolean),
    proposals: [...host.querySelectorAll(".import-row .btn.primary")]
      .filter((node) => !node.closest("details:not([open])"))
      .filter((node) => node.getClientRects().length > 0).map(text),
    picker: !!host.querySelector(".import-row-account-picker"),
    oldChooser: !!host.querySelector("details.import-row-more.import-row-account"),
    passwordInput: !!host.querySelector(".import-row-pw input[type=password]"),
    passwordHint: text(host.querySelector(".import-row-pw .import-row-note")),
    bar: text(bar),
    barDisabled: !!bar?.disabled,
    emptyText: text(empty),
    menuItems: [...document.querySelectorAll(
      ".import-row-account-control[open] .import-account-choice, "
      + ".import-row-account-picker .import-account-choice")].map(text),
    menuRows, menuLastBottom,
    menuCards, createDivider, decisionCards, lastRowBottom,
    controls: controls.length,
    shortControls: short,
    docWidth: document.documentElement.scrollWidth,
    accountLines, changeRects, pillRights, bubbleMetrics, accountCards,
    radioGroups, radios, radioPress: text(radioPress), radioPressVisible,
    removeBottom, barTop,
  });
})()`;
}

const FLOWS = [
  {
    name: "two-files-one-plan",
    seed: account,
    entries: [casEntry(), brokerEntry()],
    body: `
      const bar = () => document.querySelector(".import-batchbar .btn");
      const before = text(bar());
      if (before !== "Import 2 ready files") throw new Error("bar before: " + before);
      bar().click();
      await waitFor(() => document.querySelectorAll(".import-row-receipt").length === 2,
        "two receipts");
      const receipts = [...document.querySelectorAll(".import-row-receipt")]
        .map((row) => ({ name: text(row.querySelector(".import-row-name")),
          text: text(row.querySelector(".import-row-note")),
          pill: text(row.querySelector(".import-row-pill")) }));
      const holdings = (await store.listHoldings("${account.id}")).length;
      return JSON.stringify({ before, after: text(bar()), receipts, holdings,
        plans: (window.bpImportInbox.plans || []).length });
    `,
    checks: (state) => {
      const wrong = [];
      if (state.after !== "") {
        wrong.push(`bar after: ${JSON.stringify(state.after)} (nothing was left to run)`);
      }
      if (state.receipts.length !== 2) wrong.push(`receipts: ${state.receipts.length}`);
      if (state.receipts.some((item) => item.pill !== "Imported")) {
        wrong.push(`receipt pills: ${JSON.stringify(state.receipts)}`);
      }
      if (state.holdings !== 17) wrong.push(`holdings: ${state.holdings}`);
      if (state.plans !== 0) wrong.push(`plans after: ${state.plans}`);
      return wrong;
    },
  },
  {
    name: "locked-does-not-block",
    seed: account,
    entries: [brokerEntry(), {
      id: "inbox-render-locked-flow", name: "cdsl-cas-oct-2026.pdf", size: 4096,
      status: "locked", kind: "cas", broker: "", asOf: "", accountKey: "",
      accountKind: "", rows: [], firstBuyByIsin: {}, termsByIsin: [],
      termsByLabel: [], error: PDF_PASSWORD_WRONG, file: null,
    }],
    body: `
      const bar = () => document.querySelector(".import-batchbar .btn");
      const before = text(bar());
      if (before !== "Import 1 ready file") throw new Error("bar before: " + before);
      bar().click();
      await waitFor(() => document.querySelectorAll(".import-row-receipt").length === 1,
        "one receipt");
      const rows = [...document.querySelectorAll("#import-inbox-host .import-row")]
        .map((row) => ({ name: text(row.querySelector(".import-row-name")),
          pill: text(row.querySelector(".import-row-pill")) }));
      const holdings = (await store.listHoldings("${account.id}")).length;
      return JSON.stringify({ before, after: text(bar()), rows, holdings });
    `,
    checks: (state) => {
      const wrong = [];
      if (state.before !== "Import 1 ready file") wrong.push(`bar before: ${state.before}`);
      if (state.after !== "") {
        wrong.push(`bar after: ${JSON.stringify(state.after)} (nothing was left to run)`);
      }
      if (!state.rows.some((row) => row.pill === "Needs password")) {
        wrong.push(`the locked row left: ${JSON.stringify(state.rows)}`);
      }
      if (state.holdings !== 17) wrong.push(`holdings: ${state.holdings}`);
      return wrong;
    },
  },
  {
    name: "cas-create-one-press",
    seed: null,
    entries: [casEntry()],
    body: `
      const row = () => document.querySelector("#import-inbox-host .import-row");
      const pill = () => text(row()?.querySelector(".import-row-pill"));
      if (pill() !== "Ready") throw new Error("pill before: " + pill());
      const barBefore = text(document.querySelector("#import-inbox-host .import-batchbar .btn"));
      if (barBefore !== "") throw new Error("a single ready file drew a bar: " + barBefore);
      const create = [...row().querySelectorAll(".btn.primary")]
        .find((button) => /^Create Zerodha demat/.test(text(button)));
      if (!create) throw new Error("the CAS Create proposal is missing");
      const label = text(create);
      create.click();
      await waitFor(() => document.querySelectorAll(".import-row-receipt").length === 1,
        "the CAS receipt");
      const accounts = await store.listAccounts();
      const holdings = accounts[0] ? (await store.listHoldings(accounts[0].id)).length : 0;
      return JSON.stringify({ label,
        bar: text(document.querySelector("#import-inbox-host .import-batchbar .btn")),
        accounts: accounts.map((item) => item.label),
        holdings, receipts: document.querySelectorAll(".import-row-receipt").length });
    `,
    checks: (state) => {
      const wrong = [];
      if (state.label !== "Create Zerodha demat …8054 and import") {
        wrong.push(`proposal: ${state.label}`);
      }
      if (state.bar !== "") {
        wrong.push(`bar: ${JSON.stringify(state.bar)} (one press leaves nothing to run)`);
      }
      if (state.receipts !== 1) wrong.push(`receipts: ${state.receipts}`);
      if (state.holdings !== 12) wrong.push(`holdings: ${state.holdings}`);
      return wrong;
    },
  },
  {
    name: "bank-one-file",
    seed: null,
    entries: [],
    body: `
      const csv = [
        "HDFC Bank Statement",
        "Date,Narration,Withdrawal,Deposit,Balance",
        "01-11-2026,Salary,0,1000,5000",
        "02-11-2026,Groceries,250,0,4750",
        "03-11-2026,Interest,0,50,4800",
      ].join("\\n");
      await window.bpImportInboxAdd([
        new File([csv], "statement.csv", { type: "text/csv" }),
      ]);
      await waitFor(() => document.querySelector(".import-row[data-bank]"),
        "the bank row");
      const row = () => document.querySelector(".import-row[data-bank]");
      const pill = () => text(row()?.querySelector(".import-row-pill"));
      if (pill() !== "Needs an account") throw new Error("pill before: " + pill());
      const create = [...row().querySelectorAll(".btn.primary")]
        .find((button) => /^Create /.test(text(button)));
      if (!create) throw new Error("the bank Create proposal is missing");
      const label = text(create);
      create.click();
      await waitFor(() => pill() === "Ready", "the bank row to become ready");
      const press = "Import this statement";
      await window.bpBatchImport();
      await waitFor(() => document.querySelectorAll(".import-row-receipt").length === 1,
        "the bank receipt");
      const entry = (window.bpBatch?.entries || [])[0] || {};
      const accounts = await store.listAccounts();
      return JSON.stringify({ label, press, accounts: accounts.map((item) => item.label),
        inserted: entry.result?.inserted || 0,
        receipts: document.querySelectorAll(".import-row-receipt").length });
    `,
    checks: (state) => {
      const wrong = [];
      if (!/^Create HDFC/.test(state.label)) wrong.push(`proposal: ${state.label}`);
      if (!/^Import/.test(state.press)) wrong.push(`press: ${state.press}`);
      if (state.inserted < 3) wrong.push(`inserted: ${state.inserted}`);
      if (state.receipts !== 1) wrong.push(`receipts: ${state.receipts}`);
      if (!state.accounts.some((label) => /HDFC/.test(label))) {
        wrong.push(`accounts: ${JSON.stringify(state.accounts)}`);
      }
      return wrong;
    },
  },
  {
    name: "change-target",
    seed: [account, hdfcAccount()],
    entries: [brokerEntry()],
    body: `
      const row = () => document.querySelector("#import-inbox-host .import-row");
      const accountText = () => text(row()?.querySelector(".import-row-account"));
      const facts = () => text(row()?.querySelector(".import-row-facts"));
      const openMenu = async () => {
        const control = row().querySelector("details.import-row-account-control");
        control.querySelector("summary").click();
        await sleep(200);
        return control;
      };
      const before = facts();
      const menu = await openMenu();
      const rows = [...menu.querySelectorAll(".import-account-radio-row")];
      const names = rows.map(text);
      const hdfc = rows.find((item) => /HDFC/.test(text(item)));
      if (!hdfc) throw new Error("the HDFC account is not offered: " + JSON.stringify(names));
      hdfc.querySelector(".import-radio-input").click();
      await waitFor(() => /HDFC/.test(accountText()), "the HDFC target");
      const afterTarget = accountText();
      const afterFacts = facts();
      const barAfter = text(document.querySelector(".import-batchbar .btn"));
      const createMenu = await openMenu();
      const create = [...createMenu.querySelectorAll(".import-account-radio-row")]
        .find((item) => /^New account/.test(text(item)));
      if (!create) throw new Error("the new account is not offered");
      create.querySelector(".import-radio-input").click();
      await waitFor(() => /^New account/.test(accountText()), "the create target");
      const createTarget = accountText();
      const createFacts = facts();
      const createBar = text(document.querySelector(".import-batchbar .btn"));
      const press = row()?.querySelector(".import-row-actions .btn.primary");
      if (!press) throw new Error("the create press is missing");
      const pressLabel = text(press);
      press.click();
      await waitFor(() => document.querySelectorAll(".import-row-receipt").length === 1,
        "the receipt");
      const accounts = await store.listAccounts();
      return JSON.stringify({ before, names, afterTarget, afterFacts, barAfter,
        createTarget, createFacts, createBar, pressLabel,
        accounts: accounts.map((item) => item.label),
        receipts: document.querySelectorAll(".import-row-receipt").length });
    `,
    checks: (state) => {
      const wrong = [];
      if (!/17 holdings/.test(state.before)) wrong.push(`before: ${state.before}`);
      if (!state.names.some((line) => /HDFC/.test(line) && /10 of 17/.test(line))) {
        wrong.push(`HDFC choice: ${JSON.stringify(state.names)}`);
      }
      if (!state.names.some((line) => /New account/.test(line))) {
        wrong.push(`create choice: ${JSON.stringify(state.names)}`);
      }
      if (!/HDFC/.test(state.afterTarget)) wrong.push(`target: ${state.afterTarget}`);
      if (!/7 new · 10 updated/.test(state.afterFacts)) {
        wrong.push(`consequence after: ${state.afterFacts}`);
      }
      if (state.barAfter !== "") wrong.push(`bar after: ${JSON.stringify(state.barAfter)}`);
      if (!/^New account/.test(state.createTarget)) {
        wrong.push(`create target: ${state.createTarget}`);
      }
      if (state.createTarget !== "New account") {
        wrong.push(`the new-account line kept an evidence tail: ${state.createTarget}`);
      }
      if (/· New account|· From this file/.test(state.createTarget)) {
        wrong.push(`the evidence line starts with a separator: ${state.createTarget}`);
      }
      if (!/17 holdings/.test(state.createFacts)) {
        wrong.push(`create consequence: ${state.createFacts}`);
      }
      if (state.createBar !== "") wrong.push(`create bar: ${JSON.stringify(state.createBar)}`);
      if (state.receipts !== 1) wrong.push(`receipts: ${state.receipts}`);
      if (!state.accounts.some((label) => /…4567/.test(label))) {
        wrong.push(`new account: ${JSON.stringify(state.accounts)}`);
      }
      return wrong;
    },
  },
  {
    name: "keyless-overlap-open",
    seed: [zerodhaOverlapAccount(), iciciOverlapAccount()],
    entries: [brokerEntry("", overlapRows)],
    body: `
      const row = () => document.querySelector("#import-inbox-host .import-row");
      const accountText = () => text(row()?.querySelector(".import-row-account"));
      const facts = () => text(row()?.querySelector(".import-row-facts"));
      const before = { account: accountText(), facts: facts() };
      const control = row().querySelector("details.import-row-account-control");
      control.querySelector("summary").click();
      await sleep(250);
      const choices = [...control.querySelectorAll(".import-account-radio-row")];
      const icici = choices.find((item) => /ICICI Direct · …3122/.test(text(item)));
      if (!icici) {
        throw new Error("the 4-of-16 candidate is missing: " + JSON.stringify(choices.map(text)));
      }
      const candidate = text(icici);
      if (!/4 of 16 ISINs match/.test(candidate)) {
        throw new Error("the 4-of-16 count is missing: " + candidate);
      }
      const holdings = icici.querySelector("details.import-choice-holdings");
      if (!holdings) throw new Error("the candidate has no holdings disclosure");
      holdings.querySelector("summary").click();
      await sleep(200);
      const listed = [...holdings.querySelectorAll(".import-choice-holdings-list li")].map(text);
      const marked = holdings.querySelectorAll(
        ".import-choice-holdings-list .import-choice-in-file").length;
      if (listed.length !== 4) {
        throw new Error("the 4 holdings did not open: " + JSON.stringify(listed));
      }
      if (marked !== 4) throw new Error("the file's 4 ISINs are not marked: " + marked);
      // Choosing a different candidate is allowed, and the choice alone writes
      // nothing: the row still needs its Import press.
      icici.querySelector(".import-radio-input").click();
      await waitFor(() => /ICICI Direct · …3122/.test(accountText()), "the ICICI target");
      const target = accountText();
      const targetFacts = facts();
      const primary = [...row().querySelectorAll(".btn.primary")]
        .find((button) => /^Import/.test(text(button)));
      if (!primary) throw new Error("the chosen account has no Import press");
      const press = text(primary);
      primary.click();
      await waitFor(() => document.querySelectorAll(".import-row-receipt").length === 1,
        "the receipt");
      const zerodha = await store.listHoldings("demat-zerodha-8002");
      const iciciRows = await store.listHoldings("demat-icici-3122");
      const first = (rows) => rows.find((item) =>
        String(item.security_id || item.isin || "").toUpperCase() === "${overlapRows[0].isin}");
      return JSON.stringify({ before, candidate, listed, marked, target, targetFacts,
        press, zerodha: first(zerodha)?.quantity ?? null,
        icici: first(iciciRows)?.quantity ?? null,
        zerodhaRows: zerodha.length, iciciRows: iciciRows.length,
        receipts: document.querySelectorAll(".import-row-receipt").length });
    `,
    checks: (state) => {
      const wrong = [];
      if (!/Matches Demat · Zerodha · …8002/.test(state.before.account)) {
        wrong.push(`the largest overlap is not the recommendation: ${
          JSON.stringify(state.before)}`);
      }
      if (!/4 of 16 ISINs match/.test(state.candidate)) {
        wrong.push(`candidate: ${state.candidate}`);
      }
      if (state.listed.length !== 4) {
        wrong.push(`holdings opened: ${JSON.stringify(state.listed)}`);
      }
      if (state.marked !== 4) wrong.push(`marked holdings: ${state.marked}`);
      if (!/ICICI Direct · …3122/.test(state.target)) wrong.push(`target: ${state.target}`);
      if (!/^Import /.test(state.press)) wrong.push(`press: ${state.press}`);
      if (Number(state.zerodha) !== 9) {
        wrong.push(`the largest-overlap account was written: ${state.zerodha}`);
      }
      if (Number(state.icici) !== 10) {
        wrong.push(`the chosen account did not receive the file: ${state.icici}`);
      }
      if (state.zerodhaRows !== 16) wrong.push(`zerodha holdings: ${state.zerodhaRows}`);
      if (state.iciciRows !== 16) wrong.push(`icici holdings: ${state.iciciRows}`);
      if (state.receipts !== 1) wrong.push(`receipts: ${state.receipts}`);
      return wrong;
    },
  },
  {
    name: "radio-import",
    seed: [mismatchedDematAccount(), iciciOverlapAccount()],
    entries: [digifinnDematEntry("9999000000000907", overlapRows)],
    body: `
      const row = () => document.querySelector("#import-inbox-host .import-row");
      const radios = () => [...row().querySelectorAll(".import-account-radio-row")];
      const checked = () => row().querySelector(".import-radio-input:checked");
      const press = () => row().querySelector(".import-radio-press");
      const nameOf = (input) => text(input.closest(".import-account-radio-row")
        .querySelector(".import-choice-name"));
      const before = {
        prompt: text(row().querySelector(".import-row-note.prompt")),
        checked: nameOf(checked()),
        press: text(press()),
        names: radios().map((item) => text(item.querySelector(".import-choice-name"))),
        warnings: radios().map((item) => text(item.querySelector(".import-choice-warning"))),
      };
      if (!before.checked || !/Demat · Zerodha · …8002/.test(before.checked)) {
        throw new Error("the recommended account is not preselected: "
          + JSON.stringify(before));
      }
      if (before.warnings.some(Boolean)) {
        throw new Error("a demat warning is visible: " + JSON.stringify(before.warnings));
      }
      // The radios share one native group. Move to the ICICI row, then press
      // Enter on the radio: Enter is the one write.
      const icici = radios().find((item) =>
        /ICICI Direct · …3122/.test(text(item.querySelector(".import-choice-name"))));
      const iciciInput = icici?.querySelector(".import-radio-input");
      if (!iciciInput) throw new Error("the ICICI radio is missing");
      iciciInput.click();
      await sleep(150);
      const picked = { checked: nameOf(checked()), press: text(press()) };
      if (!/ICICI Direct · …3122/.test(picked.checked)) {
        throw new Error("the radio did not move: " + JSON.stringify(picked));
      }
      const pressText = picked.press;
      if (pressText !== "Import to ICICI Direct · …3122") {
        throw new Error("the press does not name the picked account: " + pressText);
      }
      checked().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await waitFor(() => document.querySelectorAll(".import-row-receipt").length === 1,
        "the receipt");
      const zerodha = await store.listHoldings("demat-zerodha-0907");
      const iciciRows = await store.listHoldings("demat-icici-3122");
      return JSON.stringify({ before, picked, pressText,
        receipts: document.querySelectorAll(".import-row-receipt").length,
        zerodhaRows: zerodha.length, iciciRows: iciciRows.length,
        plans: (window.bpImportInbox.plans || []).length });
    `,
    checks: (state) => {
      const wrong = [];
      if (state.before.prompt !== "Which account holds this file?") {
        wrong.push(`prompt: ${JSON.stringify(state.before.prompt)}`);
      }
      if (!/Demat · Zerodha · …8002/.test(state.before.checked || "")) {
        wrong.push(`preselection: ${JSON.stringify(state.before.checked)}`);
      }
      if (state.before.press !== "Import to Demat · Zerodha · …8002") {
        wrong.push(`press before: ${JSON.stringify(state.before.press)}`);
      }
      if (state.before.warnings.some(Boolean)) {
        wrong.push(`warnings: ${JSON.stringify(state.before.warnings)}`);
      }
      if (!/ICICI Direct · …3122/.test(state.picked.checked || "")) {
        wrong.push(`radio did not move: ${JSON.stringify(state.picked.checked)}`);
      }
      if (state.pressText !== "Import to ICICI Direct · …3122") {
        wrong.push(`press after: ${JSON.stringify(state.pressText)}`);
      }
      if (state.receipts !== 1) wrong.push(`receipts: ${state.receipts}`);
      if (state.zerodhaRows !== 16) wrong.push(`zerodha holdings: ${state.zerodhaRows}`);
      if (state.iciciRows !== 16) wrong.push(`icici holdings: ${state.iciciRows}`);
      if (state.plans !== 0) wrong.push(`plans left: ${state.plans}`);
      return wrong;
    },
  },
  {
    name: "radio-merged-import",
    seed: [mismatchedClientAccount(), iciciOverlapAccount()],
    entries: [brokerEntry(CLIENT_ID),
      digifinnDematEntry("9999000000000907", overlapRows)],
    body: `
      const row = () => [...document.querySelectorAll("#import-inbox-host .import-row")];
      const bar = () => text(document.querySelector(".import-batchbar .btn"));
      const beforeBar = bar();
      const holdingsOf = async () => store.listHoldings("demat-zerodha-0907");
      const firstIsin = "${overlapRows[0].isin}";
      const qty = (rows) => {
        const found = rows.find((item) =>
          String(item.security_id || item.isin || "").toUpperCase() === firstIsin);
        return found ? Number(found.quantity) : null;
      };
      const beforeQty = qty(await holdingsOf());
      const pendingRow = row().find((item) => item.querySelector(".import-radio-press"));
      if (!pendingRow) throw new Error("the pending radio row is missing");
      const press = pendingRow.querySelector(".import-radio-press");
      if (!press) throw new Error("the named import press is missing");
      const pressText = text(press);
      press.click();
      await waitFor(() => document.querySelectorAll(".import-row-receipt").length >= 1,
        "the merged plan receipt");
      const afterQty = qty(await holdingsOf());
      return JSON.stringify({ beforeBar, pressText, afterBar: bar(),
        receipts: document.querySelectorAll(".import-row-receipt").length,
        beforeQty, afterQty, rows: row().length,
        plans: (window.bpImportInbox.plans || []).length });
    `,
    checks: (state) => {
      const wrong = [];
      if (!/^Import 1 ready file/.test(state.beforeBar || "")) {
        wrong.push(`bar before: ${JSON.stringify(state.beforeBar)}`);
      }
      if (state.pressText !== "Import to Demat · Zerodha · …8002") {
        wrong.push(`press: ${JSON.stringify(state.pressText)}`);
      }
      if (state.afterBar !== "") {
        wrong.push(`bar after: ${JSON.stringify(state.afterBar)} (nothing was left to run)`);
      }
      if (state.receipts < 1) wrong.push(`receipts: ${state.receipts}`);
      if (state.beforeQty === state.afterQty) {
        wrong.push(`the holding did not change: ${state.beforeQty} -> ${state.afterQty}`);
      }
      if (Number(state.afterQty) !== 10) {
        wrong.push(`the merged write did not land: ${state.afterQty}`);
      }
      if (state.rows !== 0) wrong.push(`rows left: ${state.rows}`);
      if (state.plans !== 0) wrong.push(`plans left: ${state.plans}`);
      return wrong;
    },
  },
  {
    name: "change-target-cas",
    seed: [account],
    entries: [casEntry()],
    body: `
      const row = () => document.querySelector("#import-inbox-host .import-row");
      const control = row().querySelector("details.import-row-account-control");
      control.querySelector("summary").click();
      await sleep(200);
      const names = [...control.querySelectorAll(".import-account-radio-row")].map(text);
      return JSON.stringify({ facts: text(row().querySelector(".import-row-facts")),
        names, bar: text(document.querySelector(".import-batchbar .btn")) });
    `,
    checks: (state) => {
      const wrong = [];
      if (!/12 holdings/.test(state.facts)) wrong.push(`facts: ${state.facts}`);
      if (!state.names.some((line) => /Demat · Zerodha · …8054/.test(line))) {
        wrong.push(`current CAS account: ${JSON.stringify(state.names)}`);
      }
      if (state.names.some((line) => /^New account/.test(line))) {
        wrong.push(`a second account under the same BO ID was offered: ${
          JSON.stringify(state.names)}`);
      }
      if (state.bar !== "") {
        wrong.push(`bar: ${JSON.stringify(state.bar)} (one ready file hides the bar)`);
      }
      return wrong;
    },
  },
  {
    name: "change-splits-group",
    seed: [account, hdfcAccount({ overlap: false })],
    entries: [casEntry(), brokerEntry()],
    body: `
      const rows = () => [...document.querySelectorAll("#import-inbox-host .import-row")];
      const brokerRow = () => rows().find((row) =>
        /holdings-AB1234567/.test(text(row.querySelector(".import-row-name"))));
      const beforePlans = (window.bpImportInbox.plans || []).length;
      const beforeTargets = rows().map((row) => text(row.querySelector(".import-row-account")));
      const control = brokerRow().querySelector("details.import-row-account-control");
      control.querySelector("summary").click();
      await sleep(200);
      const names = [...control.querySelectorAll(".import-account-radio-row")].map(text);
      const hdfc = [...control.querySelectorAll(".import-account-radio-row")]
        .find((item) => /HDFC/.test(text(item)));
      if (!hdfc) throw new Error("the empty HDFC demat is not offered: " + JSON.stringify(names));
      hdfc.querySelector(".import-radio-input").click();
      await waitFor(() => (window.bpImportInbox.plans || []).length === 2, "two plans");
      const groups = [...document.querySelectorAll(".import-row-group")].map(text);
      const targets = rows().map((row) => text(row.querySelector(".import-row-account")));
      return JSON.stringify({ beforePlans, beforeTargets, names,
        afterPlans: (window.bpImportInbox.plans || []).length,
        groups, targets,
        bar: text(document.querySelector(".import-batchbar .btn")) });
    `,
    checks: (state) => {
      const wrong = [];
      if (state.beforePlans !== 1) wrong.push(`before plans: ${state.beforePlans}`);
      if (state.beforeTargets.length !== 2
        || state.beforeTargets.some((line) => !/Zerodha/.test(line))) {
        wrong.push(`before targets: ${JSON.stringify(state.beforeTargets)}`);
      }
      if (!state.names.some((line) => /HDFC/.test(line) && /No ISINs(?: or bond names)? match/.test(line))) {
        wrong.push(`empty HDFC choice: ${JSON.stringify(state.names)}`);
      }
      if (state.afterPlans !== 2) wrong.push(`after plans: ${state.afterPlans}`);
      if (state.groups.length) wrong.push(`group line survived: ${JSON.stringify(state.groups)}`);
      if (state.bar !== "Import 2 ready files") wrong.push(`bar: ${state.bar}`);
      if (state.targets.length !== 2
        || state.targets.filter((line) => /Zerodha/.test(line)).length !== 1
        || state.targets.filter((line) => /HDFC/.test(line)).length !== 1) {
        wrong.push(`the other row did not keep its target: ${JSON.stringify(state.targets)}`);
      }
      return wrong;
    },
  },
  {
    name: "change-to-nowork",
    seed: [staleZerodhaAccount(), fullHdfcAccount()],
    entries: [brokerEntry()],
    body: `
      const row = () => document.querySelector("#import-inbox-host .import-row");
      const pill = () => text(row()?.querySelector(".import-row-pill"));
      const facts = () => text(row()?.querySelector(".import-row-facts"));
      const before = { pill: pill(), bar: text(document.querySelector(".import-batchbar .btn")) };
      const control = row().querySelector("details.import-row-account-control");
      control.querySelector("summary").click();
      await sleep(200);
      const hdfc = [...control.querySelectorAll(".import-account-radio-row")]
        .find((item) => /HDFC/.test(text(item)));
      if (!hdfc) throw new Error("HDFC is not offered");
      hdfc.querySelector(".import-radio-input").click();
      await waitFor(() => pill() === "Nothing new", "the no-work row");
      return JSON.stringify({ before, pill: pill(), facts: facts(),
        bar: text(document.querySelector(".import-batchbar .btn")) });
    `,
    checks: (state) => {
      const wrong = [];
      if (state.before.pill !== "Ready" || state.before.bar !== "") {
        wrong.push(`before: ${JSON.stringify(state.before)}`);
      }
      if (state.pill !== "Nothing new") wrong.push(`pill after: ${state.pill}`);
      if (/Nothing new/.test(state.facts)) {
        wrong.push(`the no-work row repeated the pill in its facts: ${state.facts}`);
      }
      if (!/Zerodha holdings/.test(state.facts)) {
        wrong.push(`the type left the row: ${state.facts}`);
      }
      if (state.bar !== "") {
        wrong.push(`bar after: ${JSON.stringify(state.bar)} (an inert bar is not drawn)`);
      }
      return wrong;
    },
  },
  {
    name: "create-one-press",
    seed: null,
    entries: [brokerEntry("SYN500", rows28)],
    body: `
      const row = () => document.querySelector("#import-inbox-host .import-row");
      const pill = () => text(row()?.querySelector(".import-row-pill"));
      if (pill() !== "Needs an account") throw new Error("pill before: " + pill());
      const barBefore = document.querySelector("#import-inbox-host .import-batchbar");
      if (barBefore) throw new Error("an inert bar was drawn before Create");
      const create = [...row().querySelectorAll(".btn.primary")]
        .find((button) => /^Create Zerodha demat/.test(text(button)));
      if (!create) throw new Error("the Create proposal is missing");
      const label = text(create);
      create.click();
      await waitFor(() => document.querySelectorAll(".import-row-receipt").length === 1,
        "one receipt");
      const receipt = document.querySelector(".import-row-receipt");
      const accounts = await store.listAccounts();
      const holdings = accounts[0] ? (await store.listHoldings(accounts[0].id)).length : 0;
      return JSON.stringify({ label,
        bar: text(document.querySelector("#import-inbox-host .import-batchbar .btn")),
        pill: text(receipt?.querySelector(".import-row-pill")),
        receipt: text(receipt?.querySelector(".import-history-headline")),
        accounts: accounts.map((item) => item.label),
        holdings, receipts: document.querySelectorAll(".import-row-receipt").length });
    `,
    checks: (state) => {
      const wrong = [];
      if (state.label !== "Create Zerodha demat SYN500 and import") {
        wrong.push(`proposal: ${state.label}`);
      }
      if (state.bar !== "") {
        wrong.push(`bar: ${JSON.stringify(state.bar)} (one press leaves nothing to run)`);
      }
      if (state.pill !== "Imported") wrong.push(`receipt pill: ${state.pill}`);
      if (!/28 holdings/.test(state.receipt || "")) {
        wrong.push(`receipt: ${JSON.stringify(state.receipt)}`);
      }
      if (state.holdings !== 28) wrong.push(`holdings: ${state.holdings}`);
      if (!state.accounts.some((label) => /SYN500/.test(label))) {
        wrong.push(`new account: ${JSON.stringify(state.accounts)}`);
      }
      if (state.receipts !== 1) wrong.push(`receipts: ${state.receipts}`);
      return wrong;
    },
  },
  {
    name: "create-target-bar",
    seed: null,
    entries: [brokerEntry("SYN500", rows28)],
    choices: { "zerodha:SYN500": "__create__" },
    body: `
      const row = () => document.querySelector("#import-inbox-host .import-row");
      if (!/^New account/.test(text(row()?.querySelector(".import-row-account")))) {
        throw new Error("the create target is not on the row");
      }
      const primary = row()?.querySelector(".import-row-actions .btn.primary");
      if (!primary) throw new Error("the create press is missing");
      const before = text(primary);
      primary.click();
      await waitFor(() => document.querySelectorAll(".import-row-receipt").length === 1,
        "the receipt");
      const accounts = await store.listAccounts();
      const holdings = accounts[0] ? (await store.listHoldings(accounts[0].id)).length : 0;
      return JSON.stringify({ before,
        bar: text(document.querySelector("#import-inbox-host .import-batchbar .btn")),
        receipt: text(document.querySelector(".import-row-receipt .import-history-headline")),
        holdings });
    `,
    checks: (state) => {
      const wrong = [];
      if (state.before !== "Import this file") {
        wrong.push(`press before: ${JSON.stringify(state.before)}`);
      }
      if (state.bar !== "") {
        wrong.push(`bar after: ${JSON.stringify(state.bar)} (nothing was left to run)`);
      }
      if (!/28 holdings/.test(state.receipt || "")) {
        wrong.push(`receipt: ${JSON.stringify(state.receipt)}`);
      }
      if (state.holdings !== 28) wrong.push(`holdings: ${state.holdings}`);
      return wrong;
    },
  },
];

function flowScript(flow) {
  return `(async () => {
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
  const text = (node) => (node?.textContent || "").replace(/\\s+/g, " ").trim();
  const waitFor = async (read, label) => {
    for (let attempt = 0; attempt < 160; attempt += 1) {
      if (read()) return;
      await sleep(100);
    }
    throw new Error("timed out waiting for " + label);
  };
  const store = await import("./db.js");
  await store.clearAll();
  const seed = ${JSON.stringify(flow.seed)};
  const seeds = Array.isArray(seed) ? seed : (seed ? [seed] : []);
  for (const item of seeds) {
    const { rows: seedRows, ...fields } = item;
    await store.createAccount(fields);
    if (seedRows.length) await store.replaceHoldings(fields.id, seedRows, "2026-09-30");
  }
  go("import");
  await sleep(900);
  const state = window.bpImportInbox;
  state.entries.length = 0;
  state.bundles.length = 0;
  state.plans.length = 0;
  state.choices = ${JSON.stringify(flow.choices || {})};
  state.acceptAsk = {};
  state.receipts = [];
  state.accountRows = null;
  state.entries.push(...${JSON.stringify(flow.entries)});
  go("import");
  await sleep(1400);
  ${flow.body}
})()`;
}

function parseArgs(argv) {
  const args = { outDir: join(ROOT, "build/renders") };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--help" || flag === "-h") return { help: true };
    if (flag !== "--out-dir") throw new Error(`render-import-queue: unknown flag ${flag}`);
    const value = argv[index + 1];
    if (!value) throw new Error("render-import-queue: --out-dir needs a value");
    args.outDir = value;
    index += 1;
  }
  return args;
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function startServer() {
  const port = await freePort();
  const child = spawn(process.execPath, [join(ROOT, "web/server.mjs")], {
    env: { ...process.env, PORT: String(port) }, stdio: "ignore",
  });
  for (let attempt = 0; attempt < 60; attempt += 1) {
    await sleep(200);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`);
      if (response.ok) return { port, child };
    } catch { /* still starting */ }
  }
  child.kill();
  throw new Error("render-import-queue: web/server.mjs did not answer.");
}

let args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
if (args.help) {
  process.stdout.write(HELP);
  process.exit(0);
}

mkdirSync(args.outDir, { recursive: true });
const dir = mkdtempSync(join(tmpdir(), "bankpipe-import-queue-"));
const server = await startServer();
const page = `http://127.0.0.1:${server.port}/?demo=1`;
const SHOTS = [
  { width: 390, height: 1600, theme: "dark" },
  { width: 390, height: 1600, theme: "light" },
  { width: 1280, height: 1200, theme: "dark" },
  { width: 1280, height: 1200, theme: "light" },
  // The smallest phone the app supports. The brief asks for 390 and 1280;
  // this is the no-clipping check the UI skill adds.
  { width: 320, height: 1600, theme: "light" },
  { width: 320, height: 1600, theme: "dark" },
];
// The row and the source tiles get a real desktop check on the states that
// carry them, not on every edge case.
const WIDE_SHOTS = [
  { width: 1440, height: 1200, theme: "light" },
  { width: 1440, height: 1200, theme: "dark" },
  { width: 1920, height: 1200, theme: "light" },
  { width: 1920, height: 1200, theme: "dark" },
];
try {
  // RENDER_ONLY=<scenario-or-flow> is for a quick targeted pass; the normal
  // run renders every state. RENDER_NO_CHECK=1 captures the shots without
  // judging them, which is how a before state is recorded against new checks.
  const only = String(process.env.RENDER_ONLY || "");
  const noCheck = process.env.RENDER_NO_CHECK === "1";
  for (const scenario of SCENARIOS) {
    if (only && scenario.name !== only) continue;
    const pageFile = join(dir, `${scenario.name}.js`);
    writeFileSync(pageFile, pageScript(scenario));
    const shots = scenario.wide ? [...SHOTS, ...WIDE_SHOTS] : SHOTS;
    for (const shot of shots) {
      const out = join(args.outDir,
        `import-queue-${scenario.name}-${shot.width}-${shot.theme}.png`);
      const result = await capture({
        page, out, script: pageFile, wait: 1800,
        width: shot.width, height: shot.height, theme: shot.theme,
      });
      const state = JSON.parse(result.value);
      const wrong = noCheck ? [] : scenario.checks(state);
      if (!noCheck) {
        wrong.push(...importLayoutWrong(state));
        if (state.bubbles !== 5) wrong.push(`bubbles: ${state.bubbles}`);
        if (!state.bubbleLabels.some((label) =>
          label.startsWith("NSDL/CDSL (CAS)"))) {
          wrong.push(`depository bubble: ${JSON.stringify(state.bubbleLabels)}`);
        }
        if (!state.drop) wrong.push("the drop zone is missing");
        if (state.docWidth > state.width + 1) {
          wrong.push(`sideways scroll: ${state.docWidth} > ${state.width}`);
        }
        if (state.shortControls.length) {
          wrong.push(`controls under 44px: ${JSON.stringify(state.shortControls)}`);
        }
      }
      if (!noCheck && wrong.length) {
        throw new Error(`render-import-queue: ${scenario.name} ${shot.width} `
          + `${shot.theme} is not the state that was asked for.\n  ${wrong.join("\n  ")}`
          + `\n  full state: ${JSON.stringify(state)}`);
      }
      console.log(`${out}  ${state.rows} row(s)  ${state.bar}  `
        + `${state.controls} controls`);
    }
  }
  // The press itself: one plan, one receipt per file; a locked file left alone;
  // and a proposed account that becomes ready in one press.
  for (const flow of FLOWS) {
    if (only && flow.name !== only) continue;
    const flowFile = join(dir, `flow-${flow.name}.js`);
    writeFileSync(flowFile, flowScript(flow));
    const out = join(args.outDir, `import-queue-flow-${flow.name}.png`);
    const result = await capture({
      page, out, script: flowFile, wait: 1500,
      width: 390, height: 1200, theme: "light",
    });
    const state = JSON.parse(result.value);
    const wrong = noCheck ? [] : flow.checks(state);
    if (!noCheck && wrong.length) {
      throw new Error(`render-import-queue: the ${flow.name} flow is not the behaviour `
        + `that was asked for.\n  ${wrong.join("\n  ")}\n  full state: ${JSON.stringify(state)}`);
    }
    console.log(`${out}  ${flow.name}  ${JSON.stringify(state).slice(0, 160)}`);
  }
} finally {
  server.child.kill();
  rmSync(dir, { recursive: true, force: true });
}
