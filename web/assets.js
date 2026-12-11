// Asset categories and value rules. An "account" row is any asset container:
// a bank account, a fixed deposit, a demat account, a bond, gold, cash.
// The category is stable; the subtype is free enough to hold "savings",
// "physical", "sgb" and similar without a migration each time.

import { boId } from "./bo-id.js";
import { assetMetrics, fdMatured } from "./finance.js";
import { isoDay } from "./dates.js";

export const CATEGORIES = [
  { id: "bank", label: "Bank accounts", types: ["savings", "current"] },
  { id: "fd", label: "Fixed deposits", types: ["fd"] },
  { id: "demat", label: "Demat", types: ["equity", "mutual fund"] },
  { id: "bonds", label: "Bonds", types: ["bond"] },
  { id: "gold", label: "Gold", types: ["physical", "etf", "sgb"] },
  { id: "cash", label: "Cash", types: ["cash"] },
  { id: "insurance", label: "Insurance", types: ["term", "endowment", "ulip", "health"] },
  { id: "property", label: "Property", types: ["property"] },
  { id: "other", label: "Other", types: ["other"] },
];

// What the New asset screen may create. A category is a container or a simple
// asset, never a thing that lives inside another. A bond lives in a demat, a
// fixed deposit in a bank account, and fund units in a demat's mutual funds tab,
// so none of those is a New asset category.
//
// Existing standalone bond portfolios and fund folios keep opening: they are in
// CATEGORIES above and their forms still read them. Creating new ones is
// deferred, not removed from the model. Equity is a class of a demat, never a
// category: a legacy account whose type says equity still belongs to the demat
// that holds it.
export const NEW_ASSET_CATEGORIES = Object.freeze([
  { id: "bank", label: "Bank account" },
  { id: "demat", label: "Demat" },
  { id: "gold", label: "Gold" },
  { id: "cash", label: "Cash" },
  { id: "property", label: "Property" },
  { id: "insurance", label: "Insurance" },
]);

// A new demat is the container that holds bonds, equities and funds. A folio is
// an RTA account, not a demat, so it is not offered as a new demat kind; a fund
// folio that already exists keeps its "mutual fund" subtype.
export const NEW_DEMAT_KINDS = Object.freeze(["equity"]);

const LEGACY = {
  savings: "bank", current: "bank", demat: "demat", fd: "fd", cash: "cash",
  bond: "bonds", bonds: "bonds", gold: "gold", property: "property",
  insurance: "insurance", policy: "insurance",
};

/** The one alias table, shared by the read rule and the storage normaliser. */
export function legacyCategory(type) {
  return LEGACY[String(type || "").trim().toLowerCase()] || "";
}

/** A stored category alias becomes the id the read rule uses for it. When the
 *  category is unknown, a known type names the class; only when neither names
 *  one does it fold to other, the form's fallback. */
export function canonicalCategory(category, type = "") {
  const direct = String(category || "").trim().toLowerCase();
  const mapped = direct ? (legacyCategory(direct) || direct) : "";
  if (mapped && CATEGORIES.some((c) => c.id === mapped)) return mapped;
  const fromType = legacyCategory(type);
  if (fromType) return fromType;
  return direct || String(type || "").trim() ? "other" : "";
}

const FUND_WORDS = /mutual\s*fund|^mf$/i;

// The meta column is JSON text in the database and an object in tests, so every
// reader parses it the same way and a malformed row never breaks a page.
function assetMeta(asset) {
  if (asset?.meta && typeof asset.meta === "object") return asset.meta;
  try { return JSON.parse(asset?.meta || "{}") || {}; } catch (e) { return {}; }
}

// A folio is a demat-shaped account that holds one AMC's fund units. It is not
// a custody account, so it may hold fund rows but never bond or share positions.
// A BO ID is a depository account, never a folio: a legacy row that says
// "mutual fund" while carrying a BO ID is still a demat, and its page must read
// as an account rather than as a folio.
export function isFundAccount(asset) {
  if (categoryOf(asset) !== "demat" || !FUND_WORDS.test(String(asset?.subtype || ""))) {
    return false;
  }
  const number = String(asset?.number || "").trim();
  return !number || boId(number).kind !== "bo";
}

