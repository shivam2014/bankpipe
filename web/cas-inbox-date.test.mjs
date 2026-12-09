// The inbox date policy, run with a real store. The page's pre-write meta patch
// is what the writer reads, so a planner-only test would miss the date moving
// before the plan compares it.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { listAccounts, listHoldings, makeStore, replaceHoldings, updateAccount,
  useDemoStore } from "./db.js";
import { casAccountAsOf, casInboxPostWriteMeta, casInboxPreWriteMeta,
  casReplacePlan, casRowStampDate, casSnapshotMetaAfter } from "./cas-apply.js";

const require = createRequire(import.meta.url);
const initSqlJs = require("./vendor/sql-wasm.js");
const SQL = await initSqlJs({
  locateFile: (f) => new URL(`./vendor/${f}`, import.meta.url).pathname,
});

const BO = "IN99990001344321";
const ISIN_A = "INE000000031";
const ISIN_B = "INE000000032";
const TODAY = "2026-12-10";

const metaOf = (account) => {
  if (!account?.meta) return {};
  if (typeof account.meta === "object") return account.meta;
  try { return JSON.parse(account.meta) || {}; } catch (e) { return {}; }
};

const row = (isin, quantity, asOf) => ({ security_id: isin, label: `TEST ${isin}`,
  category: "bond", quantity, cost_paise: quantity * 1000,
  value_paise: quantity * 10000, as_of: asOf });

const parsedFor = (asOf, quantity, isin = ISIN_A) => ({
  depository: "CDSL", demat: BO, asOf,
  accounts: [{ boId: BO, dpName: "Test DP",
    holdings: [{ isin, label: `TEST ${isin}`, kind: "bond", quantity,
      valuePaise: quantity * 10000, account: BO }] }],
  holdings: [{ isin, label: `TEST ${isin}`, kind: "bond", quantity,
    valuePaise: quantity * 10000, account: BO }],
  transactions: [], counts: { rows: 1, quarantined: 0 },
  printedTotalPaise: quantity * 10000,
});

async function freshStore(meta, rows) {
  const store = makeStore(SQL, null);
  await store.open();
  await store.createAccount({ id: "d1", label: "Demat · Test DP · …4321",
    category: "demat", subtype: "equity", type: "equity", number: BO,
    meta: JSON.stringify(meta) });
  if (rows.length) await store.replaceHoldings("d1", rows, "");
  await useDemoStore(store);
  return store;
}

// The page's order: patch the meta, run the writer's plan and row write, set the
// writer's meta, then run the post-write patch.
async function applyLikePage(parsed) {
  const account = (await listAccounts()).find((item) => item.id === "d1");
  const bundle = { family: "cas", asOf: parsed.asOf, base: { parsed },
    plan: { incomingAsOf: parsed.asOf } };
  const pre = casInboxPreWriteMeta(metaOf(account), bundle, bundle.plan);
  await updateAccount("d1", { meta: JSON.stringify(pre) });

  const before = (await listAccounts()).find((item) => item.id === "d1");
  const writerMeta = metaOf(before);
  const plan = casReplacePlan({ parsed, existing: await listHoldings("d1"),
    holdings: parsed.holdings, asOf: parsed.asOf,
    existingAsOf: casAccountAsOf(writerMeta), confirmed: true,
    assetId: "d1", accounts: [BO], route: true });
  // The old writer passed today as the row fallback; the helper must ignore it.
  await replaceHoldings("d1", plan.rows, casRowStampDate(parsed, TODAY),
    { caller: "test inbox CAS" });
  await updateAccount("d1", {
    meta: JSON.stringify(casSnapshotMetaAfter(writerMeta, parsed)) });

  const after = (await listAccounts()).find((item) => item.id === "d1");
  const post = casInboxPostWriteMeta(metaOf(after), bundle, { identityOnly: false });
  await updateAccount("d1", { meta: JSON.stringify(post) });

  const final = (await listAccounts()).find((item) => item.id === "d1");
  return { rows: await listHoldings("d1"), meta: metaOf(final) };
}

test("a newer CAS through the inbox replaces 10 units with 8", async () => {
  await freshStore({ holdings_source: "cas", holdings_as_of: "2026-10-01" },
    [row(ISIN_A, 10, "2026-10-01")]);
  const out = await applyLikePage(parsedFor("2026-11-05", 8));
  const live = out.rows.filter((item) => !item.disposed_at);
  assert.equal(live.length, 1);
  assert.equal(live[0].quantity, 8);
  assert.equal(out.meta.holdings_as_of, "2026-11-05");
  assert.equal(out.meta.holdings_source, "cas");
});

test("an older CAS through the inbox replaces a buy-only estimate", async () => {
  await freshStore({ holdings_source: "digifinn", holdings_as_of: "2026-11-04",
    holdings_provisional: "1" }, [row(ISIN_A, 3, "2026-11-04")]);
  const out = await applyLikePage(parsedFor("2026-10-31", 8));
  const live = out.rows.filter((item) => !item.disposed_at);
  assert.equal(live.length, 1);
  assert.equal(live[0].quantity, 8);
  assert.equal(out.meta.holdings_source, "cas");
  assert.equal(out.meta.holdings_as_of, "2026-10-31");
  assert.equal(out.meta.holdings_provisional, undefined,
    "the replaced estimate leaves no provisional flag");
});

test("an older CAS through the inbox leaves a newer account date", async () => {
  await freshStore({ holdings_source: "cas", holdings_as_of: "2026-11-05" },
    [row(ISIN_A, 10, "2026-11-05")]);
  const out = await applyLikePage(parsedFor("2026-10-31", 8));
  const live = out.rows.filter((item) => !item.disposed_at);
  assert.equal(live.length, 1);
  assert.equal(live[0].quantity, 10);
  assert.equal(out.meta.holdings_as_of, "2026-11-05");
});

test("an undated new row is stored without a date, not today", async () => {
  await freshStore({ holdings_source: "cas", holdings_as_of: "2026-11-05" },
    [row(ISIN_A, 10, "2026-11-05")]);
  const out = await applyLikePage(parsedFor("", 8, ISIN_B));
  const added = out.rows.find((item) => item.security_id === ISIN_B);
  const kept = out.rows.find((item) => item.security_id === ISIN_A);
  assert.equal(added.quantity, 8);
  assert.equal(added.as_of, "", "today is not the statement's date");
  assert.equal(kept.quantity, 10);
  assert.equal(out.meta.holdings_as_of, "2026-11-05");
});
