#!/usr/bin/env node
// Loads the real Import screen in headless Chrome, drops XLSX files through
// the file input, and reads the fate line back. This is the page-level check
// the static import test cannot give: the reader, the planner and the render
// all run as they do for a person.
//
//   node scripts/check-import-drop.mjs
//   node scripts/check-import-drop.mjs --dir ~/Downloads --out build/import-drop.png
//
// The default drops the two synthetic DigiFinn fixtures and seeds the account
// their preamble prints. --dir reads the four-file set by name, seeds one demat
// per holdings report from its preamble, and uses each cashflow report's ISINs
// to decide which account it should reach. Bytes are read here and passed into
// the page; nothing is uploaded and nothing is written to the repository.
//
// It fails on a page error, a file with no fate, a fate that waits or refuses,
// a fate that names the wrong account, or a queue with no row.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { capture, freePort, sleep } from "./render-shot.mjs";

const require = createRequire(import.meta.url);
const XLSX = require("../web/vendor/xlsx.full.min.js");
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const FIXTURES = join(ROOT, "web/fixtures/import/digifinn");
const HELP = `usage: node scripts/check-import-drop.mjs [--dir <folder>] [--out <png>]

  --dir  a folder with holdings-report.xlsx, holdings-report-2.xlsx,
         upcoming-cashflows.xlsx and upcoming-cashflows-2.xlsx
  --out  where the screenshot goes, default a temp file
`;

const text = (value) => String(value ?? "").trim();
const tail = (value) => String(value || "").replace(/\s+/g, "").slice(-4);

function parseArgs(argv) {
  const args = { dir: "", out: "" };
  for (let at = 0; at < argv.length; at += 1) {
    const flag = argv[at];
    if (flag === "--help" || flag === "-h") return { help: true };
    if (flag === "--dir" || flag === "--out") {
      const value = argv[at + 1];
      if (!value) throw new Error(`${flag} needs a value`);
      args[flag.slice(2)] = resolve(value);
      at += 1;
      continue;
    }
    throw new Error(`unknown argument ${flag}`);
  }
  return args;
}

function sheetRows(path) {
  const book = XLSX.read(readFileSync(path), { type: "buffer" });
  return XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]],
    { header: 1, raw: true, defval: "" });
}

function preamble(rows) {
  const found = {};
  const wanted = { "name": "holder", "demat account no.": "demat",
    "demat account no": "demat", "as of": "asOf" };
  for (const row of rows.slice(0, 16)) {
    for (let at = 0; at < row.length; at += 1) {
      const kind = wanted[text(row[at]).toLowerCase()];
      if (!kind || found[kind]) continue;
      const value = row.slice(at + 1).map(text).find(Boolean);
      if (value) found[kind] = value;
    }
  }
  return found;
}

function holdingsRows(rows) {
  const header = rows.findIndex((row) =>
    row.some((cell) => text(cell).toLowerCase() === "isin"));
  if (header === -1) return [];
  const heads = rows[header].map((cell) => text(cell).toLowerCase());
  const column = (...names) => heads.findIndex((head) => names.includes(head));
  const isin = column("isin");
  const label = column("bond name", "name");
  const qty = column("qty", "quantity");
  const value = column("investment value (₹)", "investment value", "value");
  const bought = column("purchase date");
  const out = [];
  for (const row of rows.slice(header + 1)) {
    const id = text(row[isin]).toUpperCase();
    if (!/^IN[A-Z0-9]{10}$/.test(id)) continue;
    const amount = Number(String(row[value]).replace(/[^0-9.]/g, ""));
    out.push({
      security_id: id, label: text(row[label]), category: "bond",
      quantity: Number(row[qty]) || 0,
      value_paise: Number.isFinite(amount) ? Math.round(amount * 100) : null,
      purchase_date: text(row[bought]), as_of: "",
      value_source: "cas", source: "cas",
    });
  }
  return out;
}

function cashflowIsins(rows) {
  const found = new Set();
  for (const row of rows) {
    for (const cell of row) {
      const value = text(cell).toUpperCase();
      if (/^IN[A-Z0-9]{10}$/.test(value)) found.add(value);
    }
  }
  return found;
}

