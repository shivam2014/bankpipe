// The import inbox, as pure functions. A file is detected by its contents, its
// holdings rows are compared with what the ledger already holds, and every
// decision names the field group and the date it came from. Nothing is written
// here: the page owns the preview, the confirmation and the database.

import { boId } from "./bo-id.js";
import { accountFolios, duplicateFundPositions, isFolioAccount,
  normalizeFolio } from "./folio.js";
import { categoryOf, isDepositoryAccount, isImportAccount } from "./assets.js";
import { parseCsv } from "./digifinn.js";
import { parseNumber, parseMoney } from "./holding-import.js";
import { parseDate, isoDay, todayIso } from "./dates.js";
import { looksLikeBankStatement } from "./parse.js";
import { bondInputsMissing, bondLabelName, bondMaturity, isDisposed,
  parseBondLabel, termSourceRank } from "./bonds.js";
import { findHeaderRow, headerMessage, readDate, readNumber, cellText,
  refusalResult, tableWhere } from "./table-schema.js";
import { looksLikeZerodhaHoldings, ZERODHA_HOLDINGS_SCHEMA } from "./zerodha.js";
import { looksLikeIciciHoldings, ICICI_DETECTION_SCHEMA } from "./icici.js";
import { PAYOUTS_DETECTION_SCHEMA } from "./digifinn.js";
import { PORTFOLIO_DETECTION_SCHEMA, INVESTMENT_SCHEMA,
  TRANSACTIONS_DETECTION_SCHEMA, looksLikeDigiFinnPortfolioMatrix,
  looksLikeDigiFinnUpcomingCashflowMatrix } from "./digifinn-reports.js";
import { accountIdentity, identityMatch, identityMeta, normalizeDemat,
  printedIdentity, printedIdentityMeta } from "./identity-ladder.js";

