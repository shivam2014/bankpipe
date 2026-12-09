// Synthetic non-holding rows. Every name, ISIN and amount is invented; the
// real statements never enter the repository. These are the shapes an export
// prints around its table: totals, a blank separator, a repeated header and
// footers. A parser must skip them without refusing the file. The named rows
// below are the holding-shaped cases the parser must refuse.

export const ZERODHA_HEADER = [
  "Symbol", "ISIN", "Quantity Available", "Average Price",
];
export const ZERODHA_ROW = ["TESTPOWER", "INE000000028", 70, 191.2386];
export const ZERODHA_MISSING_ISIN = ["TESTMISSING", "", 25, 100];
export const ZERODHA_SECURITY_WITH_REPORT_WORD = ["HDFC INVESTMENT TRUST", "", 25, 100];
export const ZERODHA_SECURITY_WITH_REPORT_WORD_VALID =
  ["HDFC INVESTMENT TRUST", "INE000000028", 70, 191.2386];
export const ZERODHA_SECURITY_WITH_OLD_REPORT_WORD =
  ["HDFC SUMMARY INDUSTRIES", "", 25, 100];
export const ZERODHA_SECURITY_WITH_OLD_REPORT_WORD_VALID =
  ["HDFC SUMMARY INDUSTRIES", "INE000000028", 70, 191.2386];
export const ZERODHA_TOTAL_FUND = ["Total Return Fund", "INE000000028", 70, 191.2386];
export const ZERODHA_TOTAL_FUND_NO_ISIN = ["Total Return Fund", "", 70, 191.2386];
export const ZERODHA_NEGATIVE_QTY = ["TESTNEG", "INE000000099", -5, 100];
export const ZERODHA_ZERO_QTY = ["TESTZERO", "INE000000010", 0, 100];

export const PORTFOLIO_HEADER = [
  "ISIN", "Bond Name", "Purchase date", "Qty", "Investment Value (₹)",
];
export const PORTFOLIO_ROW = [
  "INE000000001", "10.00% TEST BOND 31 DEC 2030", "23 Oct 2026", 10, 100000,
];
export const PORTFOLIO_MISSING_ISIN = [
  "", "10.00% TEST BOND 31 DEC 2030", "23 Oct 2026", 25, 100000,
];
export const PORTFOLIO_SECURITY_WITH_REPORT_WORD = [
  "", "HDFC INVESTMENT TRUST", "23 Oct 2026", 25, 100000,
];
export const PORTFOLIO_SECURITY_WITH_REPORT_WORD_VALID = [
  "INE000000028", "HDFC INVESTMENT TRUST", "23 Oct 2026", 70, 100000,
];
export const PORTFOLIO_SECURITY_WITH_OLD_REPORT_WORD = [
  "", "HDFC SUMMARY INDUSTRIES 2030", "23 Oct 2026", 25, 100000,
];
export const PORTFOLIO_SECURITY_WITH_OLD_REPORT_WORD_VALID = [
  "INE000000028", "HDFC SUMMARY INDUSTRIES 2030", "23 Oct 2026", 70, 100000,
];
export const PORTFOLIO_TOTAL_FUND = [
  "INE000000028", "Total Return Fund", "23 Oct 2026", 70, 100000,
];
export const PORTFOLIO_TOTAL_FUND_NO_ISIN = [
  "", "Total Return Fund", "23 Oct 2026", 70, 100000,
];
export const PORTFOLIO_NEGATIVE_QTY = [
  "INE000000099", "9.00% TEST BOND 31 DEC 2027", "", -5, 100000,
];
export const PORTFOLIO_ZERO_QTY = [
  "INE000000010", "9.00% TEST BOND 31 DEC 2027", "", 0, 100000,
];