// A securities account holds market positions: a demat, a fund folio (a demat
// subtype) or a bond portfolio. A bank account and an FD hold money, not
// securities, and follow the bank statement flow instead.
export function isSecuritiesAccount(asset) {
  const cat = categoryOf(asset);
  return cat === "demat" || cat === "bonds";
}

// A cost record only says what was paid for lots that sit on a demat. It holds
// nothing itself, so no statement can be imported into it.
export function isImportAccount(asset) {
  if (!isSecuritiesAccount(asset)) return false;
  return !assetMeta(asset).cost_only;
}

// Only a depository account can receive a CAS snapshot. A bond portfolio is a
// cost record even when it holds the same ISIN, so a CAS must not attach there.
export function isDepositoryAccount(asset) {
  return isImportAccount(asset) && categoryOf(asset) === "demat";
}

// An ETF is a market position even though its ISIN starts with INF like a
// fund's. The ISIN cannot tell them apart; the name can, because a broker and a
// CAS print the exchange marker in it: "ETF", the BeES family name, the
// spelled-out exchange traded fund, or the "-E" series suffix. A fund of funds
// buys ETFs but is still a folio fund, so it keeps the fund class.
const ETF_NAME = /ETF(?:$|[^A-Za-z])|BEES|EXCHANGE\s+TRADED\s+FUND|(?:^|[\s\-_])E$/i;
const FUND_OF_FUND = /FUND\s+OF\s+FUNDS?|\bFOF\b/i;

export function isEtfHolding(row) {
  const name = String(row?.label || row?.symbol || "").trim();
  if (!name || FUND_OF_FUND.test(name)) return false;
  return ETF_NAME.test(name);
}

// One class per holding row, shared by the account page and the class pages.
// A bond is bond first; a folio holds fund units only, so every non-bond row in
// one is a fund; an ETF is an equity position; anything else carrying a fund
// category or an INF ISIN is a fund; the rest is a share. The store writes this
// answer onto the row as asset_class and the SQL class totals read it, so this
// function is the only place the rule lives.
export function holdingClass(row, account = null) {
  const cat = String(row?.category || "").trim().toLowerCase();
  if (cat === "bond") return "bond";
  if (account && isFundAccount(account)) return "mf";
  if (isEtfHolding(row)) return "equity";
  if (["mf", "mutual fund", "mutualfund", "fund"].includes(cat)) return "mf";
  if (/^INF/i.test(String(row?.security_id || "").trim())) return "mf";
  return "equity";
}

// What a holding row contributes to its class. Market value when the row has
// one; otherwise the cost that was paid. A row with neither contributes zero.
// The demat total and the three class sums use this same measure, so the parts
// add up to the whole without scaling.
export function holdingValue(row) {
  const value = row?.value_paise;
  if (value !== null && value !== undefined && value !== "") return Number(value) || 0;
  const cost = row?.cost_paise;
  if (cost === null || cost === undefined || cost === "") return 0;
  return Number(cost) || 0;
}

// True when no live row carries a market value, so the whole account is at
// cost. holdingValue() decides each row; this only labels a wholly unpriced
// account. The live fields answer for the database; the older aggregates keep
// callers that never carried them working.
export function assetAtCost(asset) {
  if (asset?.holdings_live_value !== undefined) {
    const valued = Number(asset?.holdings_valued_count);
    const cost = asset?.holdings_live_cost;
    return valued === 0 && cost !== null && cost !== undefined;
  }
  const priced = asset?.holdings_value;
  if (priced !== null && priced !== undefined) return false;
  const current = assetMeta(asset).current_value_paise;
  if (current !== null && current !== undefined && current !== "") return false;
  return asset?.holdings_cost !== null && asset?.holdings_cost !== undefined;
}