const norm = (value) => String(value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const text = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
const upper = (value) => text(value).toUpperCase();
const ISIN_RE = /^IN[A-Z0-9]{10}$/;
const isIsin = (value) => ISIN_RE.test(upper(value));
const isoToday = (today) => todayIso(today || new Date());

const asNumber = (value) => (value === null || value === undefined || value === ""
  ? null : parseNumber(value));
const asMoney = (value) => {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") return Math.round(value);
  const parsed = parseMoney(value);
  return parsed === null ? null : parsed;
};

// --- what a file is ---------------------------------------------------------

export const IMPORT_KINDS = {
  cas: { label: "Depository statement (CAS)", family: "cas", base: true,
    broker: "", where: "CDSL or NSDL → CAS / e-CAS statement" },
  motilal: { label: "Motilal Oswal holdings report", family: "motilal", base: true,
    broker: "motilal", where: "Motilal Oswal → Reports → Portfolio Holding Summary" },
  "zerodha-holdings": { label: "Zerodha holdings", family: "zerodha", base: true,
    broker: "zerodha", where: "Zerodha Console → Holdings → XLSX" },
  "zerodha-tradebook": { label: "Zerodha tradebook", family: "zerodha", base: false,
    broker: "zerodha", where: "Zerodha Console → Reports → Tradebook" },
  "icici-holdings": { label: "ICICI Direct holdings", family: "icici", base: true,
    broker: "icici", where: "ICICI Direct → Portfolio → Holdings → Download" },
  "digifinn-portfolio": { label: "DigiFinn holdings report", family: "digifinn", base: true,
    broker: "digifinn", where: "DigiFinn → Reports & Documents → Holdings Report" },
  "digifinn-investment": { label: "DigiFinn investment report", family: "digifinn",
    base: false, fallbackBase: true,
    broker: "digifinn", where: "DigiFinn → Reports & Documents → Investment Report" },
  "digifinn-transactions": { label: "DigiFinn transactions report", family: "digifinn",
    base: false, fallbackBase: true,
    broker: "digifinn", where: "DigiFinn → Reports & Documents → Transactions" },
  "digifinn-payouts": { label: "DigiFinn upcoming payouts", family: "digifinn", base: false,
    broker: "digifinn", where: "DigiFinn → Reports & Documents → Upcoming Payouts" },
  "digifinn-cashflow": { label: "DigiFinn cashflow", family: "digifinn", base: false,
    broker: "digifinn", where: "DigiFinn → Reports & Documents → Cashflow Future" },
  bank: { label: "Bank statement", family: "bank", base: true, broker: "",
    where: "Your bank → Statements" },
  unknown: { label: "Unrecognised file", family: "", base: false, broker: "", where: "" },
};

const KIND_RANK = {
  cas: 0, motilal: 0, "zerodha-holdings": 0, "icici-holdings": 0,
  "digifinn-portfolio": 0, "digifinn-investment": 1, "zerodha-tradebook": 2,
  "digifinn-transactions": 3, "digifinn-payouts": 4, "digifinn-cashflow": 5,
};

const baseKind = (kind) => !!IMPORT_KINDS[kind]?.base;
export const isBaseImportKind = baseKind;
// A fallback base is enrichment while a holdings report is present and the
// base only when none is. The investment report carries terms but no ISIN or
// units; the transactions report carries dated buys but no holding rows.
const fallbackBaseKind = (kind) => !!IMPORT_KINDS[kind]?.fallbackBase;
export const isFallbackImportKind = fallbackBaseKind;

function dateInText(value) {
  const body = String(value || "");
  const patterns = [
    /as\s+(?:on|of)\s*[,:]?\s*(\d{1,2}[\s/-]+(?:\d{1,2}|[A-Za-z]{3,9})[\s/-]+\d{2,4})/i,
    /statement\s+for\s+the\s+period[\s\S]{0,120}?\bto\s+(\d{1,2}[\s/-]+(?:\d{1,2}|[A-Za-z]{3,9})[\s/-]+\d{2,4})/i,
    /since\s+inception\s+to\s+(\d{1,2}[\s/-]+(?:\d{1,2}|[A-Za-z]{3,9})[\s/-]+\d{2,4})/i,
  ];
  for (const pattern of patterns) {
    const match = body.match(pattern);
    if (match) {
      const date = parseDate(match[1]);
      if (date) return date;
    }
  }
  return "";
}

// The wording a depository statement prints, in one place so detection and the
// contract matrix cannot drift apart.
export function looksLikeCasText(text) {
  return /consolidated\s+account\s+statement|national\s+securities\s+depository|central\s+depository\s+services|\be-?CAS\b/i
    .test(String(text || ""));
}

// Motilal's title, or the two labels its report prints beside the section.
export function looksLikeMotilalText(text) {
  const body = String(text || "");
  return /portfolio\s+holding\s+summary/i.test(body)
    || (/\bCLIENT\s+UCID\b/i.test(body) && /\bBONDS\b/i.test(body));
}

// A cashflow export prints the "future" wording, or a matrix row that names
// Yield, Frequency and Maturity. No other report prints all three.
export function looksLikeDigiFinnCashflow(text) {
  const body = String(text || "");
  if (/portfolio\s*cash\s*flow|cash\s*flow\s+future|cashflow\s+future|total\s+futureexpected\s+interest/i.test(body)) {
    return true;
  }
  return parseCsv(body).some((row) => {
    const keys = row.map(norm);
    return keys.includes("yield") && keys.includes("frequency")
      && keys.includes("maturity");
  });
}

// A Kite holdings sheet is identified by its header, not by where the header
// sits. The summary block above it can be any length, the Combined sheet
// shifts every column by one, and a renamed quantity column still counts; only
// the two names that make a table a holdings table matter.
function matrixLooksLikeHoldings(matrix) {
  return looksLikeZerodhaHoldings(matrix);
}

function matrixLooksLikeIciciHoldings(matrix) {
  return looksLikeIciciHoldings(matrix);
}

// A tradebook workbook uses the same first columns as a holdings export. Its
// header lives in the matrix because there is no text body to scan, and the
// schema below is the same one the row reader uses.
export const TRADEBOOK_SCHEMA = {
  date: { label: "Trade Date", required: true,
    aliases: ["Trade Date", "Date", "Order Date", "Trade Date & Time"] },
  type: { label: "Trade Type", required: true,
    aliases: ["Trade Type", "Type", "Order Type", "Buy/Sell"] },
  quantity: { label: "Quantity", required: true,
    aliases: ["Quantity", "Qty", "Units", "Quantity (Units)"] },
  price: { label: "Price", required: true,
    aliases: ["Price", "Trade Price", "Average Price", "Avg Price",
      "Execution Price", "Price / Unit"] },
  isin: { label: "ISIN", aliases: ["ISIN", "ISIN Code"] },
  symbol: { label: "Symbol",
    aliases: ["Symbol", "Stock", "Scrip", "Trading Symbol", "Instrument"] },
};

function matrixLooksLikeTradebook(matrix) {
  const rows = Array.isArray(matrix) ? matrix : [];
  return findHeaderRow(rows, TRADEBOOK_SCHEMA).index >= 0;
}

/**
 * Read a file name and whatever text the caller managed to extract. Content
 * wins; a name is a last resort and says so in the confidence.
 * @param {{name?: string, text?: string, matrix?: Array<Array<unknown>>}} input
 * @returns {{kind: string, family: string, broker: string, label: string,
 *   confidence: "content"|"name"|"none", asOf: string}}
 */
export function detectImportFile({ name = "", text: body = "", matrix = null } = {}) {
  const info = (kind, confidence, asOf = "") => ({
    kind, family: IMPORT_KINDS[kind]?.family || "", broker: IMPORT_KINDS[kind]?.broker || "",
    label: IMPORT_KINDS[kind]?.label || "", confidence, asOf,
  });
  // The portal's XLSX reports arrive as sheets, not text. The portfolio sheet
  // prints ISIN and Bond Name; the cashflow sheet prints one five-column block
  // per bond. Both are read before the Zerodha holdings shape, whose quantity
  // alias "Qty" also matches the portfolio sheet.
  if (looksLikeDigiFinnPortfolioMatrix(matrix)) return info("digifinn-portfolio", "content");
  if (looksLikeDigiFinnUpcomingCashflowMatrix(matrix)) return info("digifinn-cashflow", "content");
  // ICICI's three unique column names settle it before any family that reads a
  // wider quantity alias. The check runs on the matrix and on the CSV text, and
  // before the file-name fallback that used to call any "holdings.csv" DigiFinn.
  if (matrixLooksLikeIciciHoldings(matrix)) return info("icici-holdings", "content");
  // A tradebook carries a date, a trade type and a price beside the ISIN; a
  // holdings sheet has none of those names. Reading the more specific shape
  // first keeps a tradebook from being taken for a holdings export.
  if (matrixLooksLikeTradebook(matrix)) return info("zerodha-tradebook", "content");
  if (matrixLooksLikeHoldings(matrix)) return info("zerodha-holdings", "content", "");

  const bodyText = String(body || "");
  const date = dateInText(bodyText);
  const bodyRows = parseCsv(bodyText);
  const headerIn = (schema) => findHeaderRow(bodyRows, schema).index >= 0;

  // Content wins over every family and over the name below. A file with these
  // headers is ICICI even when it is called "holdings.csv".
  if (headerIn(ICICI_DETECTION_SCHEMA)) return info("icici-holdings", "content");

  // Cashflow exports also carry an ISIN table that looks like a holdings
  // report. The cashflow wording is the only reliable first signal.
  if (looksLikeDigiFinnCashflow(bodyText)) return info("digifinn-cashflow", "content", date);
  // A transactions report also prints a price and a quantity, so it is read
  // before the tradebook shape. Its "Transaction Type" name is the giveaway.
  if (headerIn(TRANSACTIONS_DETECTION_SCHEMA)) return info("digifinn-transactions", "content", date);

  const tradebook = findHeaderRow(bodyRows, TRADEBOOK_SCHEMA);
  if (tradebook.index >= 0) return info("zerodha-tradebook", "content");

  // A Kite holdings CSV prints the same header as its workbook. The workbook
  // path hands over a matrix; a CSV has only text, so its rows are checked
  // against the full schema, average price included, before the looser
  // DigiFinn signatures can claim a file merely called holdings.csv.
  if (headerIn(ZERODHA_HOLDINGS_SCHEMA)) {
    return info("zerodha-holdings", "content", date);
  }

  if (headerIn(PAYOUTS_DETECTION_SCHEMA)) {
    return info("digifinn-payouts", "content", date);
  }
  if (headerIn(PORTFOLIO_DETECTION_SCHEMA)) {
    return info("digifinn-portfolio", "content", date);
  }
  if (headerIn(INVESTMENT_SCHEMA)) {
    return info("digifinn-investment", "content", date);
  }
  if (looksLikeMotilalText(bodyText)) {
    return info("motilal", "content", date);
  }
  if (looksLikeCasText(bodyText)) {
    return info("cas", "content", date);
  }
  // A Standard Chartered export calls its description column "Transaction" and
  // its balance "Running Balance". The bank reader's shared alias table knows
  // both; detection asks that table instead of keeping a shorter copy.
  if (looksLikeBankStatement(bodyText)) return info("bank", "content", date);

  const lower = String(name || "").toLowerCase();
  if (/consolidated|\bcas\b|e-?cas|nsdl|cdsl|_txn\b|aa\d{8}/.test(lower)) {
    return info("cas", "name");
  }
  // An ICICI name is a hint only, and it lands on the ICICI reader so a bad
  // header is refused as an ICICI column instead of as another broker's report.
  if (/icici/.test(lower) && /(holding|demat|portfolio)/.test(lower)) {
    return info("icici-holdings", "name");
  }
  if (/tradebook|contract/.test(lower)) return info("zerodha-tradebook", "name");
  if (/holdings?[-_ ]report/.test(lower)) return info("digifinn-portfolio", "name");
  if (/cash\s*-?flow/.test(lower)) return info("digifinn-cashflow", "name");
  if (/portfolio|holding/.test(lower)) return info("digifinn-portfolio", "name");
  if (/statement|stmt/.test(lower)) return info("bank", "name");
  return info("unknown", "none");
}

// --- dates ------------------------------------------------------------------

/**
 * Normalise one snapshot date. An empty value is undated, a value that cannot
 * be read is invalid, and a day after today is future. The caller decides what
 * a flagged date means; this only names it.
 */
export function snapshotAsOf(value, { today = isoToday() } = {}) {
  const raw = String(value ?? "").trim();
  const day = parseDate(raw);
  const now = isoToday(today);
  if (!raw) return { raw, date: "", state: "undated", dated: false };
  if (!day) return { raw, date: "", state: "invalid", dated: false };
  if (day > now) return { raw, date: day, state: "future", dated: true };
  return { raw, date: day, state: "dated", dated: true };
}

/**
 * Which of two dated snapshots is newer. Undated never overrides dated, and an
 * equal date is a question rather than an order.
 * @returns {{relation: "newer"|"older"|"same"|"undated"|"invalid"|"future",
 *   left: object, right: object}}
 */
export function compareAsOf(left, right, { today = isoToday() } = {}) {
  const a = snapshotAsOf(left, { today });
  const b = snapshotAsOf(right, { today });
  if (a.state === "invalid" || b.state === "invalid") return { relation: "invalid", left: a, right: b };
  if (a.state === "future" || b.state === "future") return { relation: "future", left: a, right: b };
  if (a.state === "undated" && b.state === "undated") {
    return { relation: "undated", left: a, right: b };
  }
  if (a.state === "undated") return { relation: "older", left: a, right: b };
  if (b.state === "undated") return { relation: "newer", left: a, right: b };
  if (a.date === b.date) return { relation: "same", left: a, right: b };
  return { relation: a.date > b.date ? "newer" : "older", left: a, right: b };
}

// --- a broker tradebook -----------------------------------------------------

/**
 * Zerodha's tradebook. It carries trade_date, trade_type, quantity and price.
 * The quantity is never used to write a holding: the holdings snapshot owns
 * that. The first buy of each ISIN supplies a purchase date when the holdings
 * file has none.
 */
export function parseTradebook(body, source = {}) {
  return parseTradebookRows(parseCsv(String(body || "")), source);
}

/**
 * The same tradebook, already a spreadsheet matrix. An XLSX has no text body,
 * so the inbox hands the sheet rows in directly.
 */
export function parseTradebookMatrix(matrix, source = {}) {
  return parseTradebookRows(Array.isArray(matrix) ? matrix : [], source);
}

// Kite prints "buy" and "sell"; some exports shorten them to one letter.
function tradeType(value) {
  const key = norm(value);
  if (/^b(?:uy|ought)?$/.test(key)) return "buy";
  if (/^s(?:ell|ale)?$/.test(key)) return "sell";
  return "";
}

const tradebookBlank = (row) => (row || []).every((cell) => String(cell ?? "").trim() === "");

function parseTradebookRows(rows, source = {}) {
  const where = { file: source.file || "", sheet: source.sheet || "" };
  const header = findHeaderRow(rows, TRADEBOOK_SCHEMA);
  if (header.index < 0) {
    return { rows: [], firstBuyByIsin: {}, firstBuyBySymbol: {},
      error: `No tradebook header found. ${headerMessage(where, TRADEBOOK_SCHEMA, header)}` };
  }
  const cols = header.columns;
  const out = [];
  const firstBuyByIsin = {};
  const firstBuyBySymbol = {};
  let skipped = 0;
  let ambiguousDates = 0;
  try {
    for (let i = header.index + 1; i < rows.length; i++) {
      const row = rows[i] || [];
      if (tradebookBlank(row)) { skipped++; continue; }
      const parsed = readDate(row, cols, "date",
        { where, schema: TRADEBOOK_SCHEMA, rowNumber: i + 1, required: true, past: true });
      if (parsed.ambiguous) ambiguousDates++;
      const type = tradeType(cellText(row, cols, "type"));
      if (!type) {
        return { rows: [], firstBuyByIsin: {}, firstBuyBySymbol: {}, skipped,
          error: `${tableWhere(where)}, row ${i + 1}: "Trade Type" is `
            + `"${cellText(row, cols, "type")}", which is neither a buy nor a sell.` };
      }
      const quantity = readNumber(row, cols, "quantity",
        { where, schema: TRADEBOOK_SCHEMA, rowNumber: i + 1, required: true });
      const price = readNumber(row, cols, "price",
        { where, schema: TRADEBOOK_SCHEMA, rowNumber: i + 1, required: true });
      // The price arrives as rupees whether the file is CSV or XLSX. Stored
      // money is paise, so both shapes convert here and agree on the trade.
      const pricePaise = Math.round(price * 100);
      const isin = cols.isin === undefined ? "" : upper(cellText(row, cols, "isin"));
      const symbol = cols.symbol === undefined ? "" : cellText(row, cols, "symbol");
      const trade = { isin, symbol, date: parsed.iso, type, quantity, pricePaise };
      out.push(trade);
      if (type !== "buy") continue;
      if (isIsin(isin) && (!firstBuyByIsin[isin] || parsed.iso < firstBuyByIsin[isin])) {
        firstBuyByIsin[isin] = parsed.iso;
      }
      if (symbol && (!firstBuyBySymbol[symbol] || parsed.iso < firstBuyBySymbol[symbol])) {
        firstBuyBySymbol[symbol] = parsed.iso;
      }
    }
  } catch (error) {
    return { rows: [], firstBuyByIsin: {}, firstBuyBySymbol: {},
      skipped, ...refusalResult(error) };
  }
  return { rows: out, firstBuyByIsin, firstBuyBySymbol, skipped, ambiguousDates,
    headerRow: header.index,
    error: out.length ? null : "The tradebook has no readable trades." };
}

// --- bundles ----------------------------------------------------------------

// A payout report names what a bond pays, not where it is held. Alone, it is
// not a row set: the page finds its account by ISIN and saves the schedule.
const PAYOUT_KINDS = new Set(["digifinn-payouts", "digifinn-cashflow"]);

const OPTIONAL_ADDS = {
  "digifinn-investment": "Adds coupon, maturity and yield",
  "digifinn-transactions": "Adds buys at their trade dates; fills a first purchase date",
  "digifinn-payouts": "Adds the next payout, frequency and part redemptions",
  "digifinn-cashflow": "Adds the full future payout and principal schedule",
  "zerodha-tradebook": "Fills first purchase dates; never changes quantity",
};

const rowIsin = (row) => upper(row?.isin || row?.security_id || "");
const rowKey = (row) => rowIsin(row) || norm(row?.label || row?.security_name || "");

// A bond's identity before its ISIN arrives: the name with the coupon and
// maturity every DigiFinn report prints. Terms are part of the key because a
// name alone can describe more than one instrument; a row whose label and
// printed terms are the same is the same bond. A row with no terms falls back
// to its full printed label, which is stricter, never looser.
export function bondRowKey(row) {
  const label = text(row?.label || row?.security_name || "");
  if (!label) return "";
  const category = String(row?.category || row?.kind || "").trim().toLowerCase();
  if (category && category !== "bond") return "";
  const parsed = parseBondLabel(label);
  const coupon = asNumber(row?.couponPct ?? row?.coupon_pct) ?? parsed?.couponPct ?? null;
  const maturity = parseDate(row?.maturity || row?.maturity_date || "") || parsed?.maturity || "";
  const name = norm(bondLabelName(label));
  if (!name) return "";
  if (coupon === null && !maturity) return `label:${norm(label)}`;
  return `bond:${name}|${coupon === null ? "" : coupon}|${maturity}`;
}

function fillEmpty(row, key, value) {
  if (value === null || value === undefined || value === "") return;
  if (row[key] === null || row[key] === undefined || row[key] === "") row[key] = value;
}

function pickFields(target, source, keys) {
  for (const key of keys) {
    if (source?.[key] !== undefined && source?.[key] !== null && source?.[key] !== "") {
      target[key] = source[key];
    }
  }
}

function enrichRows(baseRows, optional) {
  const rows = (baseRows || []).map((row) => ({ ...row }));
  const byIsin = new Map();
  const byLabel = new Map();
  const byBond = new Map();
  for (const row of rows) {
    if (rowIsin(row)) byIsin.set(rowIsin(row), row);
    if (row.label) byLabel.set(norm(row.label), row);
    const bond = bondRowKey(row);
    if (bond && !byBond.has(bond)) byBond.set(bond, row);
  }
  for (const file of optional) {
    for (const trade of Object.entries(file.firstBuyByIsin || {})) {
      const row = byIsin.get(trade[0]);
      if (row) fillEmpty(row, "purchaseDate", trade[1]);
    }
    for (const trade of Object.entries(file.firstBuyBySymbol || {})) {
      if (!rows.some((row) => norm(row.symbol) === trade[0])) continue;
      const row = rows.find((candidate) => norm(candidate.symbol) === trade[0]);
      if (row) fillEmpty(row, "purchaseDate", trade[1]);
    }
    for (const term of file.termsByLabel || []) {
      const row = byLabel.get(norm(term.label)) || byBond.get(bondRowKey(term));
      if (!row) continue;
      fillEmpty(row, "couponPct", term.couponPct);
      fillEmpty(row, "maturity", term.maturity);
      fillEmpty(row, "issuer", term.issuer);
      fillEmpty(row, "yieldPct", term.yieldPct);
      fillEmpty(row, "purchaseDate", term.purchaseDate);
    }
    for (const term of file.termsByIsin || []) {
      const row = byIsin.get(upper(term.isin));
      if (!row) continue;
      fillEmpty(row, "frequency", term.frequency);
      fillEmpty(row, "interestDate", term.interestDate);
      fillEmpty(row, "payoutPaise", term.payoutPaise);
      fillEmpty(row, "futureInterestPaise", term.futureInterestPaise);
      fillEmpty(row, "futurePrincipalPaise", term.futurePrincipalPaise);
      fillEmpty(row, "yieldPct", term.yieldPct);
      fillEmpty(row, "investmentPaise", term.investmentPaise);
      fillEmpty(row, "investmentDate", term.investmentDate);
      fillEmpty(row, "costPaise", term.investmentPaise);
      fillEmpty(row, "purchaseDate", term.investmentDate);
    }
  }
  return rows;
}

const fileExtension = (name) => {
  const match = String(name || "").match(/\.([a-z0-9]+)$/i);
  return match ? match[1].toUpperCase() : "";
};

/**
 * The trade rows an optional report carries. A parsed tradebook has them under
 * `parsed.rows`; callers that hand the parsed result in directly use `trades`.
 * A holdings report answers with its holdings, so its kind is checked too.
 */
function tradebookRows(file) {
  if (!/tradebook/i.test(String(file?.kind || ""))) return "";
  const rows = Array.isArray(file?.trades) && file.trades.length
    ? file.trades : (Array.isArray(file?.rows) ? file.rows : []);
  if (!rows.length) return "";
  return rows.map((row) => [upper(row?.symbol || ""), upper(row?.isin || ""),
    String(row?.date || ""), norm(row?.type || ""), String(row?.quantity ?? ""),
    String(row?.pricePaise ?? "")].join("|")).sort().join("\n");
}

function duplicateKey(file) {
  if (baseKind(file?.kind)) return "";
  const rows = tradebookRows(file);
  if (!rows) return "";
  return [file.kind, upper(file.accountKey || ""), upper(file.accountKind || ""),
    String(file.asOf || ""), rows].join("\n");
}

/** The one line a file that arrived in two formats carries instead of its name. */
export function duplicateFileLabel(file) {
  const formats = [...new Set((file?.formats || []).filter(Boolean))];
  if (formats.length > 1) return `${formats.join(" and ")} of the same tradebook`;
  const format = formats[0] || "file";
  const count = Math.max((file?.duplicates || []).length + 1, 2);
  return `${count} ${format} copies of the same tradebook`;
}

/**
 * Collapse the same optional report supplied twice, in two formats. The parsed
 * trade rows decide, never the file name: a renamed copy is still one file, and
 * two tradebooks whose rows differ are two files and both stay. A holdings
 * snapshot is never folded into another, because two snapshots are two dates.
 */
export function dedupeImportFiles(files = []) {
  const out = [];
  const seen = new Map();
  for (const original of files || []) {
    const key = duplicateKey(original);
    if (!key) { out.push(original); continue; }
    if (!seen.has(key)) {
      const file = { ...original,
        formats: [...new Set([fileExtension(original.name)].filter(Boolean))] };
      seen.set(key, file);
      out.push(file);
      continue;
    }
    const kept = seen.get(key);
    kept.duplicates = [...(kept.duplicates || []), original];
    kept.formats = [...new Set([...(kept.formats || []),
      fileExtension(original.name)].filter(Boolean))];
  }
  return out;
}

/**
 * One bundle per account. The base holdings file decides the account; optional
 * reports ride along and only fill the facts they carry. Files are sorted by
 * kind before merging, so dropping the same set in another order gives the same
 * plan. Two holdings files for one account are two dates: the newer one is the
 * base, and a pair the date cannot order keeps the deterministic name order.
 */
// The bundle key compares the account, not its spelling. A demat printed with
// spaces or dashes is the same demat; a client code is not a BO ID and stays
// exactly as printed.
function bundleAccountKey(family, file) {
  const raw = String(file?.accountKey || "");
  const kind = String(file?.accountKind || "");
  const knownBo = kind === "bo" || (!kind && boId(raw).kind === "bo");
  return `${family}:${knownBo ? (boId(raw).boId || raw) : raw}`;
}

// The identity of one snapshot of a lot. Two files that carry the same units,
// money, date, yield and schedule are the same snapshot; anything less is two
// blocks the writer should judge. The schedule keeps two equal-cost lots apart.
function payoutBlockKey(block) {
  const dates = Array.isArray(block?.principal_dates)
    ? block.principal_dates.join(",")
    : String(block?.principal_dates || "");
  const schedule = (block?.rows || [])
    .map((row) => `${row?.date || ""}:${row?.amount_paise ?? ""}:`
      + `${row?.frequency || ""}`).join(",");
  return [
    upper(block?.isin), block?.units ?? "", block?.investment_paise ?? "",
    block?.investment_date || "", block?.amount_paise ?? "",
    block?.interest_date || "", block?.frequency || "", block?.yield_pct ?? "",
    block?.future_interest_paise ?? "", block?.future_principal_paise ?? "",
    dates, schedule,
  ].join("|");
}

/**
 * A bundle that is only payout reports. With no holdings file in the set there
 * is no row to enrich, so the page resolves it to an account by ISIN and the
 * writer saves the schedule. A schedule never creates a row, which is why this
 * marker exists instead of turning the groups into `bundle.rows`.
 * @param {Array<object>} files
 * @param {object|null} base
 * @returns {{groups: Array<object>, isins: Array<string>, source: string,
 *   fileName: string, files: Array<object>}|null}
 */
function payoutBundleFor(files, base) {
  if (base) return null;
  const list = (files || []).filter((file) => PAYOUT_KINDS.has(file.kind));
  if (!list.length || list.length !== (files || []).length) return null;
  // One ISIN can print one block per lot. Keep every block: the writer needs
  // them all to match each lot, and a distinct ISIN list for the account
  // chooser is a separate question from how many schedules the file carries.
  // Blocks inside one file are always separate lots. Only a later file that
  // carries the same complete snapshot replaces an earlier block.
  const groups = [];
  for (const file of list) {
    const fresh = [];
    const replaced = new Set();
    for (const group of file.parsed?.groups || []) {
      const isin = upper(group?.isin);
      if (!ISIN_RE.test(isin)) continue;
      const block = { ...group, isin, sourceName: file.name || "" };
      const key = payoutBlockKey(block);
      const at = groups.findIndex((seen, index) =>
        !replaced.has(index) && payoutBlockKey(seen) === key);
      if (at >= 0) {
        groups[at] = block;
        replaced.add(at);
      } else {
        fresh.push(block);
      }
    }
    groups.push(...fresh);
  }
  if (!groups.length) return null;
  return {
    groups,
    isins: payoutFileIsins(groups),
    source: list.some((file) => file.kind === "digifinn-cashflow") ? "cashflow" : "payouts",
    fileName: groups[groups.length - 1]?.sourceName || list[0]?.name || "",
    files: list,
  };
}

// One sentence for a bundle that holds more than one holdings snapshot. A
// readable dated file always wins; an undated, unreadable or future-dated file
// is named with the reason, and every skipped file is named in the rows clause.
// The name only orders files the date cannot separate.
function multiSnapshotWarning(baseFiles, family) {
  const base = baseFiles[0];
  const others = baseFiles.slice(1);
  const name = (file) => file?.name || "the first file";
  const stateOf = (file) => snapshotAsOf(file?.asOf || "").state;
  const join = (parts) => (parts.length <= 1
    ? (parts[0] || "")
    : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`);
  const baseState = stateOf(base);
  const nextState = stateOf(baseFiles[1]);
  const order = baseState !== "dated"
    ? (baseState === "undated" && nextState === "undated" && baseFiles.length === 2
      ? `Neither file has a date, so ${name(base)} wins by name`
      : `${name(base)} wins by name`)
    : (nextState === "dated"
      && compareAsOf(base.asOf || "", baseFiles[1].asOf || "").relation === "same"
      ? `Both are dated ${base.asOf}, so ${name(base)} wins by name`
      : `${name(base)} is the newest dated file that can be imported`);
  const bad = baseFiles
    .filter((file) => ["undated", "invalid", "future"].includes(stateOf(file)))
    .map((file) => {
      const state = stateOf(file);
      if (state === "future") return `${name(file)} is dated ${file.asOf}, in the future`;
      return `${name(file)} ${state === "invalid"
        ? "has a date that cannot be read" : "has no date"}`;
    });
  const what = family === "cas" ? "rows and movements in" : "rows of";
  const skipped = `The ${what} ${join(others.map(name))} are not imported`;
  return `More than one holdings snapshot is in this set. ${order}. `
    + `${bad.length ? `${join(bad)}. ` : ""}${skipped}.`;
}

export function groupBundles(files = []) {
  const list = dedupeImportFiles(files).filter((file) => IMPORT_KINDS[file?.kind]?.family
    && IMPORT_KINDS[file.kind].family !== "bank");
  const bases = list.filter((file) => baseKind(file.kind));
  const optional = list.filter((file) => !baseKind(file.kind));
  const bundles = new Map();
  const ensure = (key, seed) => {
    if (!bundles.has(key)) {
      bundles.set(key, {
        key, family: seed.family, broker: seed.broker, accountKey: seed.accountKey || "",
        accountKind: seed.accountKind || "", files: [], base: null, optional: [], rows: [],
        warnings: [], ready: false,
      });
    }
    return bundles.get(key);
  };
  for (const file of [...bases].sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")))) {
    const family = IMPORT_KINDS[file.kind].family;
    const key = file.accountKey ? bundleAccountKey(family, file) : `${family}:unknown`;
    const bundle = ensure(key, { ...file, family });
    bundle.files.push(file);
    bundle.accountKey = bundle.accountKey || file.accountKey || "";
    bundle.accountKind = bundle.accountKind || file.accountKind || "";
  }
  const sortedOptional = [...optional].sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
  for (const file of sortedOptional) {
    const family = IMPORT_KINDS[file.kind].family;
    const own = file.accountKey
      ? bundles.get(bundleAccountKey(family, file)) : null;
    const sameFamily = [...bundles.values()].filter((bundle) => bundle.family === family);
    // A file that names an account reaches that account and no other. A named
    // file may still join the one report that names no account, because that
    // report does not contradict it and the file supplies the identity. With
    // two staged accounts and no key, there is no safe owner.
    const unnamed = sameFamily.filter((bundle) => !bundle.accountKey);
    const target = own
      || (!file.accountKey && sameFamily.length === 1 ? sameFamily[0] : null)
      || (file.accountKey && sameFamily.length === 1 && unnamed.length === 1
        ? unnamed[0] : null);
    if (target) {
      target.files.push(file);
      target.optional.push(file);
      if (!target.accountKey && file.accountKey) {
        target.accountKey = file.accountKey;
        target.accountKind = file.accountKind || "";
      }
      continue;
    }
    const key = file.accountKey ? bundleAccountKey(family, file)
      : `${family}:optional:${file.name || file.kind}`;
    const bundle = ensure(key, { ...file, family,
      accountKey: file.accountKey || "", accountKind: file.accountKind || "" });
    bundle.files.push(file);
    bundle.optional.push(file);
    if (!file.accountKey && sameFamily.length > 1) {
      // Two staged accounts and no demat on the file: there is no safe owner.
      // A fallback base must not turn this into a third account.
      bundle.ambiguousAccount = true;
      file.ambiguousAccount = true;
      bundle.warnings.push(`This ${IMPORT_KINDS[file.kind].label.toLowerCase()} `
        + `names no account and ${sameFamily.length} accounts use `
        + `${IMPORT_KINDS[family]?.label || family} files. Add it to the right account.`);
    } else if (!fallbackBaseKind(file.kind) && !PAYOUT_KINDS.has(file.kind)) {
      bundle.warnings.push(`Add the ${IMPORT_KINDS[family]?.label || family} `
        + "holdings report first.");
    }
  }
  const out = [];
  for (const bundle of bundles.values()) {
    const filesInBundle = [...bundle.files].sort((a, b) =>
      (KIND_RANK[a.kind] ?? 9) - (KIND_RANK[b.kind] ?? 9)
      || String(a.name || "").localeCompare(String(b.name || "")));
    // A readable dated holdings file owns the rows. Unreadable, undated or
    // future-dated files come after it, and the name only orders files the
    // date cannot separate. Without this total order three files can compare
    // through an unreadable one and leave an older dated file on top.
    const baseFiles = filesInBundle.filter((file) => baseKind(file.kind))
      .sort((a, b) => {
        const aDated = snapshotAsOf(a.asOf || "").state === "dated";
        const bDated = snapshotAsOf(b.asOf || "").state === "dated";
        if (aDated !== bDated) return aDated ? -1 : 1;
        if (aDated) {
          const relation = compareAsOf(a.asOf || "", b.asOf || "").relation;
          if (relation === "newer") return -1;
          if (relation === "older") return 1;
        }
        return String(a.name || "").localeCompare(String(b.name || ""));
      });
    let base = baseFiles[0] || null;
    let optionals = filesInBundle.filter((file) => !baseKind(file.kind));
    // The investment report carries the bond terms but no ISIN and no units.
    // It is an enrichment when a holdings report is present and the base when
    // none is, so a person who brings only it still gets the bonds.
    if (!base) {
      const fallbacks = optionals.filter((file) => fallbackBaseKind(file.kind)
        && !file.ambiguousAccount
        && ((file.rows || []).length || (file.trades || []).length));
      // A file with holdings rows is the stronger base: the investment report
      // pairs each bond by name, while a transactions report names its demat
      // and carries dated buys but no holding rows.
      fallbacks.sort((a, b) => (((b.rows || []).length > 0) - ((a.rows || []).length > 0))
        || String(a.name || "").localeCompare(String(b.name || "")));
      const fallback = fallbacks[0];
      if (fallback) {
        base = fallback;
        optionals = optionals.filter((file) => file !== fallback);
        bundle.warnings = bundle.warnings.filter((line) =>
          !/^Add the .* holdings report first\.$/.test(line));
        bundle.warnings.push(fallback.kind === "digifinn-transactions"
          ? "This report adds dated buys. It does not claim a holdings date."
          : "This file has no ISIN or units. Its bonds import without "
            + "them; a later holdings report pairs with each bond by name.");
      }
    }
    const rows = base ? enrichRows(base.rows || [], optionals) : [];
    const tradeFiles = [base, ...optionals].filter((file) => (file?.trades || []).length);
    const seenTrades = new Set();
    bundle.trades = [];
    for (const file of tradeFiles) {
      for (const [index, trade] of (file.trades || []).entries()) {
        // Two buys of one ISIN on one day are two trades. The row position is
        // part of the key so only the same row supplied twice is folded.
        const key = [file.name || "", index, upper(trade.isin),
          String(trade.date || ""), norm(trade.type),
          String(trade.quantity ?? ""), String(trade.costPaise ?? trade.valuePaise ?? "")].join("|");
        if (seenTrades.has(key)) continue;
        seenTrades.add(key);
        bundle.trades.push({ ...trade, sourceName: file.name || "" });
      }
    }
    // A payout report with no holdings file is not an empty import. It is a
    // schedule waiting for an account, and the page resolves that account from
    // the report's own ISINs. Keep its groups off `bundle.rows` so no payout
    // file can ever become a position.
    const payout = payoutBundleFor(filesInBundle, base);
    if (!base && !payout) {
      bundle.warnings.push("No holdings report in this set, so there is nothing to import yet.");
    }
    if (baseFiles.length > 1) {
      bundle.warnings.push(`${multiSnapshotWarning(baseFiles, bundle.family)} `
        + (baseFiles.length > 2
          ? "Remove the extra files if they are the wrong account."
          : "Remove the extra file if it is the wrong account."));
    }
    if (base && !base.asOf) {
      bundle.warnings.push("The holdings report has no date. It will fill empty fields but will not overwrite dated data.");
    }
    const tradebooks = optionals.filter((file) => file.kind === "zerodha-tradebook");
    if (tradebooks.length > 1) {
      bundle.warnings.push(`${tradebooks.length} tradebooks are in this set and their rows differ. `
        + "All are used; the earliest purchase date wins.");
    }
    if (base && base.asOf && base.asOf !== isoDay(base.asOf)) { /* already normalised */ }
    bundle.files = filesInBundle;
    bundle.base = base;
    bundle.optional = optionals;
    bundle.payout = payout;
    bundle.rows = rows;
    bundle.asOf = base?.asOf || "";
    // Only a portfolio report's date is the end of a buy list. The investment
    // report's date is when its terms were stated, not when the buys stopped.
    bundle.portfolioAsOf = base?.kind === "digifinn-portfolio"
      ? (base.asOf || "") : "";
    // A CAS can carry only movements: a bond bought and sold inside the period
    // never prints in a holdings table. The sale is still the import.
    const hasMovements = base?.kind === "cas" && (base?.parsed?.transactions || []).length > 0;
    bundle.ready = !!(base && (rows.length || hasMovements || bundle.trades.length));
    bundle.rowCount = rows.length;
    bundle.tradeCount = bundle.trades.length;
    bundle.isinCount = new Set(rows.map(rowIsin).filter(Boolean)).size;
    bundle.accountKey = bundle.accountKey || base?.accountKey || "";
    bundle.accountKind = bundle.accountKind || base?.accountKind || "";
    if (optionals.length) {
      bundle.adds = optionals.map((file) => ({
        kind: file.kind, label: IMPORT_KINDS[file.kind]?.label || file.kind,
        adds: OPTIONAL_ADDS[file.kind] || "Adds detail",
        asOf: file.asOf || "",
      }));
    }
    out.push(bundle);
  }
  const familyRank = { cas: 0, motilal: 1, zerodha: 2, icici: 3, digifinn: 4 };
  return out.sort((a, b) => (familyRank[a.family] ?? 9) - (familyRank[b.family] ?? 9)
    || String(a.accountKey || a.key).localeCompare(String(b.accountKey || b.key)));
}

/**
 * One plan per resolved account, after resolution. Every bundle arrives with the
 * account ids its files resolved to: a broker file names one account, a CAS names
 * one per demat and per folio it carries. A bundle that shares an account with an
 * earlier plan joins it, so a CAS and a broker report for one demat are one plan
 * with one preview and one confirmation.
 *
 * A bundle that resolved to nothing keeps its own plan and is never attached to a
 * guess. A bundle that would join two unrelated plans starts its own instead,
 * because merging them would put two accounts into one confirmation. Callers pass
 * CAS bundles first: one CAS can name several accounts, and it has to claim them
 * before a broker file is grouped.
 *
 * A locked bundle never joins another plan and never claims its accounts for a
 * later bundle. The page locks a statement that records movements, because the
 * order that keeps a disposal's cost is the broker report first and the
 * statement second, and one card would hide that order behind a single accept.
 *
 * @param {Array<{key: string, family?: string, accounts?: Array<string>,
 *   locked?: boolean}>} bundles
 * @returns {Array<{key: string, family: string, members: Array<string>,
 *   accounts: Array<string>}>}
 */
export function groupResolvedPlans(bundles = []) {
  const plans = [];
  const byAccount = new Map();
  for (const bundle of bundles || []) {
    if (!bundle?.key) continue;
    const accounts = [...new Set((bundle.accounts || []).filter(Boolean))];
    const locked = !!bundle.locked;
    const homes = locked ? []
      : [...new Set(accounts.map((id) => byAccount.get(id)).filter(Boolean))];
    if (homes.length === 1) {
      const plan = homes[0];
      plan.members.push(bundle.key);
      for (const id of accounts) {
        if (byAccount.has(id)) continue;
        byAccount.set(id, plan);
        plan.accounts.push(id);
      }
      continue;
    }
    const plan = { key: bundle.key, family: bundle.family || "",
      members: [bundle.key], accounts };
    plans.push(plan);
    if (locked) continue;
    for (const id of accounts) if (!byAccount.has(id)) byAccount.set(id, plan);
  }
  return plans;
}

/**
 * The accounts a statement's targets will write: one per distinct resolved id,
 * plus one for each target that has no account yet. Two BO IDs that both
 * resolve to one legacy account are one account, not two.
 * @param {Array<{targetId?: string}>} targets
 * @returns {{resolved: Array<string>, unresolved: number, count: number}}
 */
export function statementAccounts(targets = []) {
  const resolved = [];
  let unresolved = 0;
  for (const target of targets || []) {
    const id = String(target?.targetId || "");
    if (!id) { unresolved += 1; continue; }
    if (!resolved.includes(id)) resolved.push(id);
  }
  return { resolved, unresolved, count: resolved.length + unresolved };
}

const shortBo = (bo) => `…${String(bo).slice(-4)}`;

const FUND_KIND = /^(mf|mutual\s*fund|fund)$/i;
const FUND_ISIN = /^INF[A-Z0-9]{9}$/;
const cleanIsin = (value) => String(value || "").toUpperCase().replace(/\s+/g, "");
const isFundRow = (row) => FUND_KIND.test(String(row?.kind || row?.category || "").trim());

/**
 * Whether every movement a depository statement records has an account that will
 * exist when the writer runs.
 *
 * The account a movement names is placed by, in order:
 *
 * - an account on file whose number is that BO ID;
 * - the statement's own target for that BO ID, when the import will create it
 *   from the rows the statement lists for it. The writer creates accounts before
 *   it writes events, so creating is enough;
 * - the statement's target when it attaches to an account that has no number
 *   yet, because the writer fills that number from the statement;
 * - the statement's target while the person still has to choose between two
 *   accounts. That is a choice, and the card already asks for it.
 *
 * A movement account with no holdings row in the statement has nothing to build
 * an account from, so it stays blocked. A movement that names no account is a
 * folio movement when it names a fund ISIN or its ISIN is a folio row in the
 * statement: the folio owns it, and the folio's own plan applies it. Any other
 * account-less movement cannot be routed to a new account at all and needs an
 * account on file; that is the old rule, kept whole.
 *
 * @param {{movements?: Array<object>, accounts?: Array<object>,
 *   targets?: Array<{boId?: string, targetId?: string, rows?: Array<object>,
 *   tie?: boolean, createChoice?: boolean, folio?: boolean}>}} input
 * @returns {{missing: Array<string>, pending: boolean, blocked: boolean,
 *   reason: string, folio: number}} `folio` counts the account-less movements
 *   that belong to a fund folio, so they are not a movement-account gap.
 */
export function movementAccountGap({ movements = [], accounts = [], targets = [] } = {}) {
  const onFile = new Map();
  for (const account of accounts || []) {
    const key = boId(account?.number || account?.bo_id || "").boId;
    if (key && !onFile.has(key)) onFile.set(key, account);
  }
  const fundRows = new Set();
  for (const target of targets || []) {
    for (const row of target?.rows || []) {
      const isin = cleanIsin(row?.isin || row?.security_id || "");
      if (isin && (row?.folio || (target?.folio && isFundRow(row)))) fundRows.add(isin);
    }
  }
  const named = new Set();
  let anonymous = 0;
  let folio = 0;
  for (const movement of movements || []) {
    const key = boId(movement?.account || "").boId;
    if (key) { named.add(key); continue; }
    const isin = cleanIsin(movement?.isin);
    if (movement?.folio || isFundRow(movement)
      || (isin && (FUND_ISIN.test(isin) || fundRows.has(isin)))) {
      folio += 1;
      continue;
    }
    anonymous += 1;
  }
  const byBo = new Map();
  for (const target of targets || []) {
    const key = boId(target?.boId || "").boId;
    if (key && !byBo.has(key)) byBo.set(key, target);
  }
  const missing = [];
  let pending = false;
  for (const bo of named) {
    if (onFile.has(bo)) continue;
    const target = byBo.get(bo);
    if (!target) { missing.push(bo); continue; }
    if (!target.targetId) {
      // A tie is answered on the card before Import is offered. Creating is the
      // default only when the statement's rows can build the account.
      if (target.tie && !target.createChoice) { pending = true; continue; }
      if (!(target.rows || []).length) missing.push(bo);
      continue;
    }
    const home = (accounts || []).find((account) => account?.id === target.targetId);
    const number = String(home?.number || home?.bo_id || "").trim();
    // A blank number is written from the statement. A different number is
    // another account, and this movement has nowhere to land.
    if (number && boId(number).boId !== bo) missing.push(bo);
  }
  // A movement that names no account is only found through an account on file.
  // Nothing this import creates can be chosen for it, so the old refusal stands.
  // A folio movement was removed from the count above: the folio is its home.
  const unowned = anonymous > 0 && !(accounts || []).length
    && !(targets || []).some((target) => target?.targetId);
  const reason = missing.length === 1
    ? `No demat on file for the movement account ${shortBo(missing[0])}. `
      + "Add that account, then import again."
    : missing.length > 1
      ? `No demat on file for the movement accounts ${missing.slice(0, -1)
        .map(shortBo).join(", ")} and ${shortBo(missing[missing.length - 1])}. `
        + "Add those accounts, then import again."
      : unowned
        ? "No account on file can take this statement's movements. Add the demat "
          + "account the statement names, then import again."
        : "";
  return { missing, pending, blocked: missing.length > 0 || unowned, reason, folio };
}

// The writer's sentence for a credit it refuses. It is built in cas-apply.js as
// `<ISIN>: <reason> (<printed wording>).` Every movement of this class is refused
// for that same reason, so the reason can be stated once above a list; the other
// warnings carry a balance, a lot or a count and keep their own line.
const CREDIT_NOT_ADDED = /^([A-Z0-9]{12}): a credit with no purchase or transfer-in wording is not added(?: \((.*)\))?\.$/;

/**
 * The card's warnings, with the one per-movement class folded into a count and
 * its detail folded into one line per security.
 *
 * A statement can print a credit for every payout it received. The writer
 * refuses each one for the same reason and names the ISIN and the printed
 * wording, so nineteen of them read as a wall that pushes the plan's summary off
 * the screen. The refusal is unchanged; it becomes one line with the detail
 * behind a disclosure, and that detail names each security once.
 *
 * @param {Array<string>} warnings
 * @returns {{lines: Array<string>, groups: Array<{key: string, count: number,
 *   summary: string, detail: Array<string>}>, count: number}}
 */
export function importWarningDigest(warnings = []) {
  const credit = [];
  const lines = [];
  for (const raw of warnings || []) {
    const text = String(raw ?? "").trim();
    if (!text) continue;
    const refusal = CREDIT_NOT_ADDED.exec(text);
    if (refusal) credit.push({ isin: refusal[1], wording: refusal[2] || "" });
    else lines.push(text);
  }
  const groups = [];
  if (credit.length) {
    groups.push({
      key: "credit-not-added",
      count: credit.length,
      summary: `${credit.length} credit${credit.length === 1 ? " was" : "s were"} `
        + `not added because ${credit.length === 1 ? "it names" : "they name"} `
        + "no purchase or transfer-in.",
      detail: creditDetail(credit),
    });
  }
  return { lines, groups, count: credit.length };
}

/**
 * One line per security and printed wording, carrying the count when a security
 * repeats.
 *
 * The reason is the summary's to state, so a line carries only what tells two
 * refusals apart: the ISIN and the statement's own wording. Two movements of one
 * security printed differently stay apart, because a line must not stand for a
 * refusal it does not describe.
 *
 * @param {Array<{isin: string, wording: string}>} credit
 * @returns {Array<string>}
 */
function creditDetail(credit) {
  const seen = new Map();
  for (const { isin, wording } of credit) {
    const key = `${isin}\u0000${wording}`;
    const line = seen.get(key);
    if (line) line.count += 1;
    else seen.set(key, { isin, wording, count: 1 });
  }
  return [...seen.values()].map(({ isin, wording, count }) =>
    [isin, count > 1 ? `${count} credits` : "", wording].filter(Boolean).join(" · "));
}

/**
 * The broker-first gate for a statement that disposes a security. It returns the
 * staged broker plan that would put a cost on one of the disposed ISINs, or null
 * when no broker would change that cost.
 *
 * A disposal can name its account. A broker only funds a disposal on its own
 * account. A broker with nothing to write, another account, another ISIN, a
 * purchase or maturity change, or a date it cannot pass does not gate. The
 * narrow condition is what keeps the statement from being trapped behind a card
 * that cannot be applied; an ask is not a block, because the person can answer
 * it.
 *
 * @param {{accounts?: Array<string>, disposed?: Array<string|{isin?: string,
 *   accountId?: string}>, brokers?: Array<{key: string, label?: string,
 *   accountId?: string, blocked?: boolean, changes?: Array<{isin?: string,
 *   group?: string, field?: string}>}>}} input
 * @returns {{key: string, label: string}|null}
 */
export function movementGate({ accounts = [], disposed = [], brokers = [] } = {}) {
  const owned = new Set((accounts || []).map((id) => String(id || "")).filter(Boolean));
  const needs = (disposed || []).map((item) => (typeof item === "string"
    ? { isin: String(item || "").toUpperCase(), accountId: "" }
    : { isin: String(item?.isin || "").toUpperCase(),
        accountId: String(item?.accountId || "") }))
    .filter((item) => item.isin
      && (!owned.size || !item.accountId || owned.has(item.accountId)));
  if (!needs.length) return null;
  for (const broker of brokers || []) {
    if (!broker || broker.blocked) continue;
    const accountId = String(broker.accountId || "");
    const funds = needs.some((need) =>
      (need.accountId ? need.accountId === accountId : owned.has(accountId))
      && (broker.changes || []).some((change) =>
        String(change?.isin || "").toUpperCase() === need.isin
        && change?.group === "cost" && change?.field === "cost"));
    if (funds) return { key: broker.key, label: broker.label || "broker report" };
  }
  return null;
}

// --- accounts ---------------------------------------------------------------

function safeMeta(account) {
  try {
    return typeof account?.meta === "string" ? JSON.parse(account.meta) : (account?.meta || {});
  } catch (e) {
    return {};
  }
}

/** One account's identities and the ISINs it already holds. */
export function normalizeAccount(account, holdings = account?.holdings || []) {
  const meta = safeMeta(account);
  const keys = accountIdentity(account);
  const raw = account?.bo_id || account?.number || meta.bo_id || meta.boId || meta.demat || "";
  const id = boId(raw);
  return {
    id: String(account?.id || ""),
    label: text(account?.label || account?.bank || account?.id || "Demat"),
    category: String(account?.category || account?.type || ""),
    subtype: String(account?.subtype || ""),
    boId: id.kind === "bo" ? id.boId : "",
    number: text(raw),
    clientId: keys.clientId,
    ucid: keys.ucid,
    depository: text(meta.depository || ""),
    dp: text(meta.dp || ""),
    amc: text(meta.amc || "").toLowerCase(),
    brokerOnly: meta.broker_only === "1" || meta.broker_only === true,
    folios: accountFolios(account),
    meta,
    holdings: holdings || [],
    isins: [...new Set((holdings || []).map(rowIsin).filter(Boolean))],
    bondKeys: [...new Set((holdings || []).map(bondRowKey).filter(Boolean))],
  };
}

function identityFor(file) {
  const value = upper(file?.accountKey || "");
  if (!value) return null;
  const kind = file.accountKind || (isIsin(value) || /^\d{16}$/.test(value) ? "bo" : "other");
  return { kind, value };
}

/**
 * The identity a file prints, as the matcher reads it. Public so the page's
 * create offer uses the same rule as attachment: `null` means no identity.
 * @param {{accountKey?: string, accountKind?: string}} file
 * @returns {{kind: string, value: string}|null}
 */
export function fileIdentity(file) {
  return identityFor(file);
}

// The share of a file's distinct ISINs an account must hold to receive it.
// One rule for the holdings matcher and the payout matcher: below it, overlap
// is a coincidence, not evidence.
export const ACCOUNT_OVERLAP_BAR = 0.8;

/**
 * Every account this file could belong to, best first. A BO ID, a broker UCID
 * and a client ID are identity hits; an ISIN is an overlap hit. An account with
 * no overlapping ISIN still appears when it is named by identity, because a
 * report for an empty demat is exactly the case that used to be invisible.
 *
 * A broker holding can land on any securities account. A CAS is a depository
 * statement, so with `forCas` it can only land on a demat or a fund folio: a
 * bond portfolio that holds the same ISIN is a cost record, not a custody
 * account, and must not receive a depository snapshot. The identity kind keeps
 * the two apart: a folio number reaches only a fund folio, and a BO ID, UCID or
 * client ID reaches only a custody account, never a fund folio.
 *
 * A printed demat or client code is evidence, not a gate. An account carrying
 * the same demat is an identity hit and leads. A different demat never removes
 * an account that shares ISINs or bond names: it stays a candidate, listed with
 * its overlap, and the best overlap is recommended. It does stop an automatic
 * target, because the one fact that can contradict the overlap would otherwise
 * be ignored; the person confirms instead. The one exception fills an account
 * with no identity at all yet, filed under the same broker: that is the DigiFinn
 * investment report's account meeting its first holdings report, not a guess at
 * a different demat. A UCID or client ID can name several demats, so it never
 * overrides one.
 */
export function accountMatches(file, accounts = [], { forCas = false } = {}) {
  const identity = identityFor(file);
  const dematIdentity = !!identity && (identity.kind === "bo" || identity.kind === "demat");
  // The printed spelling is normalised once for the card and comparison. A
  // malformed number still shows on the create option; it just cannot match.
  const printedDemat = dematIdentity ? normalizeDemat(identity.value) : "";
  const printed = printedIdentity({ accountKey: identity?.value || "",
    accountKind: identity?.kind || "" });
  // A row is one fact to place: its ISIN when it has one, else the bond name
  // and terms. Dedupe by that same key, so two lots of one ISIN are one
  // overlap, as before, and a label-only row is one bond.
  const wantedRows = [];
  const wantedSeen = new Set();
  for (const row of file?.rows || []) {
    const isin = rowIsin(row);
    const bond = bondRowKey(row);
    const key = isin ? `i:${isin}` : bond ? `b:${bond}` : "";
    if (!key || wantedSeen.has(key)) continue;
    wantedSeen.add(key);
    wantedRows.push({ isin, bond });
  }
  const wantedAmc = String(file?.amc || "").trim().toLowerCase();
  // A label match proves the bond, not the custodian. Only an account filed
  // under the same broker may receive a file that has no ISIN to compare.
  const brokerToken = BROKER_TOKEN[String(file?.family || "")];
  const brokerNamed = (raw) => {
    if (!brokerToken) return true;
    const meta = safeMeta(raw);
    return brokerToken.test([raw.label, raw.bank, meta.dp, meta.broker_source]
      .filter(Boolean).join(" "));
  };
  const matches = [];
  for (const raw of accounts) {
    // The import list and the matcher share one rule: a demat, a fund folio or
    // a bond portfolio can receive a holdings report. A bank or FD cannot, and
    // a cost-only bond record is bookkeeping rather than a target.
    if (!isImportAccount(raw)) continue;
    if (forCas && !isDepositoryAccount(raw)) continue;
    const account = normalizeAccount(raw, raw?.holdings || []);
    const keys = accountIdentity(raw);
    const hit = identityMatch(printed, raw);
    let identityKind = "";
    let identityFill = false;
    if (identity) {
      // A folio is identity. It matches only an account that answers to that
      // folio; ISIN overlap must not attach it to a different folio of the same
      // AMC, so a non-match drops the account instead of falling through.
      if (identity.kind === "folio") {
        if (!isFolioAccount(raw)) continue;
        if (!account.folios.includes(normalizeFolio(identity.value))) continue;
        identityKind = "folio";
      } else if (dematIdentity) {
        // A demat is a custody address, but a different address is not proof
        // the holdings belong elsewhere. The account stays a candidate and the
        // page shows the mismatch beside its overlap; only an identity hit or
        // a no-identity fill may become the automatic target.
        if (!isDepositoryAccount(raw) || isFolioAccount(raw)) continue;
        if (hit === "demat") {
          identityKind = "BO ID";
        } else if (!keys.demat && !keys.ucid && !keys.clientId && !keys.legacy
          && !account.folios.length && brokerToken && brokerNamed(raw)) {
          // The account exists but has no key yet: a report built it before it
          // printed a demat. It is the honest home for this demat; overlap is
          // not part of the reason.
          identityFill = true;
        }
      } else {
        // A UCID or client ID is a broker key, not a demat. It reaches only a
        // custody account, never a fund folio.
        if (isFolioAccount(raw)) continue;
        if (hit === "ucid") identityKind = "UCID";
        else if (hit === "client"
          || (identity.kind === "client" && upper(account.number) === identity.value)) {
          identityKind = "client ID";
        }
      }
    } else if (forCas && isFolioAccount(raw)) {
      // A statement with no readable account number cannot prove that a fund
      // account is its custodian. Only a folio identity may reach one.
      continue;
    }
    let isinHits = 0;
    let bondHits = 0;
    for (const want of wantedRows) {
      if (want.isin && account.isins.includes(want.isin)) { isinHits += 1; continue; }
      if (want.bond && account.bondKeys.includes(want.bond)
        && brokerNamed(raw)) bondHits += 1;
    }
    const hits = isinHits + bondHits;
    if (!identityKind && !identityFill && !hits) continue;
    matches.push({
      id: account.id, label: account.label, identity: !!identityKind, identityKind,
      identityFill,
      printedDemat,
      amcMatch: !!wantedAmc && account.amc === wantedAmc,
      hits, isinHits, bondHits, basis: isinHits ? "isin" : bondHits ? "bond" : "",
      of: wantedRows.length, isins: account.isins, brokerOnly: account.brokerOnly,
      boId: account.boId, clientId: account.clientId, ucid: account.ucid,
      account,
    });
  }
  matches.sort((a, b) => Number(b.identity) - Number(a.identity)
    || Number(b.identityFill) - Number(a.identityFill)
    || Number(b.amcMatch) - Number(a.amcMatch)
    || b.hits - a.hits || a.label.localeCompare(b.label));
  const identityHits = matches.filter((match) => match.identity);
  // Two accounts carrying one printed demat are already a duplicate the person
  // has to resolve. Picking either would be a silent choice between them.
  const dematTie = dematIdentity && identityHits.length > 1;
  // A UCID or client key can name more than one account, and the same value
  // can sit under different fields. More than one key match is a question too.
  // A folio is different: its AMC breaks the tie, and the match already sorts
  // the named AMC first.
  const keyTie = !dematIdentity && identity?.kind !== "folio"
    && identityHits.length > 1;
  const tie = dematTie || keyTie
    || (matches.length > 1 && !matches[0].identity && !matches[1].identity
      && matches[0].hits === matches[1].hits);
  const top = matches[0] || null;
  const share = top && top.of ? top.hits / top.of : 0;
  // One attach rule for both report families. A file's BO ID, UCID or client ID
  // names the account. Without one, an ISIN overlap has to explain most of the
  // file; one match out of five hundred does not buy a whole snapshot a home.
  // A bond-name overlap is weaker evidence, so it attaches only when every bond
  // in the file is on the account.
  const bondOnly = top?.basis === "bond";
  const enough = bondOnly ? share === 1 : share >= ACCOUNT_OVERLAP_BAR;
  // A different printed demat never attaches by overlap. The candidates stay on
  // file for the person to choose, and the best overlap is recommended below.
  // The only non-BO home is one account with no identity at all, which cannot
  // contradict the demat and is filed under the same broker. Two such accounts
  // are a question.
  const identityFills = matches.filter((match) => match.identityFill);
  // A demat that is not on file is the one case that offers Create. It is not
  // a licence to use the closest overlap instead; the file named an account,
  // and the honest answer is that the account is missing.
  const createDemat = dematIdentity && !identityHits.length && !identityFills.length
    ? printedDemat : "";
  let attachId = "";
  if (!tie && top) {
    if (top.identity) attachId = top.id;
    else if (dematIdentity) {
      attachId = !identityHits.length && identityFills.length === 1
        ? identityFills[0].id : "";
    } else if (top.hits > 0 && enough) attachId = top.id;
  }
  return {
    matches, total: wantedRows.length, tie, keyTie, printedDemat,
    dematMissing: dematIdentity && !identityHits.length && !identityFills.length,
    createDemat,
    // The recommendation is an account with positive evidence, never the first
    // zero-overlap account a broker filing happened to add. A tie recommends
    // nobody. A printed demat that matches nothing recommends Create, not the
    // nearest overlap.
    bestId: !tie && top && (top.identity || (!dematIdentity && top.hits > 0))
      ? top.id : "",
    attachId,
    identityId: top && top.identity && !tie ? top.id : "",
  };
}

const BROKER_TOKEN = {
  zerodha: /zerodha/i,
  motilal: /motilal/i,
  icici: /icici/i,
  digifinn: /digifinn/i,
};

/**
 * The distinct ISINs a payout report names, in file order.
 * @param {Array<object>} groups
 * @returns {Array<string>}
 */
export function payoutFileIsins(groups = []) {
  const seen = new Set();
  const out = [];
  for (const group of groups || []) {
    const isin = upper(group?.isin);
    if (!ISIN_RE.test(isin) || seen.has(isin)) continue;
    seen.add(isin);
    out.push(isin);
  }
  return out;
}

/**
 * The account a payout report belongs to, from its ISINs alone.
 *
 * A payout export prints no demat, PAN or client code, so its ISINs are the
 * only evidence. Only a custody demat can receive it: a fund folio has no bond
 * position, and a cost-only bond record is bookkeeping, not custody.
 *
 * An account is plausible when it holds at least `ACCOUNT_OVERLAP_BAR` of the
 * file's distinct ISINs. Exactly one plausible account attaches. Two or more
 * ask, because ISINs cannot tell a demat that holds every bond from a second
 * demat that holds the same bonds plus more; the page recommends the largest
 * overlap and the person chooses. No plausible account is unplaced, never an
 * attachment. A live bond row is one with a positive or unknown quantity.
 *
 * @param {{groups?: Array<object>, accounts?: Array<object>}} input
 * @returns {{matches: Array<object>, total: number, isins: Array<string>,
 *   plausible: Array<object>, attachId: string, bestId: string, tie: boolean}}
 */
export function matchPayoutAccount({ groups = [], accounts = [] } = {}) {
  const isins = payoutFileIsins(groups);
  const matches = [];
  for (const raw of accounts || []) {
    if (!isDepositoryAccount(raw) || isFolioAccount(raw)) continue;
    const held = new Set();
    for (const row of raw?.holdings || []) {
      const isin = rowIsin(row);
      const category = String(row?.category || "").toLowerCase();
      if (!isin || (category && category !== "bond")) continue;
      const quantity = row?.quantity;
      if (!(quantity === null || quantity === undefined || Number(quantity) > 0)) continue;
      held.add(isin);
    }
    const hits = isins.filter((isin) => held.has(isin)).length;
    if (!hits) continue;
    const id = boId(raw?.bo_id || raw?.number || "");
    matches.push({
      id: String(raw?.id || ""), label: text(raw?.label || raw?.bank || raw?.id || "Demat"),
      identity: false, identityKind: "", identityFill: false, amcMatch: false,
      hits, isinHits: hits, bondHits: 0, basis: "isin", of: isins.length,
      isins: [...held], brokerOnly: false,
      boId: id.kind === "bo" ? id.boId : "",
      clientId: upper(raw?.client_id || ""), ucid: upper(raw?.ucid || ""),
      account: raw,
    });
  }
  matches.sort((a, b) => b.hits - a.hits || a.label.localeCompare(b.label));
  const plausible = matches.filter((match) =>
    match.of > 0 && match.hits / match.of >= ACCOUNT_OVERLAP_BAR);
  return {
    matches, total: isins.length, isins, plausible,
    attachId: plausible.length === 1 ? plausible[0].id : "",
    bestId: (plausible[0] || matches[0])?.id || "",
    tie: plausible.length > 1,
  };
}

/**
 * Every depository account already filed under a broker, whether or not the
 * report can prove it is the same one. A report with no identity match and no
 * ISIN overlap must attach to one of these instead of creating a second
 * account for the same broker.
 * @param {string} family broker family from IMPORT_KINDS
 * @param {Array<object>} accounts raw accounts from the store
 * @returns {Array<object>} the same shape normalizeAccount() returns
 */
export function brokerDematAccounts(family, accounts = []) {
  const token = BROKER_TOKEN[String(family || "")];
  if (!token) return [];
  return (accounts || []).filter((raw) => {
    if (!isDepositoryAccount(raw)) return false;
    const meta = safeMeta(raw);
    return token.test([raw.label, raw.bank, meta.dp, meta.broker_source]
      .filter(Boolean).join(" "));
  }).map((raw) => normalizeAccount(raw, raw?.holdings || []));
}

/** The key an account was identified by, from the fields already on it. */
function storedIdentityValue(account, source, meta) {
  if (source === "cas") {
    const raw = account?.bo_id || account?.number || meta.bo_id || meta.boId
      || meta.demat || "";
    return boId(raw).boId || upper(raw);
  }
  // A broker stores its own key under the family's field. Legacy accounts may
  // carry one without a family, so fall back to whichever key is present.
  return upper(meta.ucid || meta.clientKey || meta.client_id || meta.demat
    || account?.ucid || account?.clientKey || account?.client_id || "");
}

/** The dates the fields on one account were last written, and by what. */
export function accountFieldState(account, holdings = []) {
  const meta = safeMeta(account);
  const rowDates = (holdings || []).map((row) => parseDate(row.as_of || "")).filter(Boolean).sort();
  const storedSnapshotAsOf = parseDate(meta.holdings_as_of || "") || rowDates[rowDates.length - 1] || "";
  const storedSnapshotSource = meta.holdings_source || (storedSnapshotAsOf ? "report" : "");
  // A DigiFinn-only account is a buy-only estimate, not a custody statement.
  // Its row dates and the value dates a person edits in are not proof of what
  // the demat held, so they cannot date a snapshot. A real report replaces the
  // estimate whatever its date.
  const storedSource = String(meta.holdings_source || "");
  // A record written before this rule may still say DigiFinn held the account.
  // It is the same buy-only estimate, so it is read the same way.
  const provisional = storedSource === "digifinn"
    || ((meta.holdings_provisional === "1" || meta.holdings_provisional === true)
      && !storedSource);
  const snapshotAsOf = provisional ? "" : storedSnapshotAsOf;
  const snapshotSource = provisional ? "" : storedSnapshotSource;
  const identitySource = meta.identity_source || (snapshotSource === "cas" ? "cas" : "");
  const identityAsOf = parseDate(meta.identity_as_of || "")
    || (identitySource === "cas" ? snapshotAsOf : "");
  return {
    identity: { source: identitySource, asOf: identityAsOf,
      value: storedIdentityValue(account, identitySource, meta) },
    snapshot: { source: snapshotSource, asOf: snapshotAsOf },
    flow: { source: String(meta.flow_source || ""),
      asOf: parseDate(meta.flow_as_of || "") },
    provisional,
    cost: {
      source: meta.cost_source || meta.broker_source || "",
      asOf: parseDate(meta.cost_as_of || ""),
      manual: meta.cost_manual === "1" || meta.cost_manual === true,
    },
    manualAsOf: parseDate(meta.manual_as_of || ""),
  };
}

// A stored holding row has no maturity column: a bond's date is in its label.
// Read the explicit field first, then derive it only for a bond so a stray date
// in a fund or share name cannot mark that row matured.
function holdingMaturity(row) {
  return bondMaturity(row).maturity;
}

// What each row is to the account right now: a current position, a matured lot
// still owed, or sold history. One rule for the status line and the gap list, so
// a card cannot count a holding it calls missing.
function holdingPositions(rows, today) {
  return (rows || []).map((row) => {
    const quantity = asNumber(row?.quantity);
    const disposed = isDisposed(row);
    const maturity = holdingMaturity(row);
    const matured = !disposed && !!(maturity && maturity < today);
    return { row, matured, disposed,
      active: !disposed && !matured && quantity !== null && quantity > 0 };
  });
}

/**
 * One account's status line: the label, the active holding count and the
 * newest statement dates. Pure, so the page can render it and a test can read
 * it without a DOM; the caller supplies the date formatter it already uses.
 *
 * A matured bond or a zero-quantity history row is not a current position. It
 * is counted separately and named in `countText` so a portfolio does not brag
 * about holdings it no longer has.
 */
export function importAccountSummary(account, holdings = [],
  formatDate = (value) => String(value || ""),
  today = todayIso()) {
  const meta = safeMeta(account);
  const rows = holdings || [];
  const state = accountFieldState(account, rows);
  // Broker-only means a stored file named the account, not that a row carries a
  // date: a row date alone falls back to "report", and an account typed by hand
  // must not inherit that name.
  const brokerOnly = meta.broker_only === "1" || meta.broker_only === true
    || (!state.identity.source && !!text(meta.holdings_source));
  const brokerAsOf = state.cost.asOf || isoDay(meta.broker_as_of)
    || (state.identity.source && state.identity.source !== "cas" ? state.identity.asOf : "");
  const casAsOf = state.identity.source === "cas" ? state.identity.asOf : "";
  const positions = holdingPositions(rows, today);
  const count = positions.filter((position) => position.active).length;
  const matured = positions.filter((position) => position.matured).length;
  // "No holdings yet" means the account has no rows at all. An account holding
  // only history has positions, just none of them current.
  let label = count > 0 ? "Holdings" : rows.length ? "No current holdings" : "No holdings yet";
  let kind = "";
  // A buy-only estimate is a position the person can work in, but no custody
  // statement has confirmed it. Say so before the broker-only wording.
  if (state.provisional) { label = "Buy-only estimate"; kind = "warn"; }
  else if (brokerOnly) { label = "Broker-only"; kind = "warn"; }
  else if (casAsOf) { label = "CAS verified"; kind = "good"; }
  if (!state.provisional && brokerAsOf && casAsOf && brokerAsOf > casAsOf) {
    label = "Newer broker data"; kind = "warn";
  }
  const countText = [count > 0 ? `${count} holding${count === 1 ? "" : "s"}` : "",
    matured > 0 ? `${matured} matured` : ""].filter(Boolean).join(" · ");
  return { label, kind, brokerOnly, provisional: state.provisional,
    brokerAsOf, casAsOf, count, matured, countText,
    dates: [casAsOf ? `CAS ${formatDate(casAsOf)}` : "",
      brokerAsOf ? `Broker ${formatDate(brokerAsOf)}` : ""].filter(Boolean).join(" · ") };
}

/**
 * Which reports a person can fetch, when to fetch it and what it adds. Copy,
 * not state: the card renders it behind one closed disclosure so the guide is
 * on demand and never a paragraph above the accounts.
 */
export const IMPORT_REPORT_GUIDE = {
  sources: [
    { source: "CAS, CDSL or NSDL", when: "After month end",
      adds: "names every demat, the quantities in it and the account number" },
    { source: "Broker holdings report", when: "Whenever it arrives",
      adds: "fills cost, purchase dates and bond terms" },
    { source: "Transaction statement", when: "Only when a sale needs proving",
      adds: "gives the sale date and price, so the realised cost is right" },
  ],
  note: "Nothing updates on its own: month-end quantities, daily prices and terms "
    + "where a source exists, on your schedule.",
};

/**
 * What one account is missing, as plain sentences, from provenance already
 * stored. There is no score and no new field: a line appears only when the
 * ledger can name the absent or stale fact, and a line disappears as soon as a
 * file fills it. A typed account has no report to fetch, so its lines say what
 * could be added instead of reading like breakage.
 *
 * Two absences are deliberately not lines here. A month with no new statement
 * is not a gap: a long-held bond's quantities do not change, and the meta line
 * already dates the snapshot. A row whose `source` is empty is not a gap either,
 * because cas-apply writes every CAS row that way; the account-level
 * `holdings_source` is the same fact, and the status pill already says
 * "Broker-only" when no depository statement has named the account.
 */
export function importAccountGaps(account, holdings = [],
  formatDate = (value) => String(value || ""),
  today = todayIso(), options = {}) {
  const rows = holdings || [];
  const accounts = Array.isArray(options.accounts) ? options.accounts : [];
  const formatMoney = typeof options.formatMoney === "function" ? options.formatMoney
    : (paise) => `₹${(Number(paise || 0) / 100).toLocaleString("en-IN",
      { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const meta = safeMeta(account);
  const state = accountFieldState(account, rows);
  // Nothing on this account names a file, so a file is not what it is missing.
  // Read the stored meta, not the derived state: a row date alone falls back to
  // "report", and a typed account must not inherit that name. A row can carry
  // the source too: cas-apply leaves the row's own `source` empty and stamps
  // `value_source` instead, which is still a statement naming the account.
  // Manual and BSE are values, not files: a hand-entered or fetched price does
  // not turn a typed account into one a broker report can fill.
  const filed = rows.some((row) => {
    const valueSource = text(row?.valueSource ?? row?.value_source).toLowerCase();
    if (valueSource && valueSource !== "manual" && valueSource !== "bse") return true;
    const source = text(row?.source).toLowerCase();
    return !!source && source !== "manual" && source !== "bse";
  });
  const manual = !filed && !text(meta.holdings_source) && !text(meta.identity_source)
    && !text(meta.cost_source || meta.broker_source);
  const live = holdingPositions(rows, today)
    .filter((position) => position.active).map((position) => position.row);
  if (!live.length) return { manual, gaps: [] };
  const gaps = [];
  if (state.provisional) {
    gaps.push({ kind: "custody",
      text: "Buy-only estimate: no custody statement has confirmed these holdings" });
  }
  const missing = live.map((row) => bondInputsMissing(row));
  const uncosted = missing.filter((input) => input.noCost).length;
  const plural = (count) => (count === 1 ? "" : "s");
  if (uncosted) {
    gaps.push({ kind: "cost", text: manual
      ? `Could add cost for ${uncosted} holding${plural(uncosted)}`
      : `No cost on ${uncosted} holding${plural(uncosted)}` });
  }
  if (!manual && state.cost.asOf && state.snapshot.asOf
    && state.cost.asOf < state.snapshot.asOf) {
    gaps.push({ kind: "cost-older", text: `Cost from ${formatDate(state.cost.asOf)}, `
      + `older than the ${formatDate(state.snapshot.asOf)} holdings` });
  }
  const termless = missing.filter((input) => input.noTerms).length;
  if (termless) {
    gaps.push({ kind: "terms", text: manual
      ? `Could add the missing coupon or maturity for ${termless} bond${plural(termless)}`
      : `A coupon or maturity is missing on ${termless} bond${plural(termless)}` });
  }
  // A fund row belongs to its folio, never to the demat that also printed it.
  // An older import wrote both, so the demat page shows the same position twice
  // in net worth. Name both amounts and leave the deletion to the person.
  const duplicates = duplicateFundPositions(account, rows, accounts);
  if (duplicates.length) {
    const here = duplicates.reduce((total, item) => total + item.dematPaise, 0);
    const there = duplicates.reduce((total, item) => total + item.folioPaise, 0);
    const labels = [...new Set(duplicates.map((item) => item.folioLabel))];
    const count = duplicates.reduce((total, item) => total + item.count, 0);
    gaps.push({ kind: "duplicate-fund",
      text: `This demat also holds ${count} fund row${plural(count)} already in `
        + `${labels.join(", ")}: ${formatMoney(here)} here and ${formatMoney(there)} `
        + "in the folio. Remove the demat copy so the position is counted once." });
  }
  return { manual, gaps };
}

/**
 * The page-level sentence above a bond book: how many live bond lots a dealer
 * report can fill, and with which fields. Lots, not gaps: one lot missing both
 * is one bond, not two. Only an import account gets a banner; a typed demat
 * still is one, a cost-only record is not. Returns null when no live bond lot
 * has a fillable gap.
 *
 * @param {object} account
 * @param {Array<object>} holdings
 * @param {string} [today]
 * @returns {{count: number, needs: string, text: string}|null}
 */
export function bondGapBanner(account, holdings = [],
  today = todayIso()) {
  if (!isImportAccount(account)) return null;
  const liveBonds = holdingPositions(holdings || [], today)
    .filter((position) => position.active
      && String(position.row?.category || "").trim().toLowerCase() === "bond")
    .map((position) => position.row);
  const missing = liveBonds.map((row) => bondInputsMissing(row))
    .filter((input) => input.noCost || input.noTerms);
  if (!missing.length) return null;
  const both = missing.filter((input) => input.noCost && input.noTerms).length;
  const cost = missing.filter((input) => input.noCost).length;
  const terms = missing.filter((input) => input.noTerms).length;
  const needs = both === missing.length ? "cost and terms"
    : cost && terms ? "cost or terms" : cost ? "cost" : "terms";
  const count = missing.length;
  return {
    count, needs,
    text: `${count} bond${count === 1 ? "" : "s"} ${count === 1 ? "needs" : "need"} `
      + `${needs} — import a dealer report`,
  };
}

/**
 * Where a bond book's Import action may lead. A demat opens the dealer report
 * import, because the demat statement already supplied quantity and value; a
 * bond portfolio uses the generic Import page. A cost-only record receives no
 * target at all, so its banner and card carry no dead link. The gate is the
 * same isImportAccount() the import page uses.
 *
 * @param {object} account
 * @param {string} [assetId]
 * @returns {{importable: boolean, importTarget: string, importVia: "broker"|"page"}}
 */
export function bondImportOf(account, assetId = "") {
  const importable = isImportAccount(account);
  return {
    importable,
    importTarget: importable ? String(assetId || "") : "",
    importVia: categoryOf(account) === "demat" ? "broker" : "page",
  };
}

/**
 * The primary action's label for one plan card. A plan that changes one holding
 * is the common case for a single bond account, so a count of one never prints
 * as "1 holdings". A plan whose only change is a cost basis on a recorded
 * disposal says that, instead of counting a holding it does not hold.
 * Pure, so the copy is testable without a DOM.
 */
export function importPlanPrimary({ family = "", identityOnly = false, planned = 0,
  sales = 0, create = false, createAccounts = 0, soldCost = 0,
  attachIdentity = false, categories = [], recordOnly = false,
  recordCount = 1 } = {}) {
  if (recordOnly) {
    return Number(recordCount) > 1 ? "Record these cost files" : "Record this cost file";
  }
  if (family === "cas") {
    if (identityOnly) return "Attach identity and fill empty values";
    const creates = Number(createAccounts) || 0;
    if (creates) {
      const account = creates === 1 ? "the account" : `${creates} accounts`;
      const work = planned
        ? `import ${planned} ${planned === 1 ? "holding" : "holdings"}`
        : sales ? `record ${sales} sale${sales === 1 ? "" : "s"}` : "import";
      return `Create ${account} and ${work}`;
    }
    if (planned) return `Import ${planned} ${planned === 1 ? "holding" : "holdings"}`;
    if (sales) return `Record ${sales} sale${sales === 1 ? "" : "s"}`;
    return "Attach identity";
  }
  const kinds = new Set((categories || []).map((value) => String(value || "").toLowerCase())
    .filter(Boolean));
  const hasFunds = kinds.has("mf");
  const mixed = hasFunds && kinds.size > 1;
  const noun = family === "zerodha"
    ? (mixed ? (planned === 1 ? "holding" : "holdings")
      : hasFunds ? (planned === 1 ? "fund" : "funds")
        : (planned === 1 ? "equity" : "equities"))
    : (planned === 1 ? "holding" : "holdings");
  if (!planned && soldCost) {
    return soldCost === 1 ? "Record the sold cost basis"
      : `Record the sold cost basis on ${soldCost} disposals`;
  }
  if (!planned && attachIdentity && !create) return "Attach the account identity";
  if (!planned && !create) return "Nothing to change";
  return `${create ? "Create account and import " : "Import "}${planned} ${noun}`;
}

/**
 * What a card says when its plan would write nothing. A tradebook alone is the
 * common case: it can only fill a purchase date on a holding another file
 * names, so the next step is that file, never an account to create.
 * @param {{hasBase?: boolean, tradebook?: boolean}} input
 * @returns {{reason: string, next: string}}
 */
export function importNoWorkCopy({ hasBase = true, tradebook = false } = {}) {
  if (hasBase) {
    return {
      reason: "Nothing to import yet — every fact in this file is already on file.",
      next: "",
    };
  }
  if (tradebook) {
    return {
      reason: "Nothing to import yet — this tradebook only fills dates on holdings that are not on file.",
      next: "Import the holdings report first.",
    };
  }
  return {
    reason: "Nothing to import yet — this report only adds detail to a holdings report that is not on file.",
    next: "Import the holdings report first.",
  };
}

// --- the merge plan ---------------------------------------------------------

function normalizeHolding(row) {
  const explicitMaturity = parseDate(row.maturity || row.maturity_date || "");
  const terms = bondMaturity(row);
  return {
    ...row,
    isin: rowIsin(row),
    label: text(row.label || row.security_name || ""),
    category: String(row.category || "").toLowerCase(),
    quantity: asNumber(row.quantity),
    valuePaise: asMoney(row.valuePaise ?? row.value_paise),
    costPaise: asMoney(row.costPaise ?? row.cost_paise),
    facePaise: asMoney(row.facePaise ?? row.face_paise),
    purchaseDate: parseDate(row.purchaseDate ?? row.purchase_date ?? ""),
    asOf: parseDate(row.asOf ?? row.as_of ?? ""),
    adoptedAt: parseDate(row.adoptedAt ?? row.adopted_at ?? ""),
    source: String(row.source || ""),
    valueSource: String(row.valueSource ?? row.value_source ?? ""),
    couponPct: asNumber(row.couponPct || row.coupon_pct),
    couponSource: text(row.couponSource || row.coupon_source),
    couponAsOf: parseDate(row.couponAsOf || row.coupon_as_of || ""),
    frequency: text(row.frequency),
    // The stored maturity is a fact; the label is a fallback. Keep which one
    // this row used, so a report's term is not mistaken for a name guess.
    maturity: explicitMaturity || terms.maturity,
    maturitySource: text(row.maturitySource || row.maturity_source)
      || (explicitMaturity ? "" : (terms.maturity ? "label" : "")),
    maturityAsOf: parseDate(row.maturityAsOf || row.maturity_as_of || ""),
    faceSource: text(row.faceSource || row.face_source),
    faceAsOf: parseDate(row.faceAsOf || row.face_as_of || ""),
    interestDate: parseDate(row.interestDate ?? row.interest_date ?? ""),
    payoutPaise: asMoney(row.payoutPaise ?? row.payout_paise),
    futureInterestPaise: asMoney(row.futureInterestPaise ?? row.future_interest_paise),
    futurePrincipalPaise: asMoney(row.futurePrincipalPaise ?? row.future_principal_paise),
    issuer: text(row.issuer),
    yieldPct: asNumber(row.yieldPct ?? row.yield_pct),
  };
}

function normalizeIncoming(row) {
  const out = normalizeHolding(row);
  out.isin = rowIsin(row);
  out.maturity = bondMaturity(out).maturity;
  return out;
}

function moneyDifferent(a, b) {
  if (a === null && b === null) return false;
  if (a === null || b === null) return true;
  return Math.abs(Number(a) - Number(b)) > 1;
}

// A bond quantity is whole units. The one-paise slack that keeps money
// rounding quiet must never swallow a one-unit holding difference.
function quantityDifferent(a, b) {
  if (a === null || a === undefined || b === null || b === undefined) {
    return (a ?? null) !== (b ?? null);
  }
  return Math.abs(Number(a) - Number(b)) > 1e-9;
}

function fieldChange(group, field, from, to, source, asOf, extra = {}) {
  return { group, field, from, to, source, asOf, requiresConfirm: false, ...extra };
}

function fieldsWouldChange(oldRow, nextRow, keys) {
  return keys.filter((key) => {
    const a = oldRow[key], b = nextRow[key];
    if (key === "quantity") return quantityDifferent(a, b);
    if (typeof a === "number" || typeof b === "number") return moneyDifferent(a, b);
    return String(a ?? "") !== String(b ?? "");
  });
}

function snapshotDecision({ relation, incomingState, existing }) {
  if (incomingState === "invalid") return { take: false, flag: "invalid-date" };
  if (incomingState === "future") return { take: false, flag: "future-date", requiresConfirm: true };
  if (incomingState === "undated") {
    return existing?.asOf ? { take: false, fillEmpty: true, flag: "undated" }
      : { take: true, fillEmpty: true, flag: "undated" };
  }
  if (!existing?.asOf) return { take: true };
  if (relation === "newer") return { take: true };
  if (relation === "same") return { take: false, ask: true };
  return { take: false, fillEmpty: true };
}

/**
 * Whether a report that names a security with a recorded disposal describes the
 * units the sale accounts for, or units acquired after it.
 *
 * The quantity alone cannot answer this: a full sale of ten units and a
 * re-purchase of ten units look identical. The report's own acquisition date
 * can, so a purchase dated after the sale is a new holding. With no such date,
 * the sale is the only evidence the app has, and a report that names exactly
 * the units on file is read as the position that was sold: a report must not
 * resurrect a holding it never dates. A quantity the sale does not account for
 * stays a question and is never absorbed into the disposal.
 * @param {{quantity?: number|null, purchaseDate?: string, disposed?: object,
 *   live?: number}} input
 * @returns {{kind: "recovery"|"new-position"|"unexplained", reason: string,
 *   reported: number|null, soldOn: string, acquiredOn: string}}
 */
export function soldReportVerdict({ quantity = null, purchaseDate = "",
  disposed = null, live = 0 } = {}) {
  const reported = asNumber(quantity);
  const sold = asNumber(disposed?.disposed_quantity) ?? 0;
  const held = asNumber(live) ?? 0;
  const soldOn = isoDay(disposed?.disposed_at);
  const acquiredOn = parseDate(purchaseDate) || "";
  const out = { reported, soldOn, acquiredOn };
  if (acquiredOn && soldOn && acquiredOn > soldOn) {
    return { ...out, kind: "new-position",
      reason: `the report dates the purchase on ${acquiredOn}, after the sale on ${soldOn}` };
  }
  if (reported === null) {
    return { ...out, kind: "unexplained", reason: "the report names no quantity" };
  }
  if (Math.abs(reported - (sold + held)) <= 1e-9) {
    return { ...out, kind: "recovery",
      reason: `the report names the ${reported} units the sale on ${soldOn} accounts for` };
  }
  return { ...out, kind: "unexplained",
    reason: `the report shows ${reported} units; the sale and the live row `
      + `account for ${sold + held}` };
}

/**
 * What part of a report's total cost belongs to the units a disposal accounts
 * for. The report's cost covers exactly the units it names, so its own unit
 * price is applied to the sold units; nothing is averaged and nothing is
 * extrapolated past the units the report names. When the report names every
 * unit on file, the rest is the live rows' share; otherwise the live share is
 * not invented and stays null. Returns null when the report cannot price the
 * sale at all.
 * @param {{totalPaise?: number|null, reported?: number|null,
 *   disposed?: number, live?: number}} input
 * @returns {{disposedPaise: number, livePaise: number|null, totalPaise: number,
 *   units: number, sold: number, clean: boolean}|null}
 */
export function soldCostAttribution({ totalPaise = null, reported = null,
  disposed = 0, live = 0 } = {}) {
  const total = asMoney(totalPaise);
  const units = asNumber(reported);
  const sold = asNumber(disposed);
  const held = asNumber(live) ?? 0;
  if (total === null || total <= 0) return null;
  if (units === null || units <= 0) return null;
  if (sold === null || sold <= 0) return null;
  if (sold > units + 1e-9) return null;
  const disposedPaise = sold >= units - 1e-9 ? total : Math.round(total * sold / units);
  const clean = Math.abs(held + sold - units) <= 1e-9;
  return { disposedPaise, livePaise: clean ? total - disposedPaise : null,
    totalPaise: total, units, sold, clean };
}

/**
 * Whether a plan will write anything. A pending ask counts: accepting it is the
 * decision that releases its field change, and an unaccepted ask blocks the
 * plan before any writer runs. Reading the receipt's plan, not the receipt's
 * plan's plan, is the whole point of this function.
 * @param {object} plan a planMerge result or a receipt carrying one
 * @returns {boolean}
 */
export function planHasWork(plan) {
  const summary = (plan?.plan || plan)?.summary || {};
  return (summary.added || 0) + (summary.updated || 0) + (summary.history || 0)
    + (summary.ask || 0) > 0;
}

// Money in a warning is a number a person compares with another number, so it
// carries the grouping the rest of the app uses and never raw paise.
const moneyText = (paise) => (Number(paise) / 100)
  .toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/**
 * What one report's cost does to one recorded disposal. An empty basis is
 * filled from the report's own unit price; a recorded basis is never rewritten
 * by a report that disagrees with it, and the difference is named. When the
 * report cannot price the units the sale accounts for, nothing is guessed: the
 * basis stays unknown and the card says so.
 * @param {{sold: object, row: object, live?: number, source?: string}} input
 * @returns {{attribution: object|null, stored: number|null,
 *   disposalPaise: number|null, livePaise: number|null, differs: boolean,
 *   flags: Array<string>, warnings: Array<string>, reason: string}}
 */
function soldCostFor({ sold, row, live = 0, source = "" } = {}) {
  const label = source || "the report";
  const disposed = asNumber(sold?.disposed_quantity) ?? 0;
  const soldOn = isoDay(sold?.disposed_at);
  const attribution = soldCostAttribution({ totalPaise: row.costPaise,
    reported: row.quantity, disposed, live });
  const stored = asMoney(sold?.disposed_cost_paise);
  const out = { attribution: null, stored, disposalPaise: null, livePaise: null,
    differs: false, flags: [], warnings: [], reason: "" };
  if (attribution === null) {
    out.flags.push("sold-cost-unknown");
    out.warnings.push(asMoney(row.costPaise) === null
      ? `${row.isin}: ${label} carries no cost for the ${disposed} units the sale `
        + "accounts for; the cost basis is still unknown."
      : `${row.isin}: ${label} shows ${row.quantity} units, but the sale accounts for `
        + `${disposed}; the report cannot price them. The cost basis is still unknown.`);
    return out;
  }
  out.attribution = attribution;
  out.differs = stored !== null && Math.abs(stored - attribution.disposedPaise) > 1;
  if (out.differs) {
    out.flags.push("sold-cost-differs");
    out.warnings.push(`${row.isin}: the recorded sale already carries `
      + `${moneyText(stored)}; ${label} prices the same units at `
      + `${moneyText(attribution.disposedPaise)}. The recorded cost is kept.`);
  }
  out.disposalPaise = stored === null ? attribution.disposedPaise : null;
  out.livePaise = attribution.livePaise;
  out.reason = `the CAS records ${disposed} units sold on ${soldOn}; the sale stays and `
    + "this report fills its cost basis";
  return out;
}

const maxDay = (...days) => days
  .map((day) => isoDay(day)).filter(Boolean).sort().pop() || "";
const minDay = (...days) => days
  .map((day) => isoDay(day)).filter(Boolean).sort()[0] || "";

/** The identity a file carries, compared with the one on the account. */
function identityChangeFor(incoming, existing = {}) {
  const identity = incoming?.identity;
  if (!identity?.value) return null;
  const current = existing.identity || {};
  const from = String(current.value || "");
  const to = String(identity.value || "");
  // The stored key is the evidence. An unchanged key is not an alias, even
  // when the family's spelling of it differs in case or spacing.
  const same = upper(from) === upper(to);
  if (!current.source) return { action: "attach", value: identity.value, kind: identity.kind };
  if (incoming.kind === "cas" && current.source !== "cas") {
    return { action: "replace", from, value: identity.value, kind: identity.kind };
  }
  if (incoming.kind === "cas" && current.source === "cas" && !same) {
    return { action: "replace", from, value: identity.value, kind: identity.kind };
  }
  if (current.source !== "cas" && incoming.kind !== "cas" && !same) {
    return { action: "alias", from, value: identity.value, kind: identity.kind };
  }
  return null;
}

// A trade's sign is its direction. DigiFinn prints BUY or SELL in a word; a
// caller that already signed the quantity keeps that sign.
function signedTradeQuantity(trade) {
  const quantity = asNumber(trade?.quantity);
  if (quantity === null) return null;
  const type = String(trade?.type || "").trim().toLowerCase();
  if (!type) return quantity;
  if (/sell|sale|redemption|switch\s*out|transfer\s*out/.test(type)) return -Math.abs(quantity);
  if (/buy|purchase|switch\s*in|transfer\s*in/.test(type)) return Math.abs(quantity);
  return quantity;
}

function tradeCostPaise(trade) {
  const total = asMoney(trade?.costPaise ?? trade?.cost_paise
    ?? trade?.valuePaise ?? trade?.value_paise);
  if (total !== null) return total;
  const price = asMoney(trade?.pricePaise ?? trade?.price_paise);
  const quantity = Math.abs(asNumber(trade?.quantity) ?? 0);
  return price !== null && quantity ? Math.round(price * quantity) : null;
}

const FLOW_TERMS = ["couponPct", "maturity", "facePaise", "frequency", "yieldPct",
  "interestDate", "payoutPaise", "futureInterestPaise", "futurePrincipalPaise", "issuer"];
const hasFlowTerms = (row) => FLOW_TERMS.some((field) =>
  row?.[field] !== null && row?.[field] !== undefined && row?.[field] !== "");

/**
 * A flow report adds buys where they happened. It never states a position: a
 * lot dated after the position on file is a new buy, a lot dated on or before
 * it is already inside that position, and the account keeps the date and the
 * source of its custody statement. A buy with no position behind it seeds the
 * rows, still without claiming a custody date.
 *
 * A transaction report is the other half of the same flow. Its trades are
 * filtered from the later of the portfolio's own date and the position on
 * file, so a buy both files name is added once.
 */
function planFlow({ incoming, existing = {}, today = isoToday() } = {}) {
  const now = isoToday(today);
  const incomingState = snapshotAsOf(incoming?.asOf, { today: now });
  const sourceName = incoming?.label || incoming?.kind || "DigiFinn";
  const oldRows = (existing.holdings || []).map(normalizeHolding);
  const inRows = (incoming?.rows || []).map(normalizeIncoming)
    .filter((row) => row.isin || row.label);
  const tradeRows = (incoming?.trades || []).filter((trade) =>
    trade && (trade.isin || trade.label));
  // A custody date is the floor for a lot. A flow watermark and a portfolio
  // date are the floor for a trade, which is how the two DigiFinn files avoid
  // counting the same buy twice.
  const custodyAsOf = existing.snapshot?.source === "digifinn"
    ? "" : isoDay(existing.snapshot?.asOf);
  const appliedAsOf = maxDay(existing.flow?.asOf, custodyAsOf);
  const lotFloor = appliedAsOf;
  // A portfolio report's own date is the last date its buy list covers. A
  // transaction dated on or before it is already in that list. The investment
  // report states terms, not a buy boundary, so it contributes no date here.
  const portfolioAsOf = incoming?.portfolioAsOf !== undefined
    ? (parseDate(incoming.portfolioAsOf) || "")
    : (inRows.some((row) => row.quantity !== null) ? incomingState.date : "");
  const tradeFloor = maxDay(appliedAsOf, portfolioAsOf);
  const warnings = [];
  const oldByIsin = new Map();
  const oldByBond = new Map();
  const oldTaken = new Set();
  for (const row of oldRows) {
    if (row.disposed_at) continue;
    if (row.isin && !oldByIsin.has(row.isin)) oldByIsin.set(row.isin, row);
    const bond = bondRowKey(row);
    if (!bond) continue;
    const list = oldByBond.get(bond) || [];
    list.push(row);
    oldByBond.set(bond, list);
  }
  const pickOld = (row) => {
    if (row.isin) {
      const exact = oldByIsin.get(row.isin);
      if (exact && !oldTaken.has(exact)) {
        oldTaken.add(exact);
        return { old: exact, ambiguous: 0 };
      }
    }
    const bond = bondRowKey(row);
    if (!bond) return { old: null, ambiguous: 0 };
    let candidates = (oldByBond.get(bond) || []).filter((old) => !oldTaken.has(old));
    // An ISIN row only upgrades a row that has no ISIN. Two stores that both
    // name an ISIN are two facts, never one.
    if (row.isin) candidates = candidates.filter((old) => !old.isin);
    if (candidates.length > 1 && row.purchaseDate) {
      const sameDate = candidates.filter((old) => old.purchaseDate === row.purchaseDate);
      if (sameDate.length === 1) candidates = sameDate;
    }
    if (candidates.length > 1 && row.costPaise !== null) {
      const sameCost = candidates.filter((old) => old.costPaise !== null
        && !moneyDifferent(old.costPaise, row.costPaise));
      if (sameCost.length === 1) candidates = sameCost;
    }
    if (candidates.length === 1) {
      oldTaken.add(candidates[0]);
      return { old: candidates[0], ambiguous: 0 };
    }
    return { old: null, ambiguous: candidates.length };
  };
  const flowByKey = new Map();
  const itemFor = (row) => {
    const bond = bondRowKey(row);
    const key = row.isin ? `i:${row.isin}` : bond ? `b:${bond}` : "";
    if (!key) return null;
    if (flowByKey.has(key)) return flowByKey.get(key);
    const match = pickOld(row);
    if (match.ambiguous > 1) {
      warnings.push(`${row.label || row.isin}: ${match.ambiguous} stored rows share this `
        + "bond's name, so the app did not merge them.");
    }
    const item = {
      key, old: match.old, ambiguous: match.ambiguous,
      quantity: match.old ? match.old.quantity : null,
      costPaise: match.old ? match.old.costPaise : null,
      purchaseDate: match.old ? match.old.purchaseDate : "",
      template: null, terms: [], appliedQuantity: 0, dates: [],
    };
    flowByKey.set(key, item);
    return item;
  };
  let skipped = 0;
  let undatedSkipped = 0;
  for (const row of inRows) {
    const item = itemFor(row);
    if (!item) { skipped += 1; continue; }
    if (!item.template) item.template = row;
    item.terms.push(row);
    if (row.quantity === null) {
      if (item.costPaise === null && row.costPaise !== null) item.costPaise = row.costPaise;
      continue;
    }
    const quantity = Number(row.quantity);
    if (!Number.isFinite(quantity) || quantity === 0) { skipped += 1; continue; }
    const date = row.purchaseDate || incomingState.date || "";
    const applies = !lotFloor || !date || date > lotFloor;
    if (!applies) {
      // The position on file already includes this lot. Its cost may still be
      // missing, and the unit count is not touched.
      if (item.costPaise === null && row.costPaise !== null) item.costPaise = row.costPaise;
      if (!date) undatedSkipped += 1;
      skipped += 1;
      continue;
    }
    if (quantity > 0) {
      if (item.quantity === null) {
        // A cost-only row from the Investment Report already carries this
        // buy's money. The portfolio adds the units, not the cost again.
        item.quantity = quantity;
        if (item.costPaise === null) item.costPaise = row.costPaise;
      } else {
        item.quantity += quantity;
        if (row.costPaise !== null) item.costPaise = (item.costPaise ?? 0) + row.costPaise;
      }
      item.appliedQuantity += quantity;
    } else {
      const held = item.quantity ?? 0;
      const sold = Math.min(Math.abs(quantity), held);
      if (sold <= 0) { skipped += 1; continue; }
      item.quantity = held - sold;
      item.appliedQuantity -= sold;
    }
    if (date) item.dates.push(date);
    item.purchaseDate = minDay(item.purchaseDate, date, row.purchaseDate);
  }
  for (const trade of tradeRows) {
    const quantity = signedTradeQuantity(trade);
    if (quantity === null || quantity === 0) { skipped += 1; continue; }
    const date = parseDate(trade.date) || "";
    if (!date) { skipped += 1; continue; }
    if (tradeFloor && date <= tradeFloor) { skipped += 1; continue; }
    const item = itemFor({
      isin: upper(trade.isin), label: trade.label || "",
      category: trade.category || "bond",
    });
    if (!item) { skipped += 1; continue; }
    if (!item.template) {
      item.template = { isin: upper(trade.isin), label: trade.label || upper(trade.isin),
        category: trade.category || "bond" };
    }
    if (quantity > 0) {
      const cost = tradeCostPaise(trade);
      if (item.quantity === null) {
        item.quantity = quantity;
        if (item.costPaise === null) item.costPaise = cost;
      } else {
        item.quantity += quantity;
        if (cost !== null) item.costPaise = (item.costPaise ?? 0) + cost;
      }
      item.appliedQuantity += quantity;
    } else {
      const held = item.quantity ?? 0;
      const sold = Math.min(Math.abs(quantity), held);
      if (sold <= 0) { skipped += 1; continue; }
      item.quantity = held - sold;
      item.appliedQuantity -= sold;
      // The units that left carry their share of the cost with them.
      if (held > 0 && item.costPaise !== null) {
        item.costPaise = Math.round(item.costPaise * item.quantity / held);
      }
    }
    item.dates.push(date);
    item.purchaseDate = minDay(item.purchaseDate, date);
  }

  const decisions = [];
  let added = 0, updated = 0, kept = 0;
  const fillTermForOld = (next, row, changes) => {
    const asOf = row.purchaseDate || incomingState.date || "";
    const put = (field, sourceField, asOfField, newValue, same) => {
      if (newValue === null || newValue === undefined || newValue === "") return;
      const oldValue = next[field];
      const hasOld = oldValue !== null && oldValue !== undefined && oldValue !== "";
      const equals = same ? same(oldValue, newValue)
        : String(oldValue ?? "") === String(newValue ?? "");
      if (equals) {
        // A report confirms a value the label only guessed. Its source moves up
        // without the value changing.
        if (hasOld && termSourceRank(next[sourceField]) === 1) {
          next[sourceField] = sourceName;
          next[asOfField] = asOf;
        }
        return;
      }
      if (hasOld && termSourceRank(next[sourceField]) !== 1) return;
      next[field] = newValue;
      next[sourceField] = sourceName;
      next[asOfField] = asOf;
      changes.push(fieldChange("cost", field, oldValue, newValue, sourceName, asOf));
    };
    put("couponPct", "couponSource", "couponAsOf", row.couponPct,
      (a, b) => Math.abs(Number(a) - Number(b)) < 1e-9);
    put("maturity", "maturitySource", "maturityAsOf", row.maturity,
      (a, b) => isoDay(a) === isoDay(b));
    put("facePaise", "faceSource", "faceAsOf", row.facePaise,
      (a, b) => !moneyDifferent(a, b));
    const putPlain = (field, newValue, same) => {
      const oldValue = next[field];
      if (newValue === null || newValue === undefined || newValue === "") return;
      if (oldValue !== null && oldValue !== undefined && oldValue !== "") return;
      if (same && same(oldValue, newValue)) return;
      next[field] = newValue;
      changes.push(fieldChange("cost", field, oldValue, newValue, sourceName, asOf));
    };
    putPlain("frequency", row.frequency);
    putPlain("yieldPct", row.yieldPct);
    putPlain("interestDate", row.interestDate);
    putPlain("payoutPaise", row.payoutPaise);
    putPlain("futureInterestPaise", row.futureInterestPaise);
    putPlain("futurePrincipalPaise", row.futurePrincipalPaise);
    putPlain("issuer", row.issuer);
    if (row.isin && !next.isin) next.isin = row.isin;
    if (row.label && !next.label) {
      const previousLabel = next.label;
      next.label = row.label;
      changes.push(fieldChange("label", "label", previousLabel, row.label,
        sourceName, asOf));
    }
  };
  const fillShared = (next, row) => {
    for (const field of ["couponPct", "maturity", "facePaise", "frequency", "yieldPct",
      "interestDate", "payoutPaise", "futureInterestPaise", "futurePrincipalPaise",
      "issuer", "purchaseDate"]) {
      const value = row[field];
      if (value === null || value === undefined || value === "") continue;
      if (next[field] === null || next[field] === undefined || next[field] === "") {
        next[field] = value;
      }
    }
    if (row.couponPct !== null) next.couponSource = next.couponSource || sourceName;
    if (row.maturity) next.maturitySource = next.maturitySource
      || (row.maturitySource === "label" ? "label" : sourceName);
  };
  for (const item of flowByKey.values()) {
    const template = item.template || item.old;
    if (!template) continue;
    if (!item.old) {
      if (item.quantity === null && item.costPaise === null && !hasFlowTerms(template)
        && !item.terms.some(hasFlowTerms)) {
        skipped += 1;
        continue;
      }
      const next = {
        ...template,
        quantity: item.quantity,
        costPaise: item.costPaise,
        purchaseDate: item.purchaseDate || template.purchaseDate || "",
        asOf: "",
        noSnapshotDate: true,
      };
      for (const row of item.terms) fillShared(next, row);
      added += 1;
      decisions.push({
        isin: next.isin || "", label: next.label || "", action: "add", existing: null,
        next, changes: [], flags: [
          ...(item.ambiguous > 1 ? ["ambiguous-name"] : []),
          ...(item.quantity !== null ? ["flow"] : []),
        ],
        reason: item.quantity !== null ? "a dated buy" : "cost and terms from DigiFinn",
      });
      continue;
    }
    const next = { ...item.old };
    // A row that never had a custody date must not borrow the report's date
    // when a later buy changes its units.
    if (!item.old.asOf) next.noSnapshotDate = true;
    const changes = [];
    if (item.quantity !== null && quantityDifferent(item.old.quantity, item.quantity)) {
      next.quantity = item.quantity;
      changes.push({
        ...fieldChange("snapshot", "quantity", item.old.quantity, item.quantity,
          sourceName, item.dates[item.dates.length - 1] || incomingState.date),
        flow: true,
      });
    }
    if (item.costPaise !== null && moneyDifferent(item.old.costPaise, item.costPaise)) {
      next.costPaise = item.costPaise;
      changes.push(fieldChange("cost", "cost", item.old.costPaise, item.costPaise,
        sourceName, item.purchaseDate || incomingState.date));
    }
    if (item.purchaseDate && !item.old.purchaseDate) {
      next.purchaseDate = item.purchaseDate;
      changes.push(fieldChange("cost", "purchase", item.old.purchaseDate,
        item.purchaseDate, sourceName, item.purchaseDate));
    }
    for (const row of item.terms) fillTermForOld(next, row, changes);
    if (changes.length) {
      updated += 1;
      decisions.push({
        isin: item.old.isin || next.isin || "", label: item.old.label || next.label || "",
        action: "update", existing: item.old, next, changes,
        flags: item.appliedQuantity ? ["flow"] : [],
        reason: item.appliedQuantity ? "a dated buy" : "DigiFinn cost and terms",
      });
    } else {
      kept += 1;
    }
  }
  if (undatedSkipped) {
    warnings.push(`${undatedSkipped} buy${undatedSkipped === 1 ? " had" : "s had"} no date `
      + `and the account already holds a dated position, so ${undatedSkipped === 1 ? "it was" : "they were"} not added.`);
  }
  if (incomingState.state === "invalid") {
    warnings.push("The report's date cannot be read. Dated data stays.");
  } else if (incomingState.state === "future") {
    warnings.push(`The report is dated ${incomingState.date}, in the future. Check it before importing.`);
  } else if (incomingState.state === "undated"
    && !inRows.some((row) => row.purchaseDate)
    && !tradeRows.some((trade) => parseDate(trade.date))) {
    warnings.push(inRows.some((row) => row.quantity !== null)
      ? "No date on the report: buys cannot be placed before a position on file."
      : "No date on the report: empty fields fill and cost records add.");
  }
  const flowAsOf = maxDay(...[...flowByKey.values()]
    .flatMap((item) => item.dates));
  return {
    incomingAsOf: incomingState.date, incomingDateState: incomingState.state,
    relation: "flow", identityOnly: false, sameDate: false,
    identityChange: identityChangeFor(incoming, existing),
    decisions, absent: [],
    summary: { added, updated, kept, ask: 0, flagged: 0, skipped,
      manualOnly: 0, history: 0 },
    warnings, flags: [], blocking: incomingState.state === "invalid"
      || incomingState.state === "future",
    flow: true, flowAsOf,
  };
}

/**
 * What one incoming holdings file does to one account, field group by field
 * group. The result is data, not a write: the page renders it and the apply
 * step follows it.
 */
export function planMerge({ incoming, existing = {}, today = isoToday() } = {}) {
  const now = isoToday(today);
  if (incoming?.kind === "digifinn" || incoming?.flow === true) {
    return planFlow({ incoming, existing, today: now });
  }
  const incomingState = snapshotAsOf(incoming?.asOf, { today: now });
  const oldRows = (existing.holdings || []).map(normalizeHolding);
  const inRows = (incoming?.rows || []).map(normalizeIncoming).filter((row) => row.isin || row.label);
  const oldByIsin = new Map();
  const oldByBond = new Map();
  const oldTaken = new Set();
  const soldByIsin = new Map();
  for (const row of oldRows) {
    // A disposal is history, not a holding the next report can revive. A report
    // that names it again is a re-purchase or a disagreement, and both are a
    // question rather than a silent overwrite of the recorded sale.
    if (row.disposed_at) {
      if (row.isin) {
        const prior = soldByIsin.get(row.isin);
        if (!prior || String(row.disposed_at) > String(prior.disposed_at)) {
          soldByIsin.set(row.isin, row);
        }
      }
      continue;
    }
    if (row.isin) oldByIsin.set(row.isin, row);
    const bond = bondRowKey(row);
    if (bond) {
      const list = oldByBond.get(bond) || [];
      list.push(row);
      oldByBond.set(bond, list);
    }
  }
  // A bond entered by hand can be held in more than one lot. A file carries one
  // row per ISIN, so it cannot say which lot its quantity belongs to. The writer
  // keeps manual rows it is not told to change, so collapsing them here would
  // lose a lot: both stay and the file's row is skipped.
  const manualLots = new Map();
  for (const row of oldRows) {
    if (row.disposed_at || row.source !== "manual" || !row.isin) continue;
    manualLots.set(row.isin, (manualLots.get(row.isin) || 0) + 1);
  }
  // The ISIN is the first identity. Before one exists, the bond name with its
  // coupon and maturity is; a match must be one-to-one, and two candidates are
  // a report the app cannot place, not a row to merge.
  const pickOld = (row) => {
    if (row.isin) {
      const exact = oldByIsin.get(row.isin);
      if (exact && !oldTaken.has(exact)) {
        oldTaken.add(exact);
        return { old: exact, ambiguous: 0 };
      }
    }
    const bond = bondRowKey(row);
    if (!bond) return { old: null, ambiguous: 0 };
    let candidates = (oldByBond.get(bond) || []).filter((old) => !oldTaken.has(old));
    // An ISIN row only upgrades a row that has no ISIN. Two stores that both
    // name an ISIN are two facts, never one.
    if (row.isin) candidates = candidates.filter((old) => !old.isin);
    if (candidates.length > 1 && row.purchaseDate) {
      const sameDate = candidates.filter((old) => old.purchaseDate === row.purchaseDate);
      if (sameDate.length === 1) candidates = sameDate;
    }
    if (candidates.length > 1 && row.costPaise !== null) {
      const sameCost = candidates.filter((old) => old.costPaise !== null
        && !moneyDifferent(old.costPaise, row.costPaise));
      if (sameCost.length === 1) candidates = sameCost;
    }
    if (candidates.length === 1) {
      oldTaken.add(candidates[0]);
      return { old: candidates[0], ambiguous: 0 };
    }
    return { old: null, ambiguous: candidates.length };
  };
  const incomingIsins = new Set(inRows.map((row) => row.isin).filter(Boolean));
  const categories = new Set(incoming?.categories?.length
    ? incoming.categories.map((category) => String(category).toLowerCase())
    : inRows.map((row) => row.category).filter(Boolean));
  // A DigiFinn snapshot is a buy-only estimate, never custody. A real report
  // replaces it whatever its date.
  const custodyState = existing.snapshot?.source === "digifinn"
    ? { source: "", asOf: "" } : (existing.snapshot || {});
  const cmp = compareAsOf(incomingState.raw, custodyState.asOf || "", { today: now });
  const relation = cmp.relation;
  const unsafeDate = incomingState.state === "invalid" || incomingState.state === "future";
  const existingSource = String(custodyState.source || "");
  const hasExistingSnapshot = !!(custodyState.asOf);
  // The depository is the authority for what is held at the statement's date,
  // not for a later one. An older CAS than the snapshot on file therefore
  // attaches identity and fills empty fields; a newer broker's quantity, value
  // and date stay. Reversing import order must not move the account back in time.
  const olderCas = incoming?.kind === "cas" && hasExistingSnapshot
    && existingSource !== "cas" && oldRows.length > 0 && relation === "older";
  const identityOnly = olderCas;
  const olderWithData = hasExistingSnapshot && relation === "older" && oldRows.length > 0;
  const undatedWithData = hasExistingSnapshot && relation === "undated" && oldRows.length > 0;
  const canTakeSnapshot = !unsafeDate && !identityOnly && !olderWithData && !undatedWithData
    && snapshotDecision({ relation, incomingState: incomingState.state, existing: custodyState }).take;
  const canAdd = !unsafeDate && !identityOnly && !olderWithData && !undatedWithData;
  const snapshotTake = snapshotDecision({
    relation, incomingState: incomingState.state, existing: custodyState,
  });
  const snapshotChangeAllowed = snapshotTake.take;
  const sameDate = relation === "same";
  const flags = [];
  const warnings = [];
  if (incomingState.state === "invalid") {
    warnings.push("The report's date cannot be read. Dated data stays.");
  } else if (incomingState.state === "future") {
    warnings.push(`The report is dated ${incomingState.date}, in the future. Check it before importing.`);
  } else if (incomingState.state === "undated") {
    warnings.push("No date on the report: empty fields fill, new rows add, dated data stays.");
  }
  if (identityOnly) {
    warnings.push("Older CAS: identity attaches; the newer holdings and date stay.");
  } else if (olderWithData) {
    warnings.push("Older snapshot: only empty fields fill.");
  }
  if (sameDate) warnings.push("Same date as the data on file. Review each difference first.");

  // The cost group: broker terms belong to the latest broker report. A cost
  // entered by hand is never overwritten silently until a person accepts a file
  // as that row's authority; after adoption the normal dated rule applies.
  const costExisting = existing.cost || {};
  const costDate = costExisting.asOf || (costExisting.manual ? existing.manualAsOf || "" : "");
  const incomingCarriesCost = inRows.some((row) => row.costPaise !== null
    || row.purchaseDate || row.couponPct !== null || row.maturity || row.frequency
    || row.facePaise !== null);
  const costIsCas = incoming?.kind === "cas";
  const manualExisting = costExisting.manual
    || oldRows.some((row) => row.source === "manual" && !row.disposed_at && !row.adoptedAt);
  let costMode = "keep";
  if (incomingCarriesCost && !identityOnly && !unsafeDate) {
    if (incoming?.manual?.asOf) {
      if (!costDate) costMode = "take";
      else {
        const manualCmp = compareAsOf(incoming.manual.asOf, costDate, { today: now });
        if (manualCmp.relation === "newer") costMode = "take";
        else costMode = "ask";
      }
    } else if (manualExisting) {
      costMode = "ask";
    } else if (costIsCas) {
      costMode = "fill-empty";
    } else if (!costDate) {
      costMode = "take";
    } else if (incomingState.state === "undated" || incomingState.state === "invalid") {
      costMode = "fill-empty";
    } else {
      const costCmp = compareAsOf(incomingState.raw, costDate, { today: now });
      if (costCmp.relation === "newer") costMode = "take";
      else if (costCmp.relation === "same") costMode = "ask";
      else costMode = "fill-empty";
    }
  }

  const decisions = [];
  let added = 0, updated = 0, kept = 0, ask = 0, flagged = 0, skipped = 0, manualOnly = 0;
  let costCarried = 0;
  for (const row of inRows) {
    const handLots = row.isin ? manualLots.get(row.isin) || 0 : 0;
    if (handLots > 1) {
      skipped += 1;
      warnings.push(`${row.label || row.isin}: the account holds this bond in ${handLots} `
        + "rows entered by hand, so this file cannot tell which one it means. Both stay.");
      decisions.push({ isin: row.isin, label: row.label, action: "skip",
        existing: null, next: null, changes: [], flags: ["manual-multi-lot"],
        reason: `the account holds this bond in ${handLots} rows entered by hand` });
      continue;
    }
    const match = pickOld(row);
    const old = match.old;
    if (match.ambiguous > 1) {
      warnings.push(`${row.label || row.isin}: ${match.ambiguous} stored rows share this `
        + "bond's name, so the app did not merge them.");
    }
    if (!old) {
      const sold = row.isin ? soldByIsin.get(row.isin) : null;
      if (sold) {
        const soldDate = isoDay(sold.disposed_at);
        const reportAfter = !!incomingState.date && !!soldDate
          && incomingState.date >= soldDate;
        const showsUnits = row.quantity !== null && Number(row.quantity) > 0;
        const noUnits = row.quantity !== null && Number(row.quantity) <= 0;
        if (noUnits) {
          kept += 1;
          decisions.push({ isin: row.isin, label: row.label, action: "keep",
            existing: sold, next: sold, changes: [], flags: ["sold"],
            reason: "matches the recorded disposal" });
          continue;
        }
        if (!showsUnits) {
          skipped += 1;
          decisions.push({ isin: row.isin, label: row.label, action: "skip",
            existing: sold, next: null, changes: [], flags: ["sold-conflict"],
            reason: "the report carries no quantity for a bond already recorded as sold" });
          continue;
        }
        if (!reportAfter || !canAdd) {
          skipped += 1;
          decisions.push({ isin: row.isin, label: row.label, action: "skip",
            existing: sold, next: null, changes: [], flags: ["sold-conflict"],
            reason: reportAfter ? "a recorded sale leaves no live row to update"
              : "older than the recorded sale" });
          continue;
        }
        // The report names units after a recorded sale. It is either the
        // position the sale already accounts for (a stale pre-sale view, which
        // is what a wrong import order leaves behind) or units acquired after
        // it. Only the second is a live row; the first is a cost basis the
        // disposal is missing, and writing it as a row would hold the bond and
        // sell it at the same time.
        //
        // A depository statement is the custody record, not an enrichment. One
        // that still names a sold bond contradicts the sale, so it stays the
        // person's question and never becomes a cost on the disposal.
        const depository = incoming?.kind === "cas";
        const verdict = depository
          ? { kind: "unexplained", reason: "the statement still names it" }
          : soldReportVerdict({ quantity: row.quantity,
            purchaseDate: row.purchaseDate, disposed: sold });
        if (verdict.kind === "new-position") {
          added += 1;
          const next = { ...row };
          if (!next.asOf) next.asOf = incomingState.date || "";
          decisions.push({ isin: row.isin, label: row.label, action: "add", existing: null,
            next, changes: [], flags: ["sold-rebuy"], reason: "new holding" });
          continue;
        }
        if (verdict.kind === "unexplained") {
          ask += 1;
          const next = { ...row };
          if (!next.asOf) next.asOf = incomingState.date || "";
          decisions.push({
            isin: row.isin, label: row.label, action: "ask", existing: sold, next,
            changes: [{ ...fieldChange("snapshot", "quantity", 0, row.quantity,
              incoming?.label || incoming?.kind, incomingState.date), requiresConfirm: true,
            soldConflict: true }],
            flags: ["sold-conflict", "sold-live-row"],
            reason: `the CAS records ${sold.disposed_quantity ?? 0} sold on ${soldDate}; `
              + (depository ? "the statement still names it and shows "
                + `${row.quantity} units` : verdict.reason),
          });
          continue;
        }
        const cost = soldCostFor({ sold, row, live: 0,
          source: incoming?.label || incoming?.kind });
        warnings.push(...cost.warnings);
        if (cost.attribution === null) {
          skipped += 1;
          decisions.push({ isin: row.isin, label: row.label, action: "skip",
            existing: sold, next: null, changes: [], flags: ["sold-conflict", ...cost.flags],
            reason: "the report cannot price the units the sale accounts for" });
          continue;
        }
        if (cost.disposalPaise === null) {
          kept += 1;
          decisions.push({ isin: row.isin, label: row.label, action: "keep",
            existing: sold, next: sold, changes: [], flags: ["sold-conflict", ...cost.flags],
            reason: "the recorded sale keeps the cost basis it has" });
          continue;
        }
        ask += 1;
        decisions.push({
          isin: row.isin, label: row.label, action: "ask", existing: sold, next: null,
          changes: [{ group: "disposal", field: "soldCost", from: cost.stored,
            to: cost.disposalPaise, source: incoming?.label || incoming?.kind,
            asOf: incomingState.date, requiresConfirm: true }],
          flags: ["sold-conflict", "sold-recovery"],
          recovery: { txnKey: String(sold.txn_key || ""),
            disposedAt: soldDate, costPaise: cost.disposalPaise },
          reason: cost.reason,
        });
        continue;
      }
      const maturity = bondMaturity(row).maturity;
      // A matured bond is history, not a live holding. An older CAS still brings
      // it across, so the final set does not depend on which file arrived first.
      if (!canAdd && identityOnly && maturity && maturity < now) {
        decisions.push({ isin: row.isin, label: row.label, action: "history", existing: null,
          next: { ...row, quantity: 0, valuePaise: 0, asOf: incomingState.date || "" },
          changes: [fieldChange("snapshot", "quantity", row.quantity, 0, "maturity", maturity)],
          flags: ["matured"], reason: `matured ${maturity}` });
        continue;
      }
      if (canAdd) {
        added += 1;
        const next = { ...row };
        if (!next.asOf) next.asOf = incomingState.date || "";
        if (incoming?.kind === "cas" && next.valuePaise !== null
          && !next.valueSource) next.valueSource = "CAS";
        decisions.push({ isin: row.isin, label: row.label, action: "add", existing: null,
          next, changes: [], flags: match.ambiguous ? ["ambiguous-name"] : [], reason: "new holding" });
      } else {
        skipped += 1;
        decisions.push({ isin: row.isin, label: row.label, action: "skip", existing: null,
          next: null, changes: [], flags: ["older-snapshot"],
          reason: identityOnly ? "older CAS: identity only" : "older than the data on file" });
      }
      continue;
    }
    const next = { ...old };
    // An ISIN that arrived after the bond was first imported upgrades the row
    // it names; the bond is not added a second time.
    if (row.isin && !next.isin) next.isin = row.isin;
    const changes = [];
    const rowFlags = [];
    const quantityDiffers = row.quantity !== null
      && quantityDifferent(old.quantity, row.quantity);
    const valueDiffers = row.valuePaise !== null && moneyDifferent(old.valuePaise, row.valuePaise);
    // A sale recorded from a CAS is a fact. A newer report that shows more units
    // than the sale left behind is a disagreement to surface, not a quantity to
    // take silently.
    const sold = row.isin ? soldByIsin.get(row.isin) : null;
    const soldConflict = !!sold && !!incomingState.date
      && incomingState.date >= isoDay(sold.disposed_at)
      && row.quantity !== null && old.quantity !== null
      && Number(row.quantity) > Number(old.quantity) + 1e-9;
    const incomingName = incoming?.kind === "cas" ? "CAS" : (incoming?.label || incoming?.kind);
    // The units a report shows beyond the live row are the units the sale took,
    // unless the report dates its purchase after the sale. Taking that quantity
    // would hold the sold units twice; reading a dated acquisition as a
    // recovery would hide a real holding. The verdict decides, and only a
    // recovery is read for a cost. A depository statement is never a recovery:
    // its snapshot is the custody record, so it stays a question.
    const liveLots = oldRows.filter((item) => !item.disposed_at && item.isin
      && item.isin === row.isin);
    // One report prices one position. Across several lots of the same bond the
    // remainder belongs to no single row, and this writer decides per ISIN, so
    // nothing is written rather than a lot being priced twice or collapsed.
    if (soldConflict && liveLots.length > 1) {
      warnings.push(`${row.isin}: the account holds this bond in ${liveLots.length} lots, `
        + "so a report cannot price the sale across them. Nothing is changed.");
      kept += 1;
      decisions.push({ isin: row.isin || old.isin, label: row.label || old.label,
        action: "keep", existing: old, next: old, changes: [],
        flags: ["sold-conflict", "sold-multi-lot"],
        reason: "the account holds this bond in more than one lot" });
      continue;
    }
    const liveUnits = liveLots.reduce((sum, item) => sum + (Number(item.quantity) || 0), 0);
    const soldVerdict = soldConflict && incoming?.kind !== "cas"
      ? soldReportVerdict({ quantity: row.quantity, purchaseDate: row.purchaseDate,
        disposed: sold, live: liveUnits })
      : null;
    const recovery = soldVerdict?.kind === "recovery"
      ? soldCostFor({ sold, row, live: asNumber(old.quantity) ?? 0, source: incomingName })
      : null;
    if (recovery) warnings.push(...recovery.warnings);
    // Custody sources are peers. A CAS and a broker holdings report both state
    // what the demat held on their date, so the newer date owns the snapshot.
    // Only two reports bearing the same date, and disagreeing, are a question.
    if (recovery) {
      // The report describes the position before the sale, so its quantity and
      // value are not this account's. Only its cost is used, below, and only
      // for the units it names.
    } else if (snapshotChangeAllowed && !sameDate) {
      if (quantityDiffers) {
        next.quantity = row.quantity;
        changes.push(fieldChange("snapshot", "quantity", old.quantity, row.quantity,
          incomingName, incomingState.date));
      }
      if (valueDiffers) {
        next.valuePaise = row.valuePaise;
        next.valueSource = incomingName;
        changes.push(fieldChange("snapshot", "value", old.valuePaise, row.valuePaise,
          incomingName, incomingState.date));
      }
      if (quantityDiffers || valueDiffers) next.asOf = incomingState.date || old.asOf;
    } else if (sameDate) {
      // A report that fills a unit count the first report could not print is
      // completing the row, not disagreeing with it.
      if (old.quantity === null && row.quantity !== null) {
        next.quantity = row.quantity;
        changes.push(fieldChange("snapshot", "quantity", old.quantity, row.quantity,
          incomingName, incomingState.date));
      } else if (quantityDiffers) {
        next.quantity = row.quantity;
        changes.push({ ...fieldChange("snapshot", "quantity", old.quantity, row.quantity,
          incomingName, incomingState.date), requiresConfirm: true });
      }
      if (old.valuePaise === null && row.valuePaise !== null) {
        next.valuePaise = row.valuePaise;
        next.valueSource = incomingName;
        changes.push(fieldChange("snapshot", "value", old.valuePaise, row.valuePaise,
          incomingName, incomingState.date));
      } else if (valueDiffers) {
        next.valuePaise = row.valuePaise;
        next.valueSource = incomingName;
        changes.push({ ...fieldChange("snapshot", "value", old.valuePaise, row.valuePaise,
          incomingName, incomingState.date), requiresConfirm: true });
      }
    } else if (olderWithData || undatedWithData) {
      if (old.quantity === null && row.quantity !== null) {
        next.quantity = row.quantity;
        changes.push(fieldChange("snapshot", "quantity", old.quantity, row.quantity,
          incomingName, incomingState.date));
      }
      // A value belongs to the quantity it was struck at. An older or undated
      // report cannot put its value on a different, newer quantity.
      const valueQuantityMatches = old.quantity === null || row.quantity === null
        || !quantityDifferent(old.quantity, row.quantity);
      if (old.valuePaise === null && row.valuePaise !== null && valueQuantityMatches) {
        next.valuePaise = row.valuePaise;
        next.valueSource = incomingName;
        changes.push(fieldChange("snapshot", "value", old.valuePaise, row.valuePaise,
          incomingName, incomingState.date));
      } else if (old.valuePaise === null && row.valuePaise !== null) {
        rowFlags.push("value-quantity-mismatch");
      }
    }
    if (identityOnly) {
      // The CAS still owns the account's identity; no holding field moves.
    }
    if (soldConflict) {
      rowFlags.push("sold-conflict");
      for (const change of changes) {
        if (change.group === "snapshot" && change.field === "quantity") {
          change.requiresConfirm = true;
          change.soldConflict = true;
        }
      }
    }
    if (recovery) {
      rowFlags.push(...recovery.flags);
      if (recovery.disposalPaise !== null) rowFlags.push("sold-recovery");
    }

    if (costMode !== "keep") {
      const immutableManual = costMode === "fill-empty" && manualExisting && old.costPaise !== null;
      const incomingTermSource = incoming?.kind === "cas" ? "CAS"
        : (incoming?.label || incoming?.kind || "");
      // Terms rank by source: a report or a person beats a lookup, and both
      // beat the name. A stored term with no provenance is treated as a
      // statement and is never replaced silently.
      const fillTerm = (field, sourceField, asOfField, oldValue, newValue,
        oldSource, newSource, equal) => {
        if (newValue === null || newValue === undefined || newValue === "") return;
        const same = equal ? equal(oldValue, newValue) : oldValue === newValue;
        const hasOld = oldValue !== null && oldValue !== undefined && oldValue !== "";
        const oldRank = hasOld ? (termSourceRank(oldSource) || 3) : 0;
        const newRank = termSourceRank(newSource);
        if (same) {
          if (hasOld && newRank > oldRank) {
            next[sourceField] = newSource;
            next[asOfField] = incomingState.date || "";
          }
          return;
        }
        if (costMode === "ask") {
          if (oldValue === null || oldValue === undefined || oldValue === "") {
            next[field] = newValue;
            next[sourceField] = newSource;
            next[asOfField] = incomingState.date || "";
            changes.push(fieldChange("cost", field, oldValue, newValue, newSource,
              incomingState.date));
            return;
          }
          if (moneyDifferent(oldValue, newValue) || (typeof oldValue === "string" && oldValue !== newValue)) {
            // An accepted ask is the value the file carries. The row written on
            // acceptance must be the one the preview named.
            next[field] = newValue;
            next[sourceField] = newSource;
            next[asOfField] = incomingState.date || "";
            changes.push({ ...fieldChange("cost", field, oldValue, newValue, newSource,
              incomingState.date), requiresConfirm: true });
          }
          return;
        }
        if (!hasOld || newRank > oldRank) {
          next[field] = newValue;
          next[sourceField] = newSource;
          next[asOfField] = incomingState.date || "";
          changes.push(fieldChange("cost", field, oldValue, newValue, newSource,
            incomingState.date));
        }
      };
      const fill = (field, oldValue, newValue) => {
        // A recovery splits the report's cost by unit below. Taking the total
        // here would put the sold units' cost on the live row as well.
        if (recovery && field === "cost") return;
        if (newValue === null || newValue === undefined || newValue === "") return;
        if (costMode === "ask") {
          // An empty field is not a disagreement. The report fills it, and the
          // person is not asked to confirm a fact neither source contradicts.
          if (oldValue === null || oldValue === undefined || oldValue === "") {
            if (immutableManual && field === "cost") return;
            next[field === "cost" ? "costPaise"
              : field === "purchase" ? "purchaseDate" : field] = newValue;
            changes.push(fieldChange("cost", field, oldValue, newValue,
              incoming?.label || incoming?.kind, incomingState.date));
            return;
          }
          if (moneyDifferent(oldValue, newValue) || (typeof oldValue === "string" && oldValue !== newValue)) {
            // The accepted ask writes the file's fact, with the file as its
            // source, not just a green light over the stored value.
            next[field === "cost" ? "costPaise"
              : field === "purchase" ? "purchaseDate" : field] = newValue;
            changes.push({ ...fieldChange("cost", field, oldValue, newValue,
              incoming?.label || incoming?.kind, incomingState.date), requiresConfirm: true });
          }
          return;
        }
        if (costMode === "fill-empty") {
          if (oldValue !== null && oldValue !== undefined && oldValue !== "") return;
        }
        if (immutableManual && field === "cost") return;
        if (moneyDifferent(oldValue, newValue) || (typeof oldValue === "string" && oldValue !== newValue)) {
          next[field === "cost" ? "costPaise" : field === "purchase" ? "purchaseDate" : field] = newValue;
          changes.push(fieldChange("cost", field, oldValue, newValue,
            incoming?.label || incoming?.kind, incomingState.date));
        }
      };
      fill("cost", old.costPaise, row.costPaise);
      fill("purchase", old.purchaseDate, row.purchaseDate || "");
      fillTerm("couponPct", "couponSource", "couponAsOf",
        old.couponPct, row.couponPct, old.couponSource,
        row.couponSource === "label" ? "label" : incomingTermSource,
        (a, b) => {
          if (a === null || a === undefined || a === "") return b === null || b === undefined;
          if (b === null || b === undefined || b === "") return false;
          return Math.abs(Number(a) - Number(b)) < 1e-9;
        });
      fill("frequency", old.frequency, row.frequency);
      fillTerm("facePaise", "faceSource", "faceAsOf",
        old.facePaise, row.facePaise, old.faceSource, incomingTermSource,
        (a, b) => !moneyDifferent(a, b));
      fillTerm("maturity", "maturitySource", "maturityAsOf",
        old.maturity, row.maturity, old.maturitySource,
        row.maturitySource === "label" ? "label" : incomingTermSource,
        (a, b) => isoDay(a) === isoDay(b));
      fill("yieldPct", old.yieldPct, row.yieldPct);
      fill("interestDate", old.interestDate, row.interestDate);
      fill("payoutPaise", old.payoutPaise, row.payoutPaise);
      fill("futureInterestPaise", old.futureInterestPaise, row.futureInterestPaise);
      fill("futurePrincipalPaise", old.futurePrincipalPaise, row.futurePrincipalPaise);
    }

    // A recovery prices the sold units, and the live units too when the report
    // names exactly the position on file. One report carries one cost: the same
    // money never lands on both rows.
    let recoveryPatch = null;
    if (recovery) {
      if (recovery.disposalPaise !== null) {
        recoveryPatch = { txnKey: String(sold.txn_key || ""),
          disposedAt: isoDay(sold.disposed_at),
          costPaise: recovery.disposalPaise };
        changes.push({ group: "disposal", field: "soldCost", from: recovery.stored,
          to: recovery.disposalPaise, source: incomingName, asOf: incomingState.date,
          requiresConfirm: true });
      }
      if (recovery.livePaise !== null && recovery.livePaise > 0 && old.costPaise === null) {
        next.costPaise = recovery.livePaise;
        changes.push(fieldChange("cost", "cost", old.costPaise, recovery.livePaise,
          incomingName, incomingState.date));
      }
    }

    // A CAS label carries the coupon and the maturity; a broker label can add
    // the part the statement leaves out. Quantity and value never come from the
    // label.
    let labelChanged = false;
    if (!unsafeDate && row.label && row.label !== old.label) {
      const oldHasTerms = /\d+(?:\.\d+)?%/.test(old.label || "");
      const newHasTerms = /\d+(?:\.\d+)?%/.test(row.label || "");
      const takeLabel = !old.label || (snapshotChangeAllowed && (!oldHasTerms || newHasTerms));
      if (takeLabel) {
        next.label = row.label;
        labelChanged = true;
      }
    }
    // The report's rating is part of the security it names. A newer report
    // carries it; an older or undated one does not replace a rating already
    // held. A hand-entered row still asks, because this is a fact it held.
    if (!unsafeDate && row.rating && row.rating !== old.rating
      && (snapshotChangeAllowed || !old.rating)) {
      next.rating = row.rating;
      changes.push(fieldChange("rating", "rating", old.rating, row.rating,
        incomingName, incomingState.date));
    }
    const changedFields = fieldsWouldChange(old, next,
      ["isin", "quantity", "valuePaise", "valueSource", "costPaise", "purchaseDate", "couponPct",
        "frequency", "facePaise", "maturity", "asOf", "label", "yieldPct", "interestDate",
        "payoutPaise", "futureInterestPaise", "futurePrincipalPaise"]);
    if (labelChanged) changes.push(fieldChange("label", "label", old.label, row.label,
      incoming?.label || incoming?.kind, incomingState.date));
    // A quantity that moves while the file carries no cost keeps the stored
    // cost. Mark the change so the preview says the units moved and the money
    // did not, instead of leaving the person to infer it from a blank field.
    if (changes.some((change) => change.group === "snapshot" && change.field === "quantity")
      && row.costPaise === null && old.costPaise !== null) {
      for (const change of changes) {
        if (change.group === "snapshot" && change.field === "quantity") change.costCarried = true;
      }
      costCarried += 1;
    }
    // A holding entered by hand is the person's record until they accept a file
    // as its authority. The first file that would replace a fact it holds asks,
    // and accepting is what adopts the row. Filling an empty field is not a
    // replacement; a file that never names the row never reaches this loop.
    if (old.source === "manual" && !old.adoptedAt) {
      const overwrites = changes.filter((change) => change.from !== null
        && change.from !== undefined && change.from !== "");
      if (overwrites.length) {
        for (const change of overwrites) change.requiresConfirm = true;
        next.adoptedAt = incomingState.date || "";
      }
    }
    const needsConfirm = changes.some((change) => change.requiresConfirm);
    if (needsConfirm) {
      ask += 1;
      decisions.push({ isin: row.isin || old.isin, label: row.label || old.label, action: "ask",
        existing: old, next, changes, flags: rowFlags,
        ...(recoveryPatch ? { recovery: recoveryPatch } : {}),
        reason: recovery ? recovery.reason : soldConflict
          ? "the report shows more units than a recorded sale left"
          : "same date or manual cost" });
    } else if (changedFields.length || changes.length) {
      updated += 1;
      decisions.push({ isin: row.isin || old.isin, label: row.label || old.label, action: "update",
        existing: old, next, changes, flags: rowFlags, reason: "newer snapshot or empty field" });
    } else {
      kept += 1;
      decisions.push({ isin: row.isin || old.isin, label: row.label || old.label, action: "keep",
        existing: old, next, changes: [], flags: rowFlags, reason: "already matches" });
    }
  }

  // A row missing from a newer report is not a deletion. It stays, flagged, and
  // a bond whose maturity has passed is history rather than a difference.
  const absent = [];
  for (const old of oldRows) {
    if (old.isin && incomingIsins.has(old.isin)) continue;
    if (old.disposed_at) continue;
    if (!old.isin) continue;
    if (categories.size && old.category && !categories.has(old.category)) continue;
    if (old.source === "manual") {
      manualOnly += 1;
      absent.push({ isin: old.isin, label: old.label, action: "manual",
        reason: "entered by hand, not in any file", next: old });
      continue;
    }
    const maturity = bondMaturity(old).maturity;
    if (maturity && maturity < now) {
      const next = { ...old, quantity: 0, valuePaise: 0 };
      decisions.push({ isin: old.isin, label: old.label, action: "history", existing: old, next,
        changes: [fieldChange("snapshot", "quantity", old.quantity, 0, "maturity", maturity)],
        flags: ["matured"], reason: `matured ${maturity}` });
      continue;
    }
    if (canTakeSnapshot && (relation === "newer" || relation === "same")) {
      flagged += 1;
      absent.push({ isin: old.isin, label: old.label, action: "flag",
        reason: "not in the newer report; kept", next: old });
    }
  }

  if (identityOnly) {
    warnings.push("No newer quantity, value, cost or date is overwritten. The identity attaches and only empty fields are filled from this older statement.");
  }
  if (manualOnly) {
    warnings.push(`${manualOnly} holding${manualOnly === 1 ? "" : "s"} entered by hand ${manualOnly === 1 ? "is" : "are"} not in this file and stay on the account.`);
  }
  if (costCarried) {
    warnings.push(`${costCarried} holding${costCarried === 1 ? "" : "s"} changed quantity without a cost in the file. The last known cost is kept.`);
  }
  if (flagged) warnings.push(`${flagged} holding${flagged === 1 ? "" : "s"} not in the newer report ${flagged === 1 ? "was" : "were"} kept and flagged.`);

  return {
    incomingAsOf: incomingState.date, incomingDateState: incomingState.state,
    relation, identityOnly, sameDate,
    identityChange: identityChangeFor(incoming, existing),
    decisions, absent,
    summary: { added, updated, kept, ask, flagged, skipped, manualOnly,
      history: decisions.filter((decision) => decision.action === "history").length },
    warnings, flags,
    blocking: incomingState.state === "invalid" || incomingState.state === "future" || ask > 0,
  };
}

// --- one account's files, in write order ------------------------------------

/** One holding row as it is stored, from one merge decision. */
function importHoldingRow(next, source = {}, manual) {
  const category = next.category || "bond";
  const cost = next.costPaise ?? (manual?.cost_paise ?? null);
  const purchase = next.purchaseDate || manual?.purchase_date || "";
  const reportSource = source.family === "cas" ? "CAS" : (source.label || source.family || "");
  const reportAsOf = source.asOf || "";
  const termSource = (value, stored) => stored || (value !== null
    && value !== undefined && value !== "" ? reportSource : "");
  const termAsOf = (value, stored) => stored || (value !== null
    && value !== undefined && value !== "" ? reportAsOf : "");
  return {
    security_id: next.isin || next.security_id || "",
    label: next.label || "",
    issuer: next.issuer || "",
    category,
    rating: next.rating || "",
    frequency: next.frequency || "",
    yield_bps: next.yieldPct !== null && next.yieldPct !== undefined
      ? Math.round(Number(next.yieldPct) * 100) : (next.yield_bps ?? null),
    payout_paise: next.payoutPaise ?? next.payout_paise ?? null,
    quantity: next.quantity ?? null,
    cost_paise: cost,
    value_paise: next.valuePaise ?? next.value_paise ?? null,
    face_paise: next.facePaise ?? next.face_paise ?? null,
    purchase_date: purchase,
    interest_date: next.interestDate || next.interest_date || "",
    future_interest_paise: next.futureInterestPaise ?? next.future_interest_paise ?? null,
    future_principal_paise: next.futurePrincipalPaise ?? next.future_principal_paise ?? null,
    principal_dates: next.principal_dates || "",
    redemption_dates: next.redemption_dates || "",
    value_source: next.valueSource || next.value_source
      || (source.family === "cas" ? "CAS" : (source.label || source.family || "")),
    returned_paise: next.returned_paise ?? null,
    returned_at: next.returned_at || "",
    returned_record_date: next.returned_record_date || "",
    returned_source: next.returned_source || "",
    disposed_at: next.disposed_at || "",
    disposed_quantity: next.disposed_quantity ?? null,
    disposed_type: next.disposed_type || "",
    disposed_source: next.disposed_source || "",
    disposed_reason: next.disposed_reason || "",
    disposed_cost_paise: next.disposed_cost_paise ?? null,
    coupon_pct: next.couponPct ?? next.coupon_pct ?? null,
    coupon_source: termSource(next.couponPct ?? next.coupon_pct, next.couponSource),
    coupon_as_of: termAsOf(next.couponPct ?? next.coupon_pct, next.couponAsOf),
    maturity: next.maturity || "",
    maturity_source: termSource(next.maturity, next.maturitySource),
    maturity_as_of: termAsOf(next.maturity, next.maturityAsOf),
    face_source: termSource(next.facePaise ?? next.face_paise, next.faceSource),
    face_as_of: termAsOf(next.facePaise ?? next.face_paise, next.faceAsOf),
    txn_key: next.txn_key || "",
    source_row: next.sourceRow || next.source_row || 0,
    // A buy from a flow source is not a snapshot: it has no custody date to
    // claim. The row keeps the account's custody date when it already has one.
    as_of: next.noSnapshotDate ? "" : (next.asOf || source.asOf || ""),
    adopted_at: next.adoptedAt || next.adopted_at || "",
    no_snapshot_date: next.noSnapshotDate ? 1 : undefined,
    rating_at_purchase: next.rating_at_purchase || "",
  };
}

// The key a stored row was matched by. An ISIN names a row directly; a row
// imported before its ISIN arrived is found by the facts it was stored with.
function holdingStorageKey(row) {
  const isin = upper(row?.security_id || row?.isin || "");
  if (isin) return `isin:${isin}`;
  const label = norm(row?.label || row?.security_name || "");
  if (!label) return "";
  const quantity = asNumber(row?.quantity);
  const purchase = parseDate(row?.purchaseDate ?? row?.purchase_date ?? "") || "";
  const asOf = parseDate(row?.asOf ?? row?.as_of ?? "") || "";
  const cost = asMoney(row?.costPaise ?? row?.cost_paise);
  return `label:${label}|${quantity ?? ""}|${purchase}|${asOf}|${cost ?? ""}`;
}

/**
 * Whether an ask is about a report row the batch may replace without asking.
 * A live report row is the file's own record; a hand-entered row is the
 * person's. A sale that would become a live row again, and a hand-entered
 * disposal, stay questions.
 * @param {object} decision a plan decision
 * @returns {boolean}
 */
export function reportAsk(decision) {
  const existing = decision?.existing;
  return !!existing && existing.source !== "manual"
    && !(decision.flags || []).includes("sold-live-row");
}

/**
 * The rows a merge plan writes, without touching the store. This is the broker
 * writer's row builder and the preview's projection of it, so one function
 * answers both "what will the page show" and "what will it store".
 *
 * A row with no decision is kept. A disposal record is history and always
 * survives; an accepted recovery fills its cost basis instead of adding the
 * report's row beside it, because the sale is the fact and the report is the
 * stale view. An ask the person has not accepted keeps the row already on file.
 * `acceptReportAsks` accepts only asks on a report row, so a batch can apply the
 * file's own values without consent for a hand-entered row.
 * @param {Array<object>} holdings
 * @param {object} plan a planMerge result
 * @param {{family?: string, label?: string, asOf?: string}} source
 * @param {boolean} acceptAsk
 * @param {boolean} acceptReportAsks
 * @returns {Array<object>}
 */
export function mergeRowsFromPlan(holdings, plan, source = {}, acceptAsk = false,
  acceptReportAsks = false) {
  const byIsin = new Map();
  const byExisting = new Map();
  for (const decision of plan?.decisions || []) {
    if (decision.isin) byIsin.set(upper(decision.isin), decision);
    if (decision.existing) {
      const key = holdingStorageKey(decision.existing);
      if (key) byExisting.set(key, decision);
    }
  }
  // A row imported before its ISIN arrived is identified by the name and facts
  // it was stored with, not by the ISIN it is about to gain.
  const decisionFor = (holding) => byExisting.get(holdingStorageKey(holding))
    || byIsin.get(upper(holding.security_id || ""));
  const manual = new Map((holdings || []).filter((holding) => holding.source === "manual"
    && holding.security_id).map((holding) =>
    [String(holding.security_id).toUpperCase(), holding]));
  const out = [];
  const seen = new Set();
  const push = (row) => {
    const key = [row.security_id, row.label, row.quantity, row.purchase_date, row.as_of].join("|");
    if (seen.has(key)) return;
    seen.add(key);
    out.push(row);
  };
  const accepts = (decision) => acceptAsk
    || (acceptReportAsks && reportAsk(decision));
  // An accepted recovery names the disposal it prices: the latest sale for that
  // ISIN, matched by its transaction key, or by its date on a legacy row.
  const recoveryOf = (holding) => {
    const decision = decisionFor(holding);
    if (decision?.action !== "ask" || !decision.recovery || !accepts(decision)) {
      return null;
    }
    const marker = decision.recovery;
    const key = String(holding.txn_key || "");
    if (marker.txnKey && key) return key === marker.txnKey ? marker : null;
    return isoDay(holding.disposed_at) === marker.disposedAt
      ? marker : null;
  };
  for (const holding of holdings || []) {
    const priorManual = holding.source === "manual" ? holding : null;
    // A flow names a bond, not the custody position. It keeps its own rule and
    // never rewrites a row the person entered by hand.
    if (plan?.flow && priorManual) continue;
    if (holding.disposed_at) {
      const recovery = recoveryOf(holding);
      // A disposal the file does not price is history the store keeps; writing
      // it back would only churn the row. A recovery is new data and is written.
      if (priorManual && !recovery) continue;
      push(recovery ? { ...holding, disposed_cost_paise: recovery.costPaise } : holding);
      continue;
    }
    const decision = decisionFor(holding);
    if (!decision || decision.action === "keep" || decision.action === "skip"
      || decision.action === "manual") {
      // The store preserves a manual row that this plan does not write; a report
      // row is the snapshot and is always carried forward.
      if (!priorManual) push(holding);
      continue;
    }
    if (decision.action === "ask" && !accepts(decision)) {
      if (!priorManual) push(holding);
      continue;
    }
    const nextRow = importHoldingRow(decision.next, source,
      manual.get(upper(holding.security_id || "")));
    if (priorManual) {
      // The file now supplies the facts, but the row started in the person's
      // hands. The source says so for good; the adoption date says the file is
      // allowed to keep them current.
      nextRow.source = "manual";
      if (priorManual.id) nextRow.supersedes_id = priorManual.id;
    }
    // A cost, term or buy fill does not restate the position, so the row keeps
    // the date of the snapshot it already belonged to. Only a custody change
    // stamps a new snapshot date.
    if (!(decision.changes || []).some((change) =>
      change.group === "snapshot" && !change.flow)) {
      nextRow.as_of = holding.as_of || nextRow.as_of;
    }
    push(nextRow);
  }
  for (const decision of plan?.decisions || []) {
    // A quantity the sale does not explain is an accepted live row. A recovery
    // is a cost basis on the disposal, and an unaccepted ask writes nothing.
    if (decision.action === "add"
      || (decision.action === "ask" && accepts(decision)
        && (decision.flags || []).includes("sold-live-row"))) {
      push(importHoldingRow(decision.next, source,
        manual.get(String(decision.isin || "").toUpperCase())));
    }
    if (decision.action === "history" && !decision.existing) {
      push(importHoldingRow(decision.next, source,
        manual.get(String(decision.isin || "").toUpperCase())));
    }
  }
  return out;
}

/**
 * A plain holdings file for one account. The file is the whole set: a report
 * row it omits is gone. A row entered by hand is not in any file, so it
 * survives the replace; when the file names one and would change a fact it
 * holds, the merge asks first. An accepted write names the row explicitly and
 * keeps it manual; the store's own guard then allows the replace.
 *
 * @param {{account?: object, holdings?: Array<object>, rows?: Array<object>,
 *   file?: string, asOf?: string, defaultCategory?: string,
 *   acceptAsk?: boolean, acceptReportAsks?: boolean}} input
 * @returns {{plan: object, rows: Array<object>, preview: Array<object>}}
 */
export function mergeHoldingsFile({ account = null, holdings = [], rows = [],
  file = "", asOf = "", defaultCategory = "", acceptAsk = false,
  acceptReportAsks = false } = {}) {
  const day = asOf || isoToday();
  const category = String(defaultCategory || "");
  const incoming = (rows || []).map((row) => ({
    ...row, category: row.category || category,
  }));
  const label = file || "Holdings file";
  const plan = planMerge({
    incoming: {
      kind: "holdings", label, asOf: day,
      categories: [...new Set(incoming.map((row) => row.category).filter(Boolean))],
      rows: incoming,
    },
    existing: { ...accountFieldState(account, holdings), holdings },
    today: day,
  });
  // Only the rows the file names, the rows already disposed, and the manual
  // rows are part of this merge. Everything else in a report is a row the
  // file dropped, and a replace writer must not carry it forward. A manual row
  // with no decision is left out; the store keeps it because no write row
  // names its ISIN.
  const named = new Set((plan.decisions || [])
    .filter((decision) => decision.existing)
    .map((decision) => holdingStorageKey(decision.existing))
    .filter(Boolean));
  const subject = (holdings || []).filter((holding) => holding.source === "manual"
    || holding.disposed_at || named.has(holdingStorageKey(holding)));
  const merged = mergeRowsFromPlan(subject, plan,
    { family: "import", label, asOf: day }, acceptAsk === true,
    acceptReportAsks === true);
  // The preview must show a manual row that stays, not call it removed. The
  // write set is `rows`; `preview` is what the card reads after the ask.
  const written = new Set();
  for (const row of merged) {
    if (row.supersedes_id) written.add(Number(row.supersedes_id));
    if (row.id) written.add(Number(row.id));
  }
  const kept = (holdings || []).filter((holding) => holding.source === "manual"
    && holding.id && !written.has(Number(holding.id)));
  return { plan, rows: merged, preview: [...merged, ...kept] };
}

/**
 * The field state one receipt leaves for the next file in the same plan. It is
 * the page's account metadata update, without the write: a CAS owns the snapshot
 * and the identity; a broker owns the snapshot only when it changed one, and the
 * cost only when it changed one. The next file's date and source rules read this,
 * so a broker older than the CAS that came first is not a same-date question.
 */
export function planStateAfter(state = {}, receipt = null, source = {}) {
  const family = String(source.family || "");
  const asOf = String(source.asOf || receipt?.incomingAsOf || "");
  const cas = family === "cas";
  const next = {
    identity: { ...(state.identity || {}) },
    snapshot: { ...(state.snapshot || {}) },
    flow: { ...(state.flow || {}) },
    cost: { ...(state.cost || {}) },
    manualAsOf: state.manualAsOf || "",
    holdings: state.holdings || [],
  };
  const changes = (receipt?.decisions || []).flatMap((decision) => decision.changes || []);
  // A flow source adds buys and costs. It never owns the snapshot or its date,
  // so the next file in the chain still reads the custody statement's date.
  if (family === "digifinn") {
    const flowAsOf = isoDay(receipt?.flowAsOf);
    if (flowAsOf) next.flow = { source: family, asOf: maxDay(next.flow.asOf, flowAsOf) };
    if (changes.some((change) => change.group === "cost")) {
      next.cost = { ...next.cost, source: family, asOf: flowAsOf || asOf };
    }
    if (source.accountKey
      && (!next.identity.source || next.identity.source === family)) {
      next.identity = { source: family, asOf: asOf || next.identity.asOf || "",
        value: source.accountKey };
    }
    return next;
  }
  const snapshotChanged = cas || !next.snapshot.asOf
    || (receipt?.summary?.added || 0) > 0
    || (receipt?.summary?.history || 0) > 0
    || changes.some((change) => change.group === "snapshot");
  // The CAS writer records the snapshot and the identity, never a cost source.
  // A maturity or coupon it fills is a field, not a claim on the broker's cost.
  const costChanged = !cas && changes.some((change) => change.group === "cost");
  if (snapshotChanged) next.snapshot = { source: cas ? "cas" : family, asOf };
  // A custody statement that owns the position moves the flow watermark back
  // to its date, so C, a later file in the same chain, can add the buys after
  // that date again. An identity-only statement owns nothing.
  if (snapshotChanged && !receipt?.identityOnly && asOf
    && (next.flow.source || next.flow.asOf)) {
    next.flow = { ...next.flow, asOf };
  }
  if (costChanged) next.cost = { ...next.cost, source: family, asOf };
  if (cas) {
    next.identity = { source: "cas", asOf: asOf || next.identity.asOf || "",
      value: source.accountKey || next.identity.value || "" };
  } else if (source.accountKey
    && (!next.identity.source || next.identity.source === family)) {
    next.identity = { source: family, asOf: asOf || next.identity.asOf || "",
      value: source.accountKey };
  }
  return next;
}

const EMPTY_FIELD_STATE = {
  identity: { source: "", asOf: "", value: "" },
  snapshot: { source: "", asOf: "" },
  flow: { source: "", asOf: "" },
  cost: { source: "", asOf: "", manual: false },
  manualAsOf: "",
  holdings: [],
};

function aggregateReceipts(receipts) {
  const summary = { added: 0, updated: 0, kept: 0, ask: 0, flagged: 0,
    skipped: 0, manualOnly: 0, history: 0 };
  const warnings = [];
  let blocking = false;
  for (const receipt of receipts || []) {
    const plan = receipt?.plan || {};
    blocking = blocking || !!plan.blocking;
    for (const key of Object.keys(summary)) summary[key] += plan.summary?.[key] || 0;
    for (const warning of plan.warnings || []) {
      warnings.push(receipt.attributed ? `${receipt.label}: ${warning}` : warning);
    }
  }
  return { summary, warnings: [...new Set(warnings)], blocking };
}

const NET_FIELDS = ["security_id", "label", "category", "quantity", "cost_paise", "value_paise",
  "face_paise", "purchase_date", "interest_date", "frequency", "yield_bps",
  "payout_paise", "future_interest_paise", "future_principal_paise", "value_source",
  "coupon_pct", "coupon_source", "coupon_as_of", "maturity", "maturity_source",
  "maturity_as_of", "face_source", "face_as_of",
  "as_of", "disposed_at", "disposed_quantity", "disposed_type", "disposed_source",
  "disposed_reason", "disposed_cost_paise", "txn_key"];

// Two rows for one security are two rows: a disposal is history and a live lot
// is not, so they must not collapse into one key in a before/after count.
const holdingKey = (row) => `${String(row?.security_id || row?.isin || "").toUpperCase()
  || `label:${norm(row?.label || "")}`}|${row?.disposed_at
  ? `sold:${row.txn_key || isoDay(row.disposed_at)}` : "live"}`;

/**
 * What one plan changes in one account, read from the rows before and after.
 * The receipts say what each file did, and a row that one file adds and another
 * fills cost on is one added holding, not an add plus an update. A matured row
 * moved to zero is history, not an update. A cost a report puts on a recorded
 * disposal is a sold cost basis, not a live holding.
 * @param {Array<object>} before
 * @param {Array<object>} after
 * @returns {{added: number, updated: number, kept: number, history: number,
 *   removed: number, soldCost: number}}
 */
export function planNetChange(before = [], after = []) {
  const old = new Map();
  const oldByBond = new Map();
  for (const row of before || []) {
    old.set(holdingKey(row), row);
    // Only a row imported before its ISIN arrived needs the bond-name bridge.
    // A sold lot keeps its ISIN and is never the same row as a new live lot.
    if (!row.security_id && !row.isin) {
      const bond = bondRowKey(row);
      if (bond && !oldByBond.has(bond)) oldByBond.set(bond, row);
    }
  }
  const seen = new Set();
  const seenBond = new Set();
  const net = { added: 0, updated: 0, kept: 0, history: 0, removed: 0, soldCost: 0 };
  for (const row of after || []) {
    const key = holdingKey(row);
    seen.add(key);
    const bond = bondRowKey(row);
    if (bond) seenBond.add(bond);
    // A row that gained its ISIN is the row already on file, not an add and a
    // removal. The bond key is how the before/after count says so.
    const prior = old.get(key) || (bond ? oldByBond.get(bond) : null);
    if (row.disposed_at) {
      if (prior && fieldsWouldChange(prior, row, NET_FIELDS).length) net.soldCost += 1;
      else net.kept += 1;
      continue;
    }
    const matured = Number(row.quantity) === 0 && !row.disposed_at
      && (!prior || Number(prior.quantity) > 0);
    if (!prior) {
      if (matured) net.history += 1;
      else net.added += 1;
      continue;
    }
    if (matured) {
      net.history += 1;
      continue;
    }
    if (fieldsWouldChange(prior, row, NET_FIELDS).length) net.updated += 1;
    else net.kept += 1;
  }
  for (const [key, row] of old) {
    if (seen.has(key)) continue;
    // A hand-entered row the plan does not write is preserved by the store, so
    // it is not a removal from the account.
    if (row.source === "manual") continue;
    const bond = bondRowKey(row);
    if (bond && seenBond.has(bond)) continue;
    net.removed += 1;
  }
  return net;
}

/**
 * One account's files, planned in the order they will be written. Each receipt
 * is planned against the state the previous receipt leaves, so a broker that
 * follows a CAS sees the CAS rows and fills their cost instead of adding them a
 * second time. A CAS target arrives with its receipt already built by the
 * resolver; the chain only projects its rows forward.
 *
 * @param {{chains?: Array<{accountId?: string, account?: object|null,
 *   holdings?: Array<object>, contributions?: Array<object>}>,
 *   today?: string, acceptAsk?: boolean}} input
 * @returns {{chains: Array<object>, net: object, summary: object,
 *   warnings: Array<string>, blocking: boolean}}
 */
export function planImportChains({ chains = [], today = isoToday(), acceptAsk = false } = {}) {
  const out = (chains || []).map((chain) => {
    let state = chain.account
      ? { ...accountFieldState(chain.account, chain.holdings || []),
          holdings: chain.holdings || [] }
      : { ...EMPTY_FIELD_STATE, identity: { ...EMPTY_FIELD_STATE.identity },
          snapshot: { ...EMPTY_FIELD_STATE.snapshot },
          flow: { ...EMPTY_FIELD_STATE.flow }, cost: { ...EMPTY_FIELD_STATE.cost } };
    const receipts = [];
    for (const contribution of chain.contributions || []) {
      const plan = contribution.plan || planMerge({
        incoming: {
          kind: contribution.family || "",
          label: contribution.label || "",
          asOf: contribution.asOf || "",
          portfolioAsOf: contribution.portfolioAsOf || "",
          identity: contribution.identity || null,
          categories: [...new Set((contribution.rows || [])
            .map((row) => row.category).filter(Boolean))],
          rows: contribution.rows || [],
          trades: contribution.trades || [],
        },
        existing: state,
        today,
      });
      const rows = mergeRowsFromPlan(state.holdings || [], plan, contribution, acceptAsk);
      receipts.push({ ...contribution, plan, rows });
      state = planStateAfter({ ...state, holdings: rows }, plan, contribution);
    }
    return { accountId: chain.accountId || "", account: chain.account || null,
      receipts, rows: state.holdings || [], net: planNetChange(chain.holdings || [], state.holdings || []),
      ...aggregateReceipts(receipts) };
  });
  const net = out.reduce((total, chain) => {
    for (const key of Object.keys(total)) total[key] += chain.net[key] || 0;
    return total;
  }, { added: 0, updated: 0, kept: 0, history: 0, removed: 0, soldCost: 0 });
  return { chains: out, net,
    ...aggregateReceipts(out.flatMap((chain) => chain.receipts)) };
}

/**
 * A broker statement covering the gap after the last snapshot. Dated trades in
 * the statement are the basis: each is applied at its date, and the snapshot is
 * not used. Only a statement with no trade view adopts its snapshot instead.
 */
export function applyBrokerStatement({ incoming = {}, existing = {}, today } = {}) {
  // A flow report's own date is the last date its buy list covers, so a trade
  // from a second file on or before it is already in that list. A custody
  // statement's date is the position it states.
  const flow = incoming.flow === true || incoming.kind === "digifinn";
  const portfolioAsOf = flow
    ? (parseDate(incoming.portfolioAsOf ?? incoming.asOf) || "") : "";
  const custodyAsOf = existing.snapshot?.source === "digifinn"
    ? "" : existing.snapshot?.asOf;
  const start = maxDay(custodyAsOf, existing.flow?.asOf, portfolioAsOf);
  const view = Array.isArray(incoming.trades) ? incoming.trades : [];
  const holdings = (existing.holdings || []).map((row) => ({ ...row }));
  let applied = 0;
  let lastDate = "";
  for (const trade of view) {
    if (!trade || !trade.date || !trade.isin) continue;
    const day = isoDay(trade.date);
    if (start && day <= start) continue;
    const quantity = signedTradeQuantity(trade);
    if (quantity === null || quantity === 0) continue;
    const key = upper(trade.isin);
    let row = holdings.find((item) => upper(item.security_id || item.isin) === key);
    if (!row) {
      if (quantity < 0) continue;
      row = {
        security_id: key,
        label: trade.label || key,
        category: trade.category || "bond",
        quantity: 0,
        cost_paise: null,
        purchase_date: day,
        as_of: flow ? "" : day,
        ...(flow ? { no_snapshot_date: 1 } : {}),
      };
      holdings.push(row);
    }
    const held = Number(row.quantity || 0);
    const nextQuantity = quantity < 0
      ? Math.max(0, held + quantity) : held + quantity;
    row.quantity = nextQuantity;
    if (quantity > 0) {
      const cost = tradeCostPaise(trade);
      if (cost !== null) row.cost_paise = (row.cost_paise ?? 0) + cost;
    } else if (held > 0 && row.cost_paise !== null) {
      row.cost_paise = Math.round(row.cost_paise * nextQuantity / held);
    }
    row.as_of = flow ? (row.as_of || "") : day;
    if (!row.purchase_date && quantity > 0) row.purchase_date = day;
    applied += 1;
    lastDate = maxDay(lastDate, day);
  }
  // A statement with a trade view never falls back to its snapshot, even when
  // every trade was already applied. The trade view is the statement's claim.
  if (view.length) {
    return { mode: "trades", rows: holdings, trades: applied, lastDate };
  }
  const plan = planMerge({ incoming, existing, today });
  const rows = mergeRowsFromPlan(existing.holdings || [], plan,
    { family: incoming.kind || incoming.family || "", label: incoming.label || "",
      asOf: incoming.asOf || "" }, true);
  return { mode: "snapshot", rows, plan };
}

// A record that says DigiFinn supplied the position is a buy-only estimate,
// whatever date it also carries. A real custody report replaces it.
export const provisionalMeta = (meta) => {
  if (!meta) return false;
  const source = String(meta.holdings_source || "");
  return source === "digifinn"
    || ((meta.holdings_provisional === "1" || meta.holdings_provisional === true)
      && !source);
};

/**
 * The account's source dates after one import. A newer file owns the snapshot;
 * an older one may fill a blank but never moves the date back. The depository
 * statement owns identity once it has arrived. Pure, so the import order matrix
 * can run the same rule in both directions without a database.
 */
export function nextAccountMeta(meta, bundle = {}, plan = {}, label = "") {
  const next = { ...(meta || {}) };
  const hadCas = next.identity_source === "cas" || next.holdings_source === "cas";
  const cas = bundle.family === "cas";
  if (cas) {
    const day = isoDay(bundle.asOf);
    const currentHoldings = provisionalMeta(next)
      ? "" : isoDay(next.holdings_as_of);
    const currentIdentity = isoDay(next.identity_as_of);
    const incoming = isoDay(plan?.incomingAsOf || day);
    next.identity_source = "cas";
    // A depository statement owns identity, but an older one cannot move the
    // dates back over a newer statement already on file.
    if (!currentIdentity || (incoming && incoming >= currentIdentity)) {
      next.identity_as_of = incoming || currentIdentity;
    }
    if (!currentHoldings || (day && day >= currentHoldings)) {
      next.holdings_source = "cas";
      next.holdings_as_of = day || currentHoldings;
      // A flow before the custody date is inside this position. A flow after
      // it is not, so the watermark moves back to the custody date and a
      // re-import can add the later buys on top of the statement.
      if ((next.flow_source || next.flow_as_of) && next.holdings_as_of) {
        next.flow_as_of = next.holdings_as_of;
      }
    }
    next.broker_only = "0";
    delete next.holdings_provisional;
    if (bundle.base?.parsed?.depository) next.depository = bundle.base.parsed.depository;
    return next;
  }
  if (bundle.family === "digifinn") {
    const day = parseDate(bundle.asOf || "") || "";
    const flowAsOf = isoDay(plan?.flowAsOf);
    // A DigiFinn report is a flow and a cost source. It may attach an identity
    // and it may add a buy, but it never states a custody position or its date.
    // A record written under the old rule is cleaned when the account is next
    // imported, so the claim does not survive the rule that retired it.
    if (provisionalMeta(next)) {
      delete next.holdings_source;
      delete next.holdings_as_of;
    }
    if (plan?.flow) next.flow_source = "digifinn";
    if (flowAsOf) next.flow_as_of = maxDay(next.flow_as_of, flowAsOf);
    const costChanged = (plan?.decisions || []).some((decision) =>
      (decision.changes || []).some((change) => change.group === "cost")
      || (decision.action === "add" && decision.next
        && decision.next.costPaise !== null && decision.next.costPaise !== undefined));
    if (costChanged) {
      next.cost_source = label;
      next.cost_as_of = maxDay(day, flowAsOf) || next.cost_as_of || "";
    }
    if (bundle.broker) next.broker_source = bundle.broker;
    if (day || flowAsOf) {
      next.broker_as_of = maxDay(next.broker_as_of, day, flowAsOf);
    }
    Object.assign(next, printedIdentityMeta(bundle.base?.parsed?.identity || {}));
    const pan = String(bundle.base?.parsed?.identity?.pan || "").trim().toUpperCase();
    if (pan) next.pan = pan;
    if (bundle.accountKey) {
      Object.assign(next, identityMeta(bundle.accountKind || "bo", bundle.accountKey));
    }
    if (hadCas) {
      next.identity_source = "cas";
      next.broker_only = "0";
    } else {
      if (plan?.identityChange && next.identity_source !== "cas") {
        next.identity_source = "digifinn";
        next.identity_as_of = day || next.identity_as_of || "";
      }
      if (next.identity_source !== "cas") next.broker_only = "1";
    }
    if (!hadCas && !next.holdings_source) {
      next.holdings_provisional = "1";
      // The estimate is not a dated position, even if an older record left a
      // date beside it.
      delete next.holdings_as_of;
    } else {
      delete next.holdings_provisional;
    }
    return next;
  }
  const day = bundle.asOf || "";
  const snapshotChanged = (plan?.summary?.added || 0) > 0
    || (plan?.summary?.history || 0) > 0
    || (plan?.decisions || []).some((decision) =>
      (decision.changes || []).some((change) => change.group === "snapshot"));
  const costChanged = (plan?.decisions || []).some((decision) =>
    (decision.changes || []).some((change) => change.group === "cost"));
  const currentAsOf = provisionalMeta(next)
    ? "" : isoDay(next.holdings_as_of);
  const nextAsOf = isoDay(day);
  const takesSnapshot = !currentAsOf || (nextAsOf && nextAsOf >= currentAsOf);
  if ((snapshotChanged || !currentAsOf) && takesSnapshot) {
    next.holdings_source = bundle.family;
    next.holdings_as_of = nextAsOf || currentAsOf;
    // A real report replaces the buy-only estimate, whatever its date. The
    // flow watermark moves back to the new custody date, so buys after it can
    // be added again without counting the ones inside it.
    delete next.holdings_provisional;
    if ((next.flow_source || next.flow_as_of) && next.holdings_as_of) {
      next.flow_as_of = next.holdings_as_of;
    }
  }
  next.broker_source = bundle.broker;
  if (costChanged || !next.cost_as_of) {
    next.cost_source = label;
    next.cost_as_of = day || next.cost_as_of || "";
  }
  if (day && (!next.broker_as_of || next.broker_as_of < day)) next.broker_as_of = day;
  if (bundle.family === "motilal" && bundle.accountKey) {
    Object.assign(next, identityMeta(bundle.accountKind || "ucid", bundle.accountKey));
  }
  if (bundle.family === "zerodha" && bundle.accountKey) {
    Object.assign(next, identityMeta(bundle.accountKind || "client", bundle.accountKey));
  }
  if (bundle.family === "digifinn" && bundle.accountKey) {
    Object.assign(next, identityMeta(bundle.accountKind || "bo", bundle.accountKey));
  }
  if (hadCas) {
    // A depository statement owns the identity. A later broker report adds
    // cost and terms; it never turns a CAS account back into broker-only.
    next.identity_source = "cas";
    next.broker_only = "0";
  } else {
    if (plan?.identityChange && next.identity_source !== "cas") {
      next.identity_source = bundle.family;
      next.identity_as_of = day || next.identity_as_of || "";
    }
    if (next.identity_source !== "cas") next.broker_only = "1";
  }
  return next;
}
