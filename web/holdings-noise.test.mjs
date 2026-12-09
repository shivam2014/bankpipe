// Totals, headers, blank separators and footers sit under the table too. These
// checks keep the holding-shape rule honest: noise is skipped, a malformed ISIN
// still refuses, and a failed named sheet carries its sheet and row.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parsePortfolioMatrix } from "./digifinn-reports.js";
import { parseZerodhaHoldings, parseZerodhaHoldingsSheets } from "./zerodha.js";
import { unreadableMessage } from "./table-schema.js";
import { ZERODHA_HEADER, ZERODHA_ROW, PORTFOLIO_HEADER, PORTFOLIO_ROW,
  ZERODHA_NOISE, PORTFOLIO_NOISE, zerodhaMatrix, portfolioMatrix }
  from "./fixtures/import/holdings-noise.mjs";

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