export function categoryOf(asset) {
  return canonicalCategory(asset?.category, asset?.type || asset?.acct_type)
    || "other";
}

export function categoryLabel(id) {
  return (CATEGORIES.find((c) => c.id === id) || { label: "Other" }).label;
}

// The one line the Assets hero uses for the holdings dates. One date when every
// account shares it, otherwise the first and last with the word "to". The
// formatter is passed in so the page keeps its own dateLabel spelling.
export function holdingsDateLabel(dates, formatDay = (day) => String(day || "")) {
  const days = [...new Set((dates || []).map((day) => isoDay(day))
    .filter(Boolean))].sort();
  if (!days.length) return "";
  if (days.length === 1) return `holdings ${formatDay(days[0])}`;
  return `holdings ${formatDay(days[0])} to ${formatDay(days[days.length - 1])}`;
}

export function typesFor(id) {
  return (CATEGORIES.find((c) => c.id === id) || { types: ["other"] }).types;
}

// The page asks one function for a value, so FD accrual, gold PnL and bank
// balances cannot drift apart between screens.
export function assetValue(asset) {
  // A cost record is not a holding: after its lots are attached to the demat
  // account, counting it again would put the same bond in net worth twice.
  const meta = assetMeta(asset);
  if (meta.cost_only) {
    // A cost record says where its lots went, so the portfolio page answers
    // "which demat is this?" without the reader opening another screen.
    return { paise: null, source: meta.linked_label
      ? `cost record · linked to ${meta.linked_label} · not counted`
      : "cost record · not counted" };
  }
  // A class row is one part of a demat account, not the whole account.
  if (asset?.classPart) {
    const part = Number(asset[`class_${asset.classPart}_value`]) || 0;
    return { paise: part || null,
      source: asset.classAtCost ? "cost from the report" : "from the depository" };
  }
  const cat = categoryOf(asset);
  const m = assetMetrics(asset, cat);
  if (m.excluded) return { paise: null, source: "cover, not net worth" };
  // A matured FD is still a bank liability until a credit is matched. It stays
  // in net worth and says so; the page labels it awaiting payment.
  if (cat === "fd" && fdMatured(asset)) {
    const note = m.note || "no value yet";
    return { paise: m.value, source: `${note} · matured · awaiting payment` };
  }
  return { paise: m.value, source: m.note || "no value yet" };
}

export function totalAssets(assets) {
  return (assets || []).reduce((sum, a) => {
    const v = assetValue(a).paise;
    return sum + (v === null ? 0 : v);
  }, 0);
}

export function groupAssets(assets) {
  const list = assets || [];
  return CATEGORIES.map((c) => {
    const rows = list.filter((a) => categoryOf(a) === c.id);
    return { ...c, rows, total: totalAssets(rows) };
  }).filter((g) => g.rows.length);
}

// The Assets page groups by class, because that is the question a person asks:
// how much is in bonds, in shares, in funds. The account is the row's identity,
// not its group — a demat that holds bonds and shares appears under both, named
// on each row, so the split is visible instead of hidden behind "Demat".
const CLASS_LABELS = { bond: "Bonds", equity: "Equities", mf: "Mutual funds" };
// The order a person reads a balance sheet in: cash first, then everything a
// demat holds grouped together, then the things held outside one.
const CLASS_ORDER = { bank: 0, fd: 1, bond: 2, mf: 3, equity: 4, gold: 5,
  insurance: 6, cash: 7, property: 8, other: 9 };

