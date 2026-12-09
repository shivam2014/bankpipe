// Totals, headers, blank separators and footers sit under the table too. These
// checks keep the holding-shape rule honest: noise is skipped, a malformed ISIN
// still refuses, and a failed named sheet carries its sheet and row.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parsePortfolioMatrix } from "./digifinn-reports.js";
import { parseZerodhaHoldings, parseZerodhaHoldingsSheets } from "./zerodha.js";
import { unreadableMessage, isReportPhrase, isTotalLabel, isFooterPhrase }
  from "./table-schema.js";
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

test("a report phrase is the whole label, not a word inside a name", () => {
  assert.equal(isReportPhrase("HDFC SUMMARY INDUSTRIES"), false);
  assert.equal(isReportPhrase("HDFC INVESTMENT TRUST"), false);
  assert.equal(isReportPhrase("Summary"), true);
  assert.equal(isReportPhrase("This is a computer generated report"), true);
  assert.equal(isReportPhrase("Invested Value:"), true);
  assert.equal(isReportPhrase("Invested Value."), true);
  assert.equal(isReportPhrase("Invested Value;"), true);
});

test("a footer phrase names a report and carries a date", () => {
  assert.equal(isFooterPhrase("Report generated on 26 Oct 2026"), true);
  assert.equal(isFooterPhrase("Statement as on 26 Oct 2026"), true);
  assert.equal(isFooterPhrase("As of 26 Oct 2026"), true);
  assert.equal(isFooterPhrase("HDFC Investment Trust"), false);
  assert.equal(isFooterPhrase("9.50% TEST BOND 31 DEC 2030"), false);
});

test("any label that starts with a total prefix is a total", () => {
  assert.equal(isTotalLabel("Total Portfolio Worth"), true);
  assert.equal(isTotalLabel("Total Investment Value"), true);
  assert.equal(isTotalLabel("Sub Total"), true);
  assert.equal(isTotalLabel("Grand Total"), true);
  assert.equal(isTotalLabel("Portfolio Total"), true);
  assert.equal(isTotalLabel("HDFC Total Return Fund"), false);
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
    ZERODHA_HEADER, ZERODHA_ROW, ["TESTBAD", "NOT-AN-ISIN", 10, 50],
  ], { file: "kite.csv", sheet: "Equity" });
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.unreadable.length, 1);
  assert.equal(parsed.unreadable[0].row, 3);
  assert.match(unreadableMessage(parsed, "kite.csv"), /row 3/);
});

test("DigiFinn still refuses a malformed ISIN among valid rows", () => {
  const parsed = parsePortfolioMatrix([
    PORTFOLIO_HEADER, PORTFOLIO_ROW,
    ["NOT-AN-ISIN", "9.50% TEST BOND 31 DEC 2027", "1 Jan 2025", 10, 100000],
  ], "holdings.xlsx", "Holdings");
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.unreadable.length, 1);
  assert.equal(parsed.unreadable[0].row, 3);
  assert.match(unreadableMessage(parsed, "holdings.xlsx"), /row 3/);
});

test("Zerodha refuses a holding-shaped row with a blank ISIN", () => {
  const parsed = parseZerodhaHoldings([
    ZERODHA_HEADER, ZERODHA_ROW, ZERODHA_MISSING_ISIN,
  ], { file: "kite.csv", sheet: "Equity" });
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.unreadable.length, 1);
  assert.equal(parsed.unreadable[0].row, 3);
  const message = unreadableMessage(parsed, "kite.csv");
  assert.match(message, /row 3/);
  assert.match(message, /"ISIN" is empty, and an ISIN is required/);
});

test("DigiFinn refuses a holding-shaped row with a blank ISIN", () => {
  const parsed = parsePortfolioMatrix([
    PORTFOLIO_HEADER, PORTFOLIO_ROW, PORTFOLIO_MISSING_ISIN,
  ], "holdings.xlsx", "Holdings");
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.unreadable.length, 1);
  assert.equal(parsed.unreadable[0].row, 3);
  const message = unreadableMessage(parsed, "holdings.xlsx");
  assert.match(message, /"Holdings" sheet, row 3/);
  assert.match(message, /"ISIN" is empty, and an ISIN is required/);
});

test("Zerodha imports HDFC Investment Trust with a valid ISIN", () => {
  const parsed = parseZerodhaHoldings([
    ZERODHA_HEADER, ZERODHA_SECURITY_WITH_REPORT_WORD_VALID,
  ], { file: "kite.csv", sheet: "Equity" });
  assert.equal(parsed.error, null);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.unreadable.length, 0);
});

test("Zerodha refuses HDFC Investment Trust with a blank ISIN", () => {
  const parsed = parseZerodhaHoldings([
    ZERODHA_HEADER, ZERODHA_ROW, ZERODHA_SECURITY_WITH_REPORT_WORD,
  ], { file: "kite.csv", sheet: "Equity" });
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.unreadable.length, 1);
  assert.equal(parsed.unreadable[0].row, 3);
});

test("Zerodha refuses a real name that contains a report word with a blank ISIN", () => {
  const parsed = parseZerodhaHoldings([
    ZERODHA_HEADER, ZERODHA_ROW, ZERODHA_SECURITY_WITH_OLD_REPORT_WORD,
  ], { file: "kite.csv", sheet: "Equity" });
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.unreadable.length, 1);
  assert.equal(parsed.unreadable[0].row, 3);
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

test("Zerodha skips Total Return Fund with a blank ISIN as a total", () => {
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

test("DigiFinn refuses HDFC Investment Trust with a blank ISIN", () => {
  const parsed = parsePortfolioMatrix([
    PORTFOLIO_HEADER, PORTFOLIO_ROW, PORTFOLIO_SECURITY_WITH_REPORT_WORD,
  ], "holdings.xlsx", "Holdings");
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.unreadable.length, 1);
  assert.equal(parsed.unreadable[0].row, 3);
});

test("DigiFinn refuses a real name that contains a report word with a blank ISIN", () => {
  const parsed = parsePortfolioMatrix([
    PORTFOLIO_HEADER, PORTFOLIO_ROW, PORTFOLIO_SECURITY_WITH_OLD_REPORT_WORD,
  ], "holdings.xlsx", "Holdings");
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.unreadable.length, 1);
  assert.equal(parsed.unreadable[0].row, 3);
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

test("DigiFinn skips Total Return Fund with a blank ISIN as a total", () => {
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
    ["NOT-AN-ISIN", "9.50% TEST", "1 Jan 2025", 10, 100000],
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
