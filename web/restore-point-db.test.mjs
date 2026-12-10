import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import { makeStore, snapshotStoredDb, importSealedDb, listDbSnapshots,
  sealedDbInfo } from "./db.js";
import { sealBytes } from "./dbatrest.js";
import { isRestorePointError } from "./restore-point.js";

const require = createRequire(import.meta.url);
const initSqlJs = require("./vendor/sql-wasm.js");
// The browser loads this script tag as a global; the test supplies the same.
globalThis.initSqlJs = initSqlJs;
const SQL = await initSqlJs({
  locateFile: (f) => new URL(`./vendor/${f}`, import.meta.url).pathname,
});

// The smallest IndexedDB surface db.js uses: one object store of blobs, with
// get, put, getAllKeys and delete. Requests answer on a later tick, the way the
// real store does, so the callbacks are attached before they fire.
function memoryIdb() {
  const blobs = new Map();
  const calls = [];
  let failPut = () => false;
  const database = {
    createObjectStore() {},
    transaction() {
      return {
        objectStore() {
          return {
            get(key) {
              const req = {};
              setTimeout(() => {
                req.result = blobs.get(key) ?? null;
                req.onsuccess?.();
              }, 0);
              return req;
            },
            put(value, key) {
              if (failPut(key)) throw new Error("QuotaExceededError");
              blobs.set(key, value);
              calls.push({ op: "put", key });
            },
            getAllKeys() {
              const req = {};
              setTimeout(() => {
                req.result = [...blobs.keys()];
                req.onsuccess?.();
              }, 0);
              return req;
            },
            delete(key) {
              blobs.delete(key);
              calls.push({ op: "delete", key });
            },
          };
        },
        set oncomplete(fn) {
          setTimeout(fn, 0);
        },
        set onerror(fn) {
          this._onerror = fn;
        },
      };
    },
  };
  return {
    indexedDB: {
      open() {
        const req = {};
        setTimeout(() => {
          req.result = database;
          req.onupgradeneeded?.();
          req.onsuccess?.();
        }, 0);
        return req;
      },
    },
    calls,
    seed(key, value) { blobs.set(key, value); },
    read(key) { return blobs.get(key); },
    failOn(fn) { failPut = fn; },
  };
}

function bytesOf(value) {
  if (!value) return "";
  return Array.from(new Uint8Array(value.buffer || value)).join(",");
}

async function sealedDatabase(passphrase) {
  const store = makeStore(SQL, null);
  await store.open();
  store.createAccount({ id: "bank-1", label: "Bank", category: "bank" });
  return sealBytes(store.exportBytes(), passphrase);
}

test("a new snapshot survives pruning when a clock rollback sorts it last", async () => {
  const idb = memoryIdb();
  globalThis.indexedDB = idb.indexedDB;
  idb.seed("bankpipe.db.v1", new Uint8Array([9, 9]).buffer);
  for (let day = 1; day <= 4; day += 1) {
    const at = `2030-01-0${day}T00:00:00.000Z`;
    idb.seed(`snapshot.${at.replace(/[:.]/g, "-")}-fut${day}`,
      { at, label: "", data: new Uint8Array([day]).buffer });
  }
  const written = await snapshotStoredDb("Before an import");
  const all = await listDbSnapshots();
  assert.ok(all.some((row) => row.key === written.key),
    "the key the write reported is still on the device");
  assert.equal(all.length, 4, "the newest three plus the new one are kept");
  assert.equal(all.some((row) => row.key.endsWith("-fut1")), false,
    "the oldest snapshot is the one pruned");
});

test("an encrypted import saves the database it replaces before the overwrite", async () => {
  const idb = memoryIdb();
  globalThis.indexedDB = idb.indexedDB;
  const previous = new Uint8Array([1, 2, 3, 4]).buffer;
  idb.seed("bankpipe.db.v1", previous);
  assert.deepEqual(await sealedDbInfo(),
    { present: true, bytes: previous.byteLength });

  const sealed = await sealedDatabase("test passphrase");
  await importSealedDb(sealed, "test passphrase");

  const puts = idb.calls.filter((call) => call.op === "put").map((call) => call.key);
  const snapshotKey = puts.find((key) => key.startsWith("snapshot."));
  assert.ok(snapshotKey, "a snapshot was written");
  assert.ok(puts.indexOf(snapshotKey) < puts.indexOf("bankpipe.db.v1"),
    "the snapshot is written before the database blob is replaced");
  assert.equal(bytesOf(idb.read(snapshotKey).data), bytesOf(previous),
    "the snapshot holds the database the import replaced");
  assert.equal(bytesOf(idb.read("bankpipe.db.v1")), bytesOf(sealed),
    "the imported file is the live database");
});

test("an encrypted import refuses when the restore point cannot be saved", async () => {
  const idb = memoryIdb();
  globalThis.indexedDB = idb.indexedDB;
  const previous = new Uint8Array([1, 2, 3, 4]).buffer;
  idb.seed("bankpipe.db.v1", previous);
  idb.failOn((key) => String(key).startsWith("snapshot."));

  const sealed = await sealedDatabase("test passphrase");
  let error = null;
  try {
    await importSealedDb(sealed, "test passphrase");
  } catch (e) {
    error = e;
  }
  assert.ok(isRestorePointError(error), "the refusal is a restore-point error");
  assert.equal(bytesOf(idb.read("bankpipe.db.v1")), bytesOf(previous),
    "the live database is untouched");
});
