// Bug 2: importing an encrypted database. The dialog writes the sealed file and
// must open it with the passphrase it already holds, before it closes. A reload
// or a close at that point drops the passphrase from memory and turns the import
// into a second unlock. These tests drive the page's real import handler from
// index.html with a fake DOM and a fake store, and the onboarding picker from
// onboarding.js. Synthetic bytes only.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const onboardingSource = readFileSync(new URL("./onboarding.js", import.meta.url), "utf8");

const between = (source, start, end) => {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `could not read ${start} … ${end}`);
  return source.slice(from, to);
};

const PASSPHRASE = "probe passphrase 123";

// The page's own confirm handler, with the dynamic db.js import replaced by an
// injected store, the way the other page tests do it.
function importDialog({ importSealedDb, openStore }) {
  const calls = [];
  const elements = new Map([
    ["import-db-pass", { value: PASSPHRASE }],
    ["import-db-err", { textContent: "" }],
    ["import-db-btn", { disabled: false }],
    ["import-db-dialog", { open: true, close() { this.open = false; } }],
  ]);
  const document = { getElementById: (id) => elements.get(id) || null };
  const window = {
    bpPendingImportDb: {
      bytes: new Uint8Array([1, 2, 3]),
      resolve: (pass) => calls.push(`resolve ${pass}`),
      reject: (error) => calls.push(`reject ${error.message}`),
    },
  };
  const source = between(html, "window.bpConfirmImportDb =", "window.bpCancelImportDb =")
    .replace('await import("./db.js")', "await bpStoreModule()");
  assert.match(source, /await bpStoreModule\(\)/,
    "the handler's db.js import moved, so this harness must be updated");
  const confirm = new Function("window", "document", "bpStoreModule",
    "bpOpenRealStore", "isRestorePointError", "restorePointMessage",
    `${source}
     return window.bpConfirmImportDb;`)(
    window, document,
    async () => ({
      importSealedDb: async (...args) => {
        calls.push(`import ${args[1]}`);
        return importSealedDb(...args);
      },
    }),
    async (store, pass) => {
      calls.push(`open ${pass}`);
      return openStore(store, pass);
    },
    (error) => error?.name === "RestorePointError",
    (error, action) => `restore ${action} ${error.reason}`);
  return { confirm, window, elements, calls };
}

test("a successful import opens the database before the dialog closes", async () => {
  const run = importDialog({
    importSealedDb: async () => true,
    openStore: async () => true,
  });
  await run.confirm();

  assert.deepEqual(run.calls,
    [`import ${PASSPHRASE}`, `open ${PASSPHRASE}`, `resolve ${PASSPHRASE}`],
    "the open comes before the resolve, with the passphrase the dialog holds");
  assert.equal(run.elements.get("import-db-dialog").open, false);
  assert.equal(run.window.bpPendingImportDb, null);
});

test("a wrong passphrase keeps the dialog and says nothing was changed", async () => {
  const wrong = Object.assign(
    new Error("wrong passphrase, or the file was modified"), { code: "bad_passphrase" });
  const run = importDialog({
    importSealedDb: async () => { throw wrong; },
    openStore: async () => true,
  });
  await run.confirm();

  assert.equal(run.elements.get("import-db-err").textContent,
    "That passphrase did not open this file. Nothing was changed.");
  assert.equal(run.elements.get("import-db-dialog").open, true);
  assert.equal(run.elements.get("import-db-pass").value, PASSPHRASE,
    "the field keeps what was typed");
  assert.ok(run.window.bpPendingImportDb, "another try is still possible");
  assert.equal(run.elements.get("import-db-btn").disabled, false);
  assert.deepEqual(run.calls, [`import ${PASSPHRASE}`],
    "nothing is opened and nothing resolves");
});

