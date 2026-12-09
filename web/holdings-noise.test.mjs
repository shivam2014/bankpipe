// A holding in an Indian demat always has an ISIN. A row without one is a
// footer, total, header, note or blank and is skipped; the label never decides.
// A malformed ISIN or a bad quantity is refused, and a file with no holdings is
// an error rather than a silent empty import.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parsePortfolioMatrix } from "./digifinn-reports.js";
import { parseZerodhaHoldings, parseZerodhaHoldingsSheets } from "./zerodha.js";
import { unreadableMessage, looksLikeIsin } from "./table-schema.js";
import { ZERODHA_HEADER, ZERODHA_ROW, ZERODHA_MISSING_ISIN,
  ZERODHA_SECURITY_WITH_REPORT_WORD, ZERODHA_SECURITY_WITH_REPORT_WORD_VALID,
  ZERODHA_SECURITY_WITH_OLD_REPORT_WORD, ZERODHA_SECURITY_WITH_OLD_REPORT_WORD_VALID,
  ZERODHA_TOTAL_FUND, ZERODHA_TOTAL_FUND_NO_ISIN,
  ZERODHA_NEGATIVE_QTY, ZERODHA_ZERO_QTY, PORTFOLIO_HEADER, PORTFOLIO_ROW,
  PORTFOLIO_MISSING_ISIN, PORTFOLIO_SECURITY_WITH_REPORT_WORD,
  PORTFOLIO_SECURITY_WITH_REPORT_WORD_VALID,
  PORTFOLIO_SECURITY_WITH_OLD_REPORT_WORD,
  PORTFOLIO_SECURITY_WITH_OLD_REPORT_WORD_VALID,
  PORTFOLIO_TOTAL_FUND, PORTFOLIO_TOTAL_FUND_NO_ISIN,
  PORTFOLIO_NEGATIVE_QTY, PORTFOLIO_ZERO_QTY,
  ZERODHA_NOISE, PORTFOLIO_NOISE, zerodhaMatrix, portfolioMatrix }
  from "./fixtures/import/holdings-noise.mjs";

test("an ISIN attempt is shaped like an ISIN, not a footer", () => {
  assert.equal(looksLikeIsin("INE00000001"), true);
  assert.equal(looksLikeIsin("INE000000001"), true);
  assert.equal(looksLikeIsin("TOTAL"), false);
  assert.equal(looksLikeIsin("Invested Value;"), false);
  assert.equal(looksLikeIsin("Printed on 26 Oct 2026"), false);
  assert.equal(looksLikeIsin("Page 1 of 2"), false);
  assert.equal(looksLikeIsin(""), false);
});

for (const [name, noise] of Object.entries(ZERODHA_NOISE)) {
  test(`Zerodha imports a ${name} instead of refusing`, () => {
    const parsed = parseZerodhaHoldings(zerodhaMatrix(noise),
      { file: "kite.csv", sheet: "Equity" });
    assert.equal(parsed.error, null, parsed.error || "");
    assert.equal(parsed.rows.length, 1);
    assert.deepEqual(parsed.unreadable, []);
  });
}

for (const [name, noise] of Object.entries(PORTFOLIO_NOISE)) {
  test(`DigiFinn imports a ${name} instead of refusing`, () => {
    const parsed = parsePortfolioMatrix(portfolioMatrix(noise), "holdings.xlsx", "Holdings");
    assert.equal(parsed.error, null, parsed.error || "");
    assert.equal(parsed.rows.length, 1);
    assert.deepEqual(parsed.unreadable, []);
  });
}

test("Zerodha still refuses a malformed ISIN among valid rows", () => {
  const parsed = parseZerodhaHoldings([
    ZERODHA_HEADER, ZERODHA_ROW, ["TESTBAD", "INE00000001", 10, 50],
  ], { file: "kite.csv", sheet: "Equity" });
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.unreadable.length, 1);
  assert.equal(parsed.unreadable[0].row, 3);
  assert.match(unreadableMessage(parsed, "kite.csv"), /row 3/);
});

test("DigiFinn still refuses a malformed ISIN among valid rows", () => {
  const parsed = parsePortfolioMatrix([
    PORTFOLIO_HEADER, PORTFOLIO_ROW,
    ["INE00000001", "9.50% TEST BOND 31 DEC 2027", "1 Jan 2025", 10, 100000],
  ], "holdings.xlsx", "Holdings");
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.unreadable.length, 1);
  assert.equal(parsed.unreadable[0].row, 3);
  assert.match(unreadableMessage(parsed, "holdings.xlsx"), /row 3/);
});