function accountSeed(identity) {
  const number = text(identity.demat).replace(/\s+/g, "");
  const last = number.slice(-4);
  return {
    id: `demat-digifinn-${last}`,
    label: `Demat · DigiFinn · …${last}`,
    bank: "DigiFinn",
    category: "demat", subtype: "equity", type: "equity",
    number,
    holder: identity.holder || "",
    meta: JSON.stringify({ depository: "CDSL", dp: "DigiFinn",
      holdings_source: "cas", holdings_as_of: identity.asOf || "" }),
  };
}

function fileOf(path, name = path.split("/").pop()) {
  return { name, base64: readFileSync(path).toString("base64") };
}

// Two files, one account: the smallest drop that reaches the planner's
// source-pending branch and the fate line.
function defaultCase() {
  const holdingsPath = join(FIXTURES, "holdings-report.xlsx");
  const cashPath = join(FIXTURES, "upcoming-cashflows.xlsx");
  const identity = preamble(sheetRows(holdingsPath));
  const account = accountSeed(identity);
  return {
    accounts: [{ account, asOf: identity.asOf || "",
      rows: holdingsRows(sheetRows(holdingsPath)) }],
    files: [
      { ...fileOf(holdingsPath), expect: tail(account.number) },
      { ...fileOf(cashPath), expect: tail(account.number),
        bundledInto: "holdings-report.xlsx" },
    ],
  };
}

// The owner's four-file set, read from a folder the caller controls. Accounts
// and holdings come from each holdings report; each cashflow file is expected
// to reach the account whose holdings carry most of its ISINs.
function dirCase(folder) {
  const holdingsPaths = ["holdings-report.xlsx", "holdings-report-2.xlsx"]
    .map((name) => join(folder, name));
  const cashPaths = ["upcoming-cashflows.xlsx", "upcoming-cashflows-2.xlsx"]
    .map((name) => join(folder, name));
  const reports = holdingsPaths.map((path) => {
    const rows = sheetRows(path);
    const identity = preamble(rows);
    const account = accountSeed(identity);
    return { path, rows, identity, account,
      isins: new Set(holdingsRows(rows).map((row) => row.security_id)) };
  });
  const files = [];
  for (const report of reports) {
    if (!report.account.number) {
      throw new Error(`${report.path} prints no demat account in its preamble`);
    }
    files.push({ ...fileOf(report.path), expect: tail(report.account.number) });
  }
  for (const path of cashPaths) {
    const isins = cashflowIsins(sheetRows(path));
    const scored = reports.map((report) => ({
      report, hits: [...isins].filter((isin) => report.isins.has(isin)).length,
    })).sort((a, b) => b.hits - a.hits);
    const best = scored[0];
    if (!best?.hits) {
      throw new Error(`${path} shares no ISIN with either holdings report`);
    }
    if (scored[1] && scored[1].hits === best.hits) {
      throw new Error(`${path} overlaps both holdings reports equally`);
    }
    const holder = files.find((file) => file.name === best.report.path.split("/").pop());
    files.push({ ...fileOf(path), expect: tail(best.report.account.number),
      bundledInto: holder?.name || "" });
  }
  return {
    accounts: reports.map((report) => ({
      account: report.account, asOf: report.identity.asOf || "",
      rows: holdingsRows(report.rows).map((row) => ({
        ...row, as_of: report.identity.asOf || "",
      })),
    })),
    files,
  };
}

