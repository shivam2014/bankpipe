// The Day view is one day of the ledger. It reads the store the account and
// transaction screens write, so a row deleted or corrected there cannot linger
// on the day. These tests lift the page's own renderer out of index.html and
// run it against a real SQLite store. Synthetic rows only.

import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { makeStore } from "./db.js";
import { escapeHtml as esc } from "./escape.js";

const require = createRequire(import.meta.url);
const initSqlJs = require("./vendor/sql-wasm.js");
const SQL = await initSqlJs({
  locateFile: (f) => new URL(`./vendor/${f}`, import.meta.url).pathname,
});

const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const between = (start, end) => {
  const from = html.indexOf(start);
  const to = html.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `could not read ${start} … ${end}`);
  return html.slice(from, to);
};

// The formatter chain and the renderer are the page's own source, not a copy.
// Only the store is injected, so the test can write a row, delete it, and read
// exactly what the screen would show.
function dayRenderer(day = "2024-04-02") {
  const inr = between("const inr = (p) => {", "const compact =");
  const fmt = between("const money =", "const paiseOrNull =");
  const render = between("async function renderRealDay", "window.bpDay =");
  return new Function("window", "esc",
    `const DATA = { currency: "₹" };\n${inr}\n${fmt}\n${render}\nreturn renderRealDay;`,
  )({ bpState: { day } }, esc);
}

// renderDay itself, with the store loader and the unlock screen passed in. A
// locked database must leave the passphrase prompt, not paint an error over it.
function dayPage(renderRealDay) {
  const state = { host: { innerHTML: "Unlock BankPipe" }, unlocks: 0 };
  const day = between("function renderDay()", "async function renderRealDay");
  const current = {};
  const render = new Function(
    "window", "document", "esc", "bpStoreModule", "showDbUnlock", "renderRealDay",
    "bpCurrentEntry",
    `${day}\nreturn renderDay;`,
  )({ bpState: {} }, { getElementById: () => state.host }, esc,
    async () => ({}), () => { state.unlocks += 1; }, renderRealDay, current);
  return { render, state };
}

const rows = [
  { date: "2024-04-02", amount: 100000, balance: 1100000, description: "SALARY CR" },
  { date: "2024-04-02", amount: -25000, balance: 1075000, description: "COFFEE" },
  { date: "2024-04-03", amount: -1000, balance: 1074000, description: "OTHER DAY" },
];

async function storeWithRows() {
  const store = makeStore(SQL, null);
  await store.open();
  store.importRows("test-bank", rows);
  return store;
}

const dayFacts = (store) =>
  store.searchFacts({ from: "2024-04-02", to: "2024-04-02", limit: 2000 }).rows;

test("a row deleted from the store is gone from the day", async () => {
  const store = await storeWithRows();
  const coffee = dayFacts(store).find((row) => row.description === "COFFEE");
  assert.ok(coffee, "the row is in the store before it is deleted");
  store.deleteFact(coffee.id);

  const render = dayRenderer();
  const host = { innerHTML: "" };
  await render(host, store);

  assert.doesNotMatch(host.innerHTML, /COFFEE/, "the deleted row is not drawn");
  assert.match(host.innerHTML, /SALARY CR/, "the rows still held are drawn");
  assert.match(host.innerHTML, /1 transaction,/, "the day's count follows the store");
});

test("an amount corrected in the store changes the day's total", async () => {
  const store = await storeWithRows();
  const salary = dayFacts(store).find((row) => row.description === "SALARY CR");
  store.updateFact(salary.id, { amount_paise: 175000 });

  const render = dayRenderer();
  const host = { innerHTML: "" };
  await render(host, store);

  assert.match(host.innerHTML, /1,750\.00/, "the corrected amount is drawn");
  assert.match(host.innerHTML, /1,500\.00/, "the net follows the corrected amount");
});

test("an undated row's day link does not turn into the whole ledger", async () => {
  const store = await storeWithRows();
  store.importRows("test-bank", [
    { date: "", amount: -500, balance: 1073500, description: "NO DATE ROW" },
  ]);

  const render = dayRenderer("");
  const host = { innerHTML: "" };
  await render(host, store);

  assert.match(host.innerHTML, /NO DATE ROW/, "the undated row is drawn");
  assert.doesNotMatch(host.innerHTML, /SALARY CR/, "dated rows are not drawn");
});

test("a locked database leaves the unlock screen on the day", async () => {
  const { render, state } = dayPage(async () => {
    const locked = new Error("database is locked");
    locked.code = "locked";
    throw locked;
  });
  render();
  await new Promise((done) => setTimeout(done, 0));
  assert.equal(state.unlocks, 1, "the passphrase prompt is asked for");
  assert.equal(state.host.innerHTML, "Unlock BankPipe",
    "the unlock screen is not painted over");
});

test("a day render that loses the screen does not paint over it", async () => {
  let current = true;
  const store = {
    searchFacts: async () => {
      current = false;
      return { rows: [{ account: "test-bank", date: "2024-04-02",
        description: "SALARY CR", amount: 100000, balance: 1100000 }],
        totals: { n: 1, inn: 100000, out: 0 } };
    },
  };
  const render = dayRenderer();
  const host = { innerHTML: "settings screen" };
  await render(host, store, () => current);

  assert.equal(host.innerHTML, "settings screen", "the new screen is untouched");
});

test("the page keeps no second ledger in localStorage", () => {
  assert.doesNotMatch(html, /function saveTxns/);
  assert.doesNotMatch(html, /JSON\.parse\(localStorage\.getItem\("bankpipe\.txns\.v1"\)/);
});