test("a value outside the IN prefix is report noise, so the row is skipped", () => {
  const parsed = parseZerodhaHoldings([
    ZERODHA_HEADER, ZERODHA_ROW, ["TESTBAD", "NOT-AN-ISIN", 10, 50],
  ], { file: "kite.csv", sheet: "Equity" });
  assert.equal(parsed.error, null);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.unreadable.length, 0);
  assert.equal(parsed.skipped, 1);
});

test("a shifted ISIN column skips every row and the no-holdings guard refuses the file", () => {
  const parsed = parseZerodhaHoldings([
    ZERODHA_HEADER, ["", ...ZERODHA_ROW],
  ], { file: "kite.csv", sheet: "Equity" });
  assert.equal(parsed.rows.length, 0);
  assert.equal(parsed.unreadable.length, 0);
  assert.equal(parsed.skipped, 1);
  assert.match(parsed.error, /kite\.csv/);
  assert.match(parsed.error, /no holdings were read/);
});

test("Zerodha skips a row with no ISIN, whatever its label and numbers", () => {
  const parsed = parseZerodhaHoldings([
    ZERODHA_HEADER, ZERODHA_ROW, ZERODHA_MISSING_ISIN,
  ], { file: "kite.csv", sheet: "Equity" });
  assert.equal(parsed.error, null);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.unreadable.length, 0);
  assert.equal(parsed.skipped, 1);
});

test("DigiFinn skips a row with no ISIN, whatever its label and numbers", () => {
  const parsed = parsePortfolioMatrix([
    PORTFOLIO_HEADER, PORTFOLIO_ROW, PORTFOLIO_MISSING_ISIN,
  ], "holdings.xlsx", "Holdings");
  assert.equal(parsed.error, null);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.unreadable.length, 0);
  assert.equal(parsed.skipped, 1);
});

test("Zerodha refuses a file whose every row lacks an ISIN", () => {
  const parsed = parseZerodhaHoldings([
    ZERODHA_HEADER,
    ["TESTMISSING", "", 25, 100],
    ["Printed on 26 Oct 2026", "", 70, ""],
  ], { file: "kite.csv", sheet: "Equity" });
  assert.equal(parsed.rows.length, 0);
  assert.equal(parsed.unreadable.length, 0);
  assert.match(parsed.error, /kite\.csv/);
  assert.match(parsed.error, /no holdings were read/);
});

test("DigiFinn refuses a file whose every row lacks an ISIN", () => {
  const parsed = parsePortfolioMatrix([
    PORTFOLIO_HEADER, PORTFOLIO_MISSING_ISIN, ["", "Page 1 of 2", "", 20, ""],
  ], "holdings.xlsx", "Holdings");
  assert.equal(parsed.rows.length, 0);
  assert.equal(parsed.unreadable.length, 0);
  assert.match(parsed.error, /holdings\.xlsx → Holdings/);
  assert.match(parsed.error, /no holdings were read/);
});

test("a file with only a malformed ISIN names the row in the error", () => {
  const parsed = parseZerodhaHoldings([
    ZERODHA_HEADER, ["TESTBAD", "INE00000001", 10, 50],
  ], { file: "kite.csv", sheet: "Equity" });
  assert.equal(parsed.rows.length, 0);
  assert.equal(parsed.unreadable.length, 1);
  assert.match(parsed.error, /Row 2: "ISIN" is not a readable ISIN/);
});

test("Zerodha imports HDFC Investment Trust with a valid ISIN", () => {
  const parsed = parseZerodhaHoldings([
    ZERODHA_HEADER, ZERODHA_SECURITY_WITH_REPORT_WORD_VALID,
  ], { file: "kite.csv", sheet: "Equity" });
  assert.equal(parsed.error, null);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.unreadable.length, 0);
});

test("Zerodha skips HDFC Investment Trust with a blank ISIN", () => {
  const parsed = parseZerodhaHoldings([
    ZERODHA_HEADER, ZERODHA_ROW, ZERODHA_SECURITY_WITH_REPORT_WORD,
  ], { file: "kite.csv", sheet: "Equity" });
  assert.equal(parsed.error, null);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.unreadable.length, 0);
});