export const ZERODHA_NOISE = {
  "total in the name column": ["Total", "", 70, 191.2386],
  "grand total in the name column": ["Grand Total", "", 70, 191.2386],
  "portfolio total in the name column": ["Portfolio Total", "", 70, 191.2386],
  "sub total in the name column": ["Sub Total", "", 70, 191.2386],
  "total marker in the ISIN column": ["", "TOTAL", 70, 191.2386],
  "multi-word total in the ISIN column": ["", "Total Investment Value", 70, 191.2386],
  "total label outside the old word list": ["", "Total Portfolio Worth", 70, 191.2386],
  "text-only footer in the ISIN column":
    ["", "This is a computer generated report", "", ""],
  "summary block with Invested Value in the ISIN column":
    ["Summary", "Invested Value", 100000, 120000],
  "report label with a trailing colon":
    ["Summary", "Invested Value:", 100000, 120000],
  "report label with a trailing semicolon":
    ["Summary", "Invested Value;", 100000, 120000],
  "footer phrase with a report word and a date":
    ["Report generated on 26 Oct 2026", "", 70, ""],
  "footer phrase as of a date":
    ["As of 26 Oct 2026", "", 70, ""],
  "printed-on footer with a quantity":
    ["Printed on 26 Oct 2026", "", 70, ""],
  "page footer with a quantity":
    ["Page 1 of 2", "", 70, ""],
  "blank separator": [],
  "repeated header": [...ZERODHA_HEADER],
  "footer date with a number in the ISIN column":
    ["Report as on 26 Oct 2026", 20261026, "", ""],
  "footer date with a number in quantity": ["26 Oct 2026", "", 70, ""],
  "footer date with a number in average price": ["26 Oct 2026", "", "", 191.2386],
  "report phrase name with a quantity":
    ["This is a computer generated report", "", 25, 100],
  "security name with only a total number": ["TESTMISSING", "", "", 100],
};

export const PORTFOLIO_NOISE = {
  "total in the name column": ["", "Total", "", 20, 200000],
  "grand total in the name column": ["", "Grand Total", "", 20, 200000],
  "portfolio total in the name column": ["", "Portfolio Total", "", 20, 200000],
  "sub total in the name column": ["", "Sub Total", "", 20, 200000],
  "total marker in the ISIN column": ["TOTAL", "", "", 20, 200000],
  "multi-word total in the ISIN column":
    ["Total Investment Value", "", "", 20, 200000],
  "total label outside the old word list":
    ["Total Portfolio Worth", "", "", 20, 200000],
  "text-only footer in the ISIN column":
    ["This is a computer generated report", "", "", "", ""],
  "summary block with Invested Value in the ISIN column":
    ["Invested Value", "Summary", "", 100000, 120000],
  "report label with a trailing colon":
    ["Invested Value:", "Summary", "", 100000, 120000],
  "report label with a trailing semicolon":
    ["Invested Value;", "Summary", "", 100000, 120000],
  "footer phrase with a report word and a date":
    ["", "Report generated on 26 Oct 2026", "", 20, ""],
  "footer phrase as of a date":
    ["", "As of 26 Oct 2026", "", 20, ""],
  "printed-on footer with a quantity":
    ["", "Printed on 26 Oct 2026", "", 20, ""],
  "page footer with a quantity":
    ["", "Page 1 of 2", "", 20, ""],
  "blank separator": [],
  "repeated header": [...PORTFOLIO_HEADER],
  "footer date with a number in the ISIN column":
    ["20261026", "Report as on 26 Oct 2026", "", 20, 200000],
  "footer date with a number in quantity": ["", "26 Oct 2026", "", 20, ""],
  "footer date with a number in investment value": ["", "26 Oct 2026", "", "", 200000],
  "report phrase name with a quantity":
    ["", "This is a computer generated report", "", 25, 100000],
  "security name with only a total number":
    ["", "10.00% TEST BOND 31 DEC 2030", "", "", 200000],
};

export const zerodhaMatrix = (noise) => [ZERODHA_HEADER, ZERODHA_ROW, noise];
export const portfolioMatrix = (noise) => [PORTFOLIO_HEADER, PORTFOLIO_ROW, noise];
