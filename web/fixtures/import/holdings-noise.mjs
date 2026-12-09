// Synthetic non-holding rows. Every name, ISIN and amount is invented; the
// real statements never enter the repository. These are the shapes an export
// prints around its table: totals, a blank separator, a repeated header and
// footers. A parser must skip them without refusing the file.

export const ZERODHA_HEADER = [
  "Symbol", "ISIN", "Quantity Available", "Average Price",
];
export const ZERODHA_ROW = ["TESTPOWER", "INE000000028", 70, 191.2386];

export const PORTFOLIO_HEADER = [
  "ISIN", "Bond Name", "Purchase date", "Qty", "Investment Value (₹)",
];
export const PORTFOLIO_ROW = [
  "INE000000001", "10.00% TEST BOND 31 DEC 2030", "23 Oct 2026", 10, 100000,
];

export const ZERODHA_NOISE = {
  "total in the name column": ["Total", "", 70, 191.2386],
  "grand total in the name column": ["Grand Total", "", 70, 191.2386],
  "portfolio total in the name column": ["Portfolio Total", "", 70, 191.2386],
  "sub total in the name column": ["Sub Total", "", 70, 191.2386],
  "total marker in the ISIN column": ["", "TOTAL", 70, 191.2386],
  "blank separator": [],
  "repeated header": [...ZERODHA_HEADER],
  "footer date with a number in the ISIN column":
    ["Report as on 26 Oct 2026", 20261026, "", ""],
  "footer date with a number in quantity": ["26 Oct 2026", "", 70, ""],
  "footer date with a number in average price": ["26 Oct 2026", "", "", 191.2386],
};

export const PORTFOLIO_NOISE = {
  "total in the name column": ["", "Total", "", 20, 200000],
  "grand total in the name column": ["", "Grand Total", "", 20, 200000],
  "portfolio total in the name column": ["", "Portfolio Total", "", 20, 200000],
  "sub total in the name column": ["", "Sub Total", "", 20, 200000],
  "total marker in the ISIN column": ["TOTAL", "", "", 20, 200000],
  "blank separator": [],
  "repeated header": [...PORTFOLIO_HEADER],
  "footer date with a number in the ISIN column":
    ["20261026", "Report as on 26 Oct 2026", "", 20, 200000],
  "footer date with a number in quantity": ["", "26 Oct 2026", "", 20, ""],
  "footer date with a number in investment value": ["", "26 Oct 2026", "", "", 200000],
};

export const zerodhaMatrix = (noise) => [ZERODHA_HEADER, ZERODHA_ROW, noise];
export const portfolioMatrix = (noise) => [PORTFOLIO_HEADER, PORTFOLIO_ROW, noise];