test("Zerodha skips a real name with a blank ISIN and a quantity", () => {
  const parsed = parseZerodhaHoldings([
    ZERODHA_HEADER, ZERODHA_ROW, ZERODHA_SECURITY_WITH_OLD_REPORT_WORD,
  ], { file: "kite.csv", sheet: "Equity" });
  assert.equal(parsed.error, null);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.unreadable.length, 0);
});

test("Zerodha imports a real name that contains a report word with a valid ISIN", () => {
  const parsed = parseZerodhaHoldings([
    ZERODHA_HEADER, ZERODHA_SECURITY_WITH_OLD_REPORT_WORD_VALID,
  ], { file: "kite.csv", sheet: "Equity" });
  assert.equal(parsed.error, null);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.unreadable.length, 0);
});

test("Zerodha imports Total Return Fund with a valid ISIN", () => {
  const parsed = parseZerodhaHoldings([
    ZERODHA_HEADER, ZERODHA_TOTAL_FUND,
  ], { file: "kite.csv", sheet: "Equity" });
  assert.equal(parsed.error, null);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.unreadable.length, 0);
});

test("Zerodha skips Total Return Fund with a blank ISIN", () => {
  const parsed = parseZerodhaHoldings([
    ZERODHA_HEADER, ZERODHA_ROW, ZERODHA_TOTAL_FUND_NO_ISIN,
  ], { file: "kite.csv", sheet: "Equity" });
  assert.equal(parsed.error, null);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.unreadable.length, 0);
});

test("Zerodha refuses a negative quantity with a valid ISIN", () => {
  const parsed = parseZerodhaHoldings([
    ZERODHA_HEADER, ZERODHA_ROW, ZERODHA_NEGATIVE_QTY,
  ], { file: "kite.csv", sheet: "Equity" });
  assert.equal(parsed.rows.length, 0);
  assert.match(parsed.error, /row 3: "Quantity Available" is negative/);
  assert.equal(parsed.unreadable.length, 1);
  assert.equal(parsed.unreadable[0].row, 3);
});

test("DigiFinn imports HDFC Investment Trust with a valid ISIN", () => {
  const parsed = parsePortfolioMatrix([
    PORTFOLIO_HEADER, PORTFOLIO_SECURITY_WITH_REPORT_WORD_VALID,
  ], "holdings.xlsx", "Holdings");
  assert.equal(parsed.error, null);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.unreadable.length, 0);
});

test("DigiFinn skips HDFC Investment Trust with a blank ISIN", () => {
  const parsed = parsePortfolioMatrix([
    PORTFOLIO_HEADER, PORTFOLIO_ROW, PORTFOLIO_SECURITY_WITH_REPORT_WORD,
  ], "holdings.xlsx", "Holdings");
  assert.equal(parsed.error, null);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.unreadable.length, 0);
});

test("DigiFinn skips a real name with a blank ISIN and a quantity", () => {
  const parsed = parsePortfolioMatrix([
    PORTFOLIO_HEADER, PORTFOLIO_ROW, PORTFOLIO_SECURITY_WITH_OLD_REPORT_WORD,
  ], "holdings.xlsx", "Holdings");
  assert.equal(parsed.error, null);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.unreadable.length, 0);
});

test("DigiFinn imports a real name that contains a report word with a valid ISIN", () => {
  const parsed = parsePortfolioMatrix([
    PORTFOLIO_HEADER, PORTFOLIO_SECURITY_WITH_OLD_REPORT_WORD_VALID,
  ], "holdings.xlsx", "Holdings");
  assert.equal(parsed.error, null);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.unreadable.length, 0);
});

test("DigiFinn imports Total Return Fund with a valid ISIN", () => {
  const parsed = parsePortfolioMatrix([
    PORTFOLIO_HEADER, PORTFOLIO_TOTAL_FUND,
  ], "holdings.xlsx", "Holdings");
  assert.equal(parsed.error, null);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.unreadable.length, 0);
});

test("DigiFinn skips Total Return Fund with a blank ISIN", () => {
  const parsed = parsePortfolioMatrix([
    PORTFOLIO_HEADER, PORTFOLIO_ROW, PORTFOLIO_TOTAL_FUND_NO_ISIN,
  ], "holdings.xlsx", "Holdings");
  assert.equal(parsed.error, null);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.unreadable.length, 0);
});