export function assetSections(assets) {
  const list = assets || [];
  const groups = new Map();
  const add = (key, label, row, total) => {
    if (!groups.has(key)) groups.set(key, { id: key, label, rows: [], total: 0 });
    const group = groups.get(key);
    group.rows.push(row);
    group.total += Number(total) || 0;
  };
  for (const asset of list) {
    // A cost record is the price paid for bonds that sit in a demat. It holds
    // nothing and is worth nothing, so it is not an asset row; the Assets page
    // lists these separately, below everything else.
    const meta = assetMeta(asset);
    if (meta.cost_only) continue;
    const cat = categoryOf(asset);
    if (cat === "demat") {
      // A folio is a fund account. Even a stray bond row written into it must
      // not turn the Assets page into a second place for that bond.
      if (isFundAccount(asset)) {
        add("mf", CLASS_LABELS.mf, asset, assetValue(asset).paise);
        continue;
      }
      const parts = [
        ["bond", Number(asset.class_bond_value) || 0],
        ["equity", Number(asset.class_equity_value) || 0],
        ["mf", Number(asset.class_mf_value) || 0],
      ].filter(([, value]) => value > 0);
      if (parts.length) {
        for (const [part, value] of parts) {
          add(part, CLASS_LABELS[part], { ...asset, classPart: part,
            classAtCost: assetAtCost(asset) }, value);
        }
        continue;
      }
      // No holdings, or holdings with no value: keep it where its subtype says.
      const fund = /mutual\s*fund|^mf$/i.test(String(asset.subtype || ""));
      add(fund ? "mf" : "equity", CLASS_LABELS[fund ? "mf" : "equity"],
        { ...asset, classPart: fund ? "mf" : "equity" }, assetValue(asset).paise);
      continue;
    }
    // A bond portfolio and a bond inside a demat are the same class. Without
    // this the two keys ("bonds" and "bond") became two sections, and the one
    // carrying the portfolios sorted to the bottom of the page.
    const key = cat === "bonds" ? "bond" : cat;
    add(key, key === "bond" ? CLASS_LABELS.bond : categoryLabel(cat), asset,
      assetValue(asset).paise);
  }
  return [...groups.values()]
    .sort((a, b) => (CLASS_ORDER[a.id] ?? 99) - (CLASS_ORDER[b.id] ?? 99));
}

// The allocation card is about where the money sits, so fixed deposits are
// shown under the bank that holds them. They remain separate assets for
// maturity and interest calculations, and the Assets page nests them under
// the account that funded them.
export function allocationGroups(assets) {
  const list = assets || [];
  const bank = list.filter((a) => categoryOf(a) === "bank");
  const fd = list.filter((a) => categoryOf(a) === "fd");
  const groups = groupAssets(list.filter((a) =>
    !["bank", "fd"].includes(categoryOf(a)))).filter((g) => g.total > 0);
  if (bank.length || fd.length) {
    const bankTotal = totalAssets(bank);
    const fdTotal = totalAssets(fd);
    groups.unshift({
      id: "bank",
      label: "Bank accounts & FDs",
      total: bankTotal + fdTotal,
      rows: [...bank, ...fd],
      children: [
        { id: "bank", label: "Savings", total: bankTotal, count: bank.length },
        { id: "fd", label: "Fixed deposits", total: fdTotal, count: fd.length },
      ].filter((c) => c.count > 0),
    });
  }
  return groups;
}

// The allocation chart is about what the money is invested in, not about which
// container holds it. Bonds inside a demat are still bonds, and fund units are
// neither shares nor bonds, so `demat` and `bonds` containers are split by the
// class of the holdings inside them.
//
// Each asset's parts are scaled to the value the rest of the app already shows
// for it. A holding with no price must not make the ring disagree with the total
// printed beside it, and a class with no recorded value falls back to the
// container's own subtype rather than being dropped.
const CLASS_KEYS = ["bond", "equity", "mf"];

export function assetClassParts(asset, fromRows = null) {
  const worth = assetValue(asset).paise || 0;
  // A folio is a fund account even if a stray bond or share row was written into
  // it. Its whole value belongs to the funds class, and the row itself is not a
  // bond position on the folio page or in the reconcile.
  if (isFundAccount(asset)) return { bond: 0, equity: 0, mf: worth };
  const raw = fromRows || {
    bond: asset?.class_bond_value, equity: asset?.class_equity_value,
    mf: asset?.class_mf_value,
  };
  const bond = Number(raw.bond) || 0;
  const equity = Number(raw.equity) || 0;
  const mf = Number(raw.mf) || 0;
  if (bond + equity + mf) return { bond, equity, mf };
  if (categoryOf(asset) === "bonds") return { bond: worth, equity: 0, mf: 0 };
  return { bond: 0, equity: worth, mf: 0 };
}