function pageScript(accounts, files) {
  return `(async () => {
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
  const failures = [];
  window.addEventListener("error", (event) =>
    failures.push(String(event.message || event.error || "page error")));
  window.addEventListener("unhandledrejection", (event) =>
    failures.push(String(event.reason?.message || event.reason || "rejection")));
  try {
    const store = await import("./db.js");
    await store.clearAll();
    for (const seed of ${JSON.stringify(accounts)}) {
      await store.createAccount(seed.account);
      if (seed.rows.length) {
        await store.replaceHoldings(seed.account.id, seed.rows, seed.asOf || "");
      }
    }
    go("import");
    await sleep(900);
    const input = document.getElementById("import-inbox-files");
    const transfer = new DataTransfer();
    for (const file of ${JSON.stringify(files.map(({ name, base64 }) => ({ name, base64 })) )}) {
      const bytes = Uint8Array.from(atob(file.base64), (char) => char.charCodeAt(0));
      transfer.items.add(new File([bytes], file.name,
        { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
    }
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
    for (let at = 0; at < 80; at += 1) {
      await sleep(250);
      const state = window.bpImportInbox;
      const busy = state.entries.some((entry) =>
        entry.status === "reading" || entry.status === "preparing");
      if (state.entries.length === ${files.length} && !busy && !state.preparing) break;
    }
    await sleep(500);
    const line = (node) => (node?.textContent || "").replace(/\\s+/g, " ").trim();
    const fates = [...document.querySelectorAll("#import-fates .import-fates-line")]
      .map((node) => {
        const state = node.querySelector(".import-fates-state");
        return {
          name: line(node.querySelector(".import-fates-name")),
          state: [...(state?.classList || [])]
            .filter((name) => name !== "import-fates-state")[0] || "",
          text: line(state),
        };
      });
    const rows = [...document.querySelectorAll("#import-inbox-host .import-row")]
      .map((node) => ({
        account: line(node.querySelector(".import-row-account")),
        pill: line(node.querySelector(".import-row-pill")),
      }));
    return JSON.stringify({
      failures, fates, rows,
      entries: window.bpImportInbox.entries.map((entry) =>
        ({ name: entry.name, status: entry.status })),
    });
  } catch (error) {
    return JSON.stringify({ failures: [...failures, String(error?.message || error)],
      fates: [], rows: [], entries: [] });
  }
})()`;
}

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
  throw new Error("web/server.mjs did not answer");
}

function judge({ files }, state) {
  const wrong = [];
  if (state.failures.length) wrong.push(...state.failures);
  if (state.fates.length !== files.length) {
    wrong.push(`${state.fates.length} fate line(s) for ${files.length} file(s)`);
  }
  if (!state.rows.length) wrong.push("the queue drew no row");
  for (const file of files) {
    const fate = state.fates.find((line) => line.name === file.name);
    if (!fate) { wrong.push(`${file.name} has no fate`); continue; }
    if (fate.state === "account") wrong.push(`${file.name} is waiting: ${fate.text}`);
    if (fate.state === "refused") wrong.push(`${file.name} was refused: ${fate.text}`);
    const named = fate.text.includes(file.expect);
    const bundled = file.bundledInto
      && fate.text.includes(`Bundled into ${file.bundledInto}`);
    if (!named && !bundled) {
      wrong.push(`${file.name} does not name …${file.expect}: ${fate.text}`);
    }
  }
  return wrong;
}

let args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  console.error(HELP);
  process.exit(1);
}
if (args.help) {
  process.stdout.write(HELP);
  process.exit(0);
}

const testCase = args.dir ? dirCase(args.dir) : defaultCase();
const work = mkdtempSync(join(tmpdir(), "bankpipe-import-drop-"));
const script = join(work, "page.js");
const out = args.out || join(tmpdir(), "bankpipe-import-drop.png");
writeFileSync(script, pageScript(testCase.accounts, testCase.files));
const server = await startServer();
try {
  const result = await capture({
    page: `http://127.0.0.1:${server.port}/?demo=1`, out, script,
    wait: 1500, width: 1280, height: 1400, theme: "light",
  });
  const state = JSON.parse(result.value);
  const wrong = judge(testCase, state);
  for (const line of state.fates) console.log(`${line.name}: ${line.text}`);
  if (wrong.length) {
    throw new Error(`import drop is not the state that was asked for:\n  ${wrong.join("\n  ")}\n`
      + `  entries: ${JSON.stringify(state.entries)}`);
  }
  console.log(`${testCase.files.length} file(s), ${state.rows.length} row(s), no page error`);
  console.log(out);
} finally {
  server.child.kill();
  rmSync(work, { recursive: true, force: true });
}