test("DigiFinn refuses a negative quantity with a valid ISIN", () => {
  const parsed = parsePortfolioMatrix([
    PORTFOLIO_HEADER, PORTFOLIO_ROW, PORTFOLIO_NEGATIVE_QTY,
  ], "holdings.xlsx", "Holdings");
  assert.equal(parsed.rows.length, 0);
  assert.match(parsed.error, /row 3: "Qty" is negative/);
  assert.equal(parsed.unreadable.length, 1);
  assert.equal(parsed.unreadable[0].row, 3);
});

test("Zerodha keeps a zero quantity as a closed position", () => {
  const parsed = parseZerodhaHoldings([
    ZERODHA_HEADER, ZERODHA_ROW, ZERODHA_ZERO_QTY,
  ], { file: "kite.csv", sheet: "Equity" });
  assert.equal(parsed.error, null);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.unreadable.length, 0);
});

test("DigiFinn keeps a zero quantity as a closed position", () => {
  const parsed = parsePortfolioMatrix([
    PORTFOLIO_HEADER, PORTFOLIO_ROW, PORTFOLIO_ZERO_QTY,
  ], "holdings.xlsx", "Holdings");
  assert.equal(parsed.error, null);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.unreadable.length, 0);
});

const NEGATIVE = ["TESTNEG", "INE000000099", 10, -5];

test("a negative average price is a refusal with the sheet and row", () => {
  const parsed = parseZerodhaHoldings([ZERODHA_HEADER, ZERODHA_ROW, NEGATIVE],
    { file: "kite.xlsx", sheet: "Mutual Funds" });
  assert.equal(parsed.rows.length, 0);
  assert.match(parsed.error,
    /kite\.xlsx → Mutual Funds, row 3: "Average Price" is negative/);
  assert.equal(parsed.unreadable.length, 1);
  assert.equal(parsed.unreadable[0].row, 3);
  assert.equal(parsed.unreadable[0].column, "Average Price");
});

test("a sibling sheet with a negative average price refuses the workbook", () => {
  const fund = [ZERODHA_HEADER, NEGATIVE];
  const parsed = parseZerodhaHoldingsSheets([
    [ZERODHA_HEADER, ZERODHA_ROW], fund,
  ], ["Equity", "Mutual Funds"], { file: "kite.xlsx" });
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.unreadable.length, 1);
  assert.equal(parsed.unreadable[0].sheet, "Mutual Funds");
  assert.equal(parsed.unreadable[0].row, 2);
  const message = unreadableMessage(parsed, "kite.xlsx");
  assert.match(message, /"Mutual Funds" sheet/);
  assert.match(message, /row 2/);
  assert.match(message, /negative/);
});

test("a lone negative sheet keeps its specific error", () => {
  const parsed = parseZerodhaHoldingsSheets([[ZERODHA_HEADER, NEGATIVE]],
    ["Mutual Funds"], { file: "kite.xlsx" });
  assert.match(parsed.error, /Mutual Funds, row 2: "Average Price" is negative/);
  assert.doesNotMatch(parsed.error, /No equity holdings sheet found/);
});

test("a DigiFinn worksheet refusal names the sheet", () => {
  const parsed = parsePortfolioMatrix([
    PORTFOLIO_HEADER, PORTFOLIO_ROW,
    ["INE000000009", "9.00% TEST", "", "not-a-number", 100000],
  ], "holdings.xlsx", "Holdings");
  assert.match(parsed.error, /holdings\.xlsx → Holdings → Portfolio Report, row 3/);
  assert.match(parsed.error, /"Qty" is not a number/);
});

test("a DigiFinn worksheet unreadable ISIN names the sheet", () => {
  const parsed = parsePortfolioMatrix([
    PORTFOLIO_HEADER, PORTFOLIO_ROW,
    ["INE00000001", "9.50% TEST", "1 Jan 2025", 10, 100000],
  ], "holdings.xlsx", "Holdings");
  assert.equal(parsed.unreadable.length, 1);
  assert.equal(parsed.unreadable[0].sheet, "Holdings");
  assert.match(unreadableMessage(parsed, "holdings.xlsx"), /"Holdings" sheet/);
});

test("the inbox passes the DigiFinn worksheet name to the parser", () => {
  const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  assert.match(html, /let detectedSheetName = ""/);
  assert.match(html, /detectedSheetName = wb\.SheetNames\[index\]/);
  assert.match(html, /parsePortfolioMatrix\(detectedSheet, entry\.name, detectedSheetName\)/);
});