export function allocationByClass(assets, byClass) {
  const base = allocationGroups(assets);
  const out = [];
  for (const group of base) {
    if (group.id !== "bonds" && group.id !== "demat") { out.push(group); continue; }
    const parts = { bond: { total: 0, rows: [] }, equity: { total: 0, rows: [] },
      mf: { total: 0, rows: [] } };
    for (const asset of group.rows) {
      const share = assetClassParts(asset, byClass?.[asset.id]);
      for (const key of CLASS_KEYS) {
        if (!share[key]) continue;
        parts[key].total += share[key];
        if (!parts[key].rows.includes(asset)) parts[key].rows.push(asset);
      }
    }
    const labels = { bond: "Bonds", equity: "Equities", mf: "Mutual funds" };
    for (const key of CLASS_KEYS) {
      if (!parts[key].total) continue;
      out.push({ id: key, label: labels[key], total: Math.round(parts[key].total),
        rows: parts[key].rows });
    }
  }
  return out;
}

// One class page, built from the same parts as the allocation ring so the ring's
// legend and the page can never disagree. An account whose value lives on the
// account rather than on a holding row gets one synthetic row. A valued holding
// row is never joined by an account total that already includes it.
export function classPage(accounts, holdingsByAccount, kind) {
  const groups = [];
  for (const asset of accounts || []) {
    const cat = categoryOf(asset);
    if (cat !== "demat" && cat !== "bonds") continue;
    if (isFundAccount(asset) && kind !== "mf") continue;
    const part = Math.round(assetClassParts(asset)[kind] || 0);
    // A disposed row is history, not a part of the account now. Every live row
    // uses the same measure as the class total: market value when it has one,
    // cost when it does not.
    const holdings = (holdingsByAccount?.[asset.id] || [])
      .filter((h) => !h.disposed_at && holdingClass(h, asset) === kind);
    if (!holdings.length && !part) continue;
    const rows = holdings.map((h) => {
      const row = { ...h };
      const value = holdingValue(row);
      if ((row.value_paise === null || row.value_paise === undefined) && value > 0) {
        row.value_paise = value;
        row.atCost = true;
      }
      return row;
    });
    const held = rows.reduce((t, h) => t + holdingValue(h), 0);
    const gap = part - held;
    if (gap !== 0) {
      const accountName = String(asset.label || asset.bank || asset.id || "Account");
      rows.push({
        label: holdings.length ? `${accountName} · value not in a row` : accountName,
        security_id: "",
        category: kind,
        quantity: null,
        cost_paise: null,
        value_paise: gap,
        as_of: String(asset.value_date || ""),
        accountValue: true,
      });
    }
    if (!rows.length) continue;
    groups.push({ asset, rows, total: part });
  }
  const rows = groups.flatMap((group) => group.rows.map((h) => ({ ...h, _asset: group.asset })));
  return {
    id: kind,
    total: rows.reduce((t, h) => t + (Number(h.value_paise) || 0), 0),
    groups,
    rows,
    holdingsCount: rows.filter((h) => !h.accountValue).length,
    accountValues: rows.filter((h) => h.accountValue).length,
  };
}

// What a broker's import can fill on an account without touching what the user
// typed. A demat number is the account's identity, so it only goes in when the
// field is empty; the same for the holder and the broker name.
export function importFillPlan(account, { demat, holder, broker } = {}) {
  const blank = (v) => !String(v ?? "").trim();
  const patch = {};
  if (demat && blank(account?.number)) patch.number = demat;
  if (holder && blank(account?.holder)) patch.holder = holder;
  if (broker && blank(account?.bank)) patch.bank = broker;
  return patch;
}