test("a post-write open failure says the database was replaced and names why", async () => {
  // The open can surface an error with the same code a wrong passphrase uses.
  // After a successful write that code must not select the "Nothing was
  // changed" sentence, because the file was already replaced.
  const wrong = Object.assign(
    new Error("wrong passphrase, or the file was modified"), { code: "bad_passphrase" });
  const run = importDialog({
    importSealedDb: async () => true,
    openStore: async () => { throw wrong; },
  });
  await run.confirm();

  const error = run.elements.get("import-db-err").textContent;
  assert.match(error, /^The database was replaced and a snapshot was kept\./,
    "the file was already replaced, so the dialog says so first");
  assert.match(error, /It could not be opened: wrong passphrase, or the file was modified\./,
    "the reason follows the replaced note");
  assert.doesNotMatch(error, /Nothing was changed/,
    "a post-write failure must never claim nothing changed");
  assert.equal(run.elements.get("import-db-dialog").open, true);
  assert.equal(run.elements.get("import-db-pass").value, PASSPHRASE);
  assert.ok(run.window.bpPendingImportDb);
  assert.ok(!run.calls.includes(`resolve ${PASSPHRASE}`),
    "a failed open never resolves the import as done");
});

test("the onboarding picker finishes on Home and never reloads", async () => {
  const { importPickedDatabase } = await import("./onboarding.js");
  assert.equal(typeof importPickedDatabase, "function",
    "the picker handler is exported so this path can be tested");

  const asked = [];
  const marks = [];
  const finished = [];
  const bytes = new Uint8Array([9, 8, 7]);
  const file = { name: "probe-db.bpk", arrayBuffer: async () => bytes.buffer };
  await importPickedDatabase(file, {
    ask: async (gotBytes, gotName) => {
      asked.push([gotBytes, gotName]);
      return PASSPHRASE;
    },
    markSeen: () => marks.push("seen"),
    setLocal: () => marks.push("local"),
    finish: () => finished.push("home"),
  });

  assert.deepEqual(asked, [[bytes, "probe-db.bpk"]],
    "the picker hands the file's bytes and name to the dialog");
  assert.deepEqual(marks, ["seen", "local"]);
  assert.deepEqual(finished, ["home"], "the page finishes on Home");
});

test("a finished import renders Home without a reload", () => {
  const removed = [];
  const banner = { style: { display: "" } };
  const helpClasses = [];
  const elements = new Map([
    ["sample-banner", banner],
    ["bp-onboard", { remove: () => removed.push("onboard") }],
    ["bp-help", { classList: { remove: (name) => helpClasses.push(name) } }],
  ]);
  const calls = [];
  const window = { bp: { demo: true } };
  const storage = new Map([["bp.mode", "demo"]]);
  const source = between(html, "function finishImportedDb() {", "window.bpFinishImportedDb");
  assert.doesNotMatch(source, /location\.reload/,
    "finishing an import must not reload the page");
  const finish = new Function("window", "document", "localStorage", "go", "startAutoBackup",
    `${source}
     return finishImportedDb;`)(
    window,
    { getElementById: (id) => elements.get(id) || null },
    { setItem: (key, value) => storage.set(key, String(value)) },
    (where) => calls.push(`go ${where}`),
    () => calls.push("backup"));

  finish();
  assert.deepEqual(calls, ["go home", "backup"], "Home renders and backups start");
  assert.equal(window.bp.demo, false);
  assert.equal(storage.get("bp.mode"), "real");
  assert.equal(banner.style.display, "none", "the sample banner is gone");
  assert.deepEqual(removed, ["onboard"], "the onboarding overlay is dismissed");
  assert.deepEqual(helpClasses, ["is-idle"]);
});

test("the onboarding import path has no reload", () => {
  const handler = between(onboardingSource, "export async function importPickedDatabase",
    "export async function boot");
  assert.doesNotMatch(handler, /location\.reload/,
    "a reload drops the passphrase and shows the Unlock screen again");
  const onchange = between(onboardingSource, "input.onchange =", "document.body.appendChild(input)");
  assert.doesNotMatch(onchange, /location\.reload/,
    "the picker's change handler must not reload after a successful import");
});
