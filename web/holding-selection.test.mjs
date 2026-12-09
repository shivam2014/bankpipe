import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import { makeStore } from "./db.js";
import { bulkDeleteHoldings, holdingDeleteBarText, holdingDeleteConfirmText,
  holdingSelectionSummary, selectedHoldings } from "./holding-selection.js";

const require = createRequire(import.meta.url);
const initSqlJs = require("./vendor/sql-wasm.js");
const SQL = await initSqlJs({
  locateFile: (f) => new URL(`./vendor/${f}`, import.meta.url).pathname,
});

async function seeded() {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "demat-1", label: "Demat", category: "demat",
    subtype: "equity", number: "IN99990001344321" });
  for (const [label, cost] of [["A", 1000], ["B", 2000], ["C", 3000]]) {
    store.upsertHolding("demat-1", { label, category: "bond", quantity: 1,
      cost_paise: cost, purchase_date: "2024-01-01" });
  }
  return store;
}

test("only rows on this account and ticked are selected, once each", async () => {
  const store = await seeded();
  const rows = store.listHoldings("demat-1");
  const ids = rows.map((row) => String(row.id));
  const picked = selectedHoldings([...rows, ...rows], [ids[0], ids[0], "999"]);
  assert.equal(picked.length, 1);
  const summary = holdingSelectionSummary(rows, new Set([ids[0], ids[2]]));
  assert.equal(summary.count, 2);
  assert.deepEqual(summary.ids.sort(), [ids[0], ids[2]].sort());
});

test("the bar and the confirm name the count", () => {
  assert.equal(holdingDeleteBarText(1), "Delete 1 holding");
  assert.equal(holdingDeleteBarText(3), "Delete 3 holdings");
  assert.match(holdingDeleteConfirmText(3), /^Delete 3 holdings\?/);
  assert.match(holdingDeleteConfirmText(3), /snapshot/i);
});

test("a multi-row delete takes one snapshot and removes every ticked row", async () => {
  const store = await seeded();
  const rows = store.listHoldings("demat-1");
  const snapshots = [];
  store.snapshotDb = async (label) => {
    snapshots.push(label);
    return { key: "snap", label };
  };
  const ids = rows.slice(0, 2).map((row) => String(row.id));
  const result = await bulkDeleteHoldings({ store, assetId: "demat-1", ids });
  assert.deepEqual(result.deleted, ids);
  assert.equal(result.failed, null);
  assert.deepEqual(snapshots, ["Before deleting 2 holdings"]);
  const left = store.listHoldings("demat-1");
  assert.equal(left.length, 1);
  assert.equal(String(left[0].id), String(rows[2].id));
});

test("a stale id is ignored and nothing is snapshotted when none remain", async () => {
  const store = await seeded();
  let snapshots = 0;
  store.snapshotDb = async () => { snapshots += 1; };
  const result = await bulkDeleteHoldings({ store, assetId: "demat-1",
    ids: ["999", "1000"] });
  assert.deepEqual(result.deleted, []);
  assert.equal(snapshots, 0);
  assert.equal(store.listHoldings("demat-1").length, 3);
});

test("a delete that fails stops and names the row still there", async () => {
  const store = {
    listHoldings: async () => [{ id: 1 }, { id: 2 }, { id: 3 }],
    snapshotDb: async () => ({ key: "snap" }),
    deleteHolding: async (id) => {
      if (String(id) === "2") throw new Error("disk full");
    },
  };
  const result = await bulkDeleteHoldings({ store, assetId: "demat-1",
    ids: ["1", "2", "3"] });
  assert.deepEqual(result.deleted, ["1"]);
  assert.equal(result.failed, "2");
  assert.deepEqual(result.remaining, ["3"]);
});

test("a failed snapshot deletes nothing", async () => {
  const deletes = [];
  const store = {
    listHoldings: async () => [{ id: 1 }, { id: 2 }],
    snapshotDb: async () => { throw new Error("quota"); },
    deleteHolding: async (id) => deletes.push(id),
  };
  const result = await bulkDeleteHoldings({ store, assetId: "demat-1",
    ids: ["1", "2"] });
  assert.deepEqual(result.deleted, []);
  assert.equal(result.blocked, "snapshot");
  assert.match(result.snapshotError, /quota/);
  assert.deepEqual(deletes, [], "no row is removed without a restore point");
});
