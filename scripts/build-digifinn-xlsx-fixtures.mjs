#!/usr/bin/env node
// Builds the two synthetic DigiFinn XLSX fixtures the parser contract reads.
// The layouts mirror the portal's current exports; every name, account, ISIN
// and amount is invented. Run from the repository root:
//
//   node scripts/build-digifinn-xlsx-fixtures.mjs
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const XLSX = require("../web/vendor/xlsx.full.min.js");
const OUT = fileURLToPath(new URL("../web/fixtures/import/digifinn/", import.meta.url));

const serial = (iso) => {
  const [year, month, day] = iso.split("-").map(Number);
  return Math.round((Date.UTC(year, month - 1, day) - Date.UTC(1899, 11, 30)) / 86400000);
};
const B = "";

// The portfolio sheet: a holder preamble, then the five-column bond table.
const portfolio = [
  ["DIGIFINN - HOLDINGS REPORT", B, B, B, B],
  [B, B, B, B, B],
  ["Name", "TEST HOLDER THREE", B, B, B],
  ["Phone No.", "9999999999", B, B, B],
  ["Email", "one@example.test", B, B, B],
  ["Demat Account No.", "9999000000000001", B, B, B],
  ["PAN", "ABCDE1234F", B, B, B],
  ["As Of", "26 Oct 2026", B, B, B],
  ["Report Generation Date", "26 Oct 2026 18:30:00", B, B, B],
  [B, B, B, B, B],
  ["ISIN", "Bond Name", "Purchase date", "Qty", "Investment Value (₹)"],
  ["INE000000021", "10.00% TEST BOND C 31 DEC 2030", "23-Oct-2026", 10, 100000],
  ["INE000000022", "9.50% TEST BOND D 31 DEC 2027", "05-Nov-2026", 20, 200000],
  ["INE000000023", "8.75% TEST BOND E 30 JUN 2029", "15-Sep-2026", 5, 50000],
];

// The upcoming-cashflows sheet: the same five-column bond header repeated
// horizontally, a BUY row, then one monthly schedule per block.
const cashflow = [
  ["DIGIFINN - UPCOMING CASHFLOWS", B, B, B, B, B, B, B, B, B, B, B, B, B, B],
  [B, B, B, B, B, B, B, B, B, B, B, B, B, B, B],
  ["Expected Interest", B, B, B, "Expected Principal", B, B, B, "Total Expected Cashflow"],
  ["Total Expected Interest", B, 8325, B, "Total Expected Principal", B, 300000,
    B, "Total Expected Cashflow", B, 308325],
  [B, B, B, B, B, B, B, B, B, B, B],
  ["TDS", 0],
  [B], [B], [B], [B],
  [B, B, B, B, B, "TEST ISSUER ONE LIMITED", B, B, B, B, "TEST ISSUER TWO LIMITED"],
  [B, B, B, B, B, "Issuer Name", "ISIN", "Maturity Date", "Coupon", "Frequency",
    "Issuer Name", "ISIN", "Maturity Date", "Coupon", "Frequency"],
  [B, B, B, B, B, "TEST ISSUER ONE LIMITED", "INE000000031", serial("2030-12-31"),
    0.105, "Monthly", "TEST ISSUER TWO LIMITED", "INE000000032", serial("2027-06-30"),
    0.095, "Quarterly"],
  [B, B, B, B, B, "Date", "Amount", "Accrued Interest", "Settlement Amount", "Quantity",
    "Date", "Amount", "Accrued Interest", "Settlement Amount", "Quantity"],
  [B, B, B, B, "BUY", serial("2026-01-15"), 100000, 0, 100000, 10,
    serial("2025-03-01"), 200000, 0, 200000, 20],
  [B, B, B, B, "SELL", B, B, B, B, B, B, B, B, B, B],
  ["Month", "Total Interest", "Total Principal", "Total Payment", "Status",
    "Interest", "TDS", "Interest After TDS", "Principal", "Total",
    "Interest", "TDS", "Interest After TDS", "Principal", "Total"],
  [serial("2026-11-30"), 2775, 0, 2775, "Due", 875, 0, 875, 0, 875, 1900, 0, 1900, 0, 1900],
  [serial("2026-12-31"), 875, 100000, 100875, "Due", 875, 0, 875, 100000, 100875,
    B, B, B, B, B],
  [serial("2027-01-31"), 875, 0, 875, "Due", 875, 0, 875, 0, 875, B, B, B, B, B],
  [serial("2027-03-31"), 1900, 0, 1900, "Due", B, B, B, B, B, 1900, 0, 1900, 0, 1900],
  [serial("2027-06-30"), 1900, 200000, 201900, "Due", B, B, B, B, B,
    1900, 0, 1900, 200000, 201900],
];

const write = (file, sheet, matrix) => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(matrix), sheet);
  const bytes = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  const path = `${OUT}${file}`;
  writeFileSync(path, bytes);
  console.log(`${path} · ${matrix.length} rows`);
};

write("holdings-report.xlsx", "TEST HOLDER THREE", portfolio);
write("upcoming-cashflows.xlsx", "UPCOMING CASHFLOWS", cashflow);
