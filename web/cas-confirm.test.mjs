import test from "node:test";
import assert from "node:assert/strict";
import { casConfirmCopy, casConfirmHtml } from "./cas-confirm.js";

test("the confirm copy names what an older statement keeps and adds", () => {
  const state = {
    depository: "CDSL",
    statementAsOf: "2026-10-31",
    accountAsOf: "2026-11-05",
    incoming: 1,
    adding: 0,
    replacing: 0,
    keeping: 1,
    removing: 0,
    staying: 0,
    stale: true,
  };
  const copy = casConfirmCopy(state);
  assert.equal(copy.title, "Keep the account as it is and import the CDSL statement?");
  assert.equal(copy.detail, "The account is valued as on 2026-11-05, and the statement is "
    + "dated 2026-10-31. The holding it names that is already on file is not replaced by "
    + "this file's units, value or date. No new holding will be added.");
  assert.equal(copy.action, "Keep and import");

  const html = casConfirmHtml({ ...state, key: "cas-host", places: 1 });
  assert.match(html, /Keep the account as it is and import the CDSL statement\?/);
  assert.match(html, /No new holding will be added\./);
  assert.match(html, /It writes into 1 holding account\./);
  assert.match(html, /Keep and import/);
  assert.doesNotMatch(html, /Replace 1 existing holding/);
});

test("the confirm copy names a reflected sale and the disagreement", () => {
  const copy = casConfirmCopy({
    depository: "CDSL", statementAsOf: "2026-10-31", accountAsOf: "2026-11-05",
    incoming: 1, adding: 0, replacing: 0, keeping: 1, removing: 0, staying: 0,
    stale: true, reflectedKinds: { sale: 1 }, conflicts: 1,
  });
  assert.equal(copy.title, "Keep the account as it is and import the CDSL statement?");
  assert.equal(copy.detail, "The account is valued as on 2026-11-05, and the statement is "
    + "dated 2026-10-31. The holding it names that is already on file is not replaced by "
    + "this file's units, value or date. No new holding will be added. The statement's "
    + "1 sale is already reflected in the row on file, so the units do not change. "
    + "The report on file disagrees about the units.");
  assert.equal(copy.action, "Keep and import");
});

test("the confirm copy says an applied sale will be recorded", () => {
  const copy = casConfirmCopy({
    depository: "CDSL", statementAsOf: "2026-11-05", accountAsOf: "2026-10-31",
    incoming: 1, adding: 0, replacing: 0, keeping: 1, removing: 0, staying: 0,
    stale: true, appliedKinds: { sale: 1 },
  });
  assert.equal(copy.title, "Import the CDSL statement and apply 1 sale?");
  assert.equal(copy.detail, "The account is valued as on 2026-10-31, and the statement is "
    + "dated 2026-11-05. The holding it names that is already on file is not replaced by "
    + "this file's units, value or date. No new holding will be added. The statement's "
    + "1 sale will be recorded.");
  assert.equal(copy.action, "Apply and import");
});

test("the confirm copy calls a purchase a purchase", () => {
  const copy = casConfirmCopy({
    depository: "CDSL", statementAsOf: "2026-11-05", accountAsOf: "2026-10-31",
    incoming: 1, adding: 0, replacing: 0, keeping: 1, removing: 0, staying: 0,
    stale: true, appliedKinds: { purchase: 1 },
  });
  assert.equal(copy.title, "Import the CDSL statement and apply 1 purchase?");
  assert.equal(copy.detail, "The account is valued as on 2026-10-31, and the statement is "
    + "dated 2026-11-05. The holding it names that is already on file is not replaced by "
    + "this file's units, value or date. No new holding will be added. The statement's "
    + "1 purchase will be recorded.");
  assert.equal(copy.action, "Apply and import");
});

test("the confirm copy labels an inbound transfer, an outbound transfer and a disposal", () => {
  const base = { depository: "CDSL", statementAsOf: "2026-11-05",
    accountAsOf: "2026-10-31", incoming: 1, keeping: 1, stale: true };
  const inbound = casConfirmCopy({ ...base, appliedKinds: { "transfer-in": 1 } });
  assert.equal(inbound.title, "Import the CDSL statement and apply 1 inbound transfer?");
  assert.match(inbound.detail, /The statement's 1 inbound transfer will be recorded\./);
  const outbound = casConfirmCopy({ ...base, appliedKinds: { "transfer-out": 1 } });
  assert.equal(outbound.title, "Import the CDSL statement and apply 1 outbound transfer?");
  assert.match(outbound.detail, /The statement's 1 outbound transfer will be recorded\./);
  const neutral = casConfirmCopy({ ...base, appliedKinds: { movement: 1 } });
  assert.equal(neutral.title, "Import the CDSL statement and record 1 disposal?");
  assert.match(neutral.detail, /The statement's 1 disposal will be recorded\./);
});

test("the confirm copy names the linked cost record and its units", () => {
  const copy = casConfirmCopy({
    depository: "CDSL", statementAsOf: "2026-11-05", accountAsOf: "2026-10-31",
    incoming: 1, keeping: 1, stale: true, appliedKinds: { sale: 1 },
    linked: [{ label: "Cost portfolio A", units: 20, printed: 20, remainder: 0 }],
  });
  assert.match(copy.detail,
    /The statement's 1 sale will be recorded\. It also takes 20 units out of Cost portfolio A, the linked cost record\./);
});

test("the confirm copy reports only the units the linked record consumes", () => {
  const copy = casConfirmCopy({
    depository: "CDSL", statementAsOf: "2026-11-05", accountAsOf: "2026-10-31",
    incoming: 1, keeping: 1, stale: true, appliedKinds: { sale: 1 },
    linked: [{ label: "Cost portfolio A", units: 60, printed: 100, remainder: 40 }],
  });
  assert.match(copy.detail,
    /It also takes 60 units out of Cost portfolio A, the linked cost record; the other 40 units stay\./);
});

test("the confirm copy uses one plural clause for two linked records", () => {
  const copy = casConfirmCopy({
    depository: "CDSL", statementAsOf: "2026-11-05", accountAsOf: "2026-10-31",
    incoming: 1, keeping: 1, stale: true, appliedKinds: { sale: 1 },
    linked: [
      { label: "Cost portfolio A", units: 20, printed: 20, remainder: 0 },
      { label: "Cost portfolio B", units: 10, printed: 10, remainder: 0 },
    ],
  });
  assert.match(copy.detail,
    /It also takes 20 units out of Cost portfolio A and 10 units out of Cost portfolio B, the linked cost records\./);
});

test("the confirm copy says a linked record with no consumed units did not change", () => {
  const copy = casConfirmCopy({
    depository: "CDSL", statementAsOf: "2026-11-05", accountAsOf: "2026-10-31",
    incoming: 1, keeping: 1, stale: true, appliedKinds: { sale: 1 },
    linkedStayed: [{ label: "Cost portfolio A", units: 100 }],
  });
  assert.match(copy.detail,
    /The live units in the linked cost record Cost portfolio A did not change; the 100 units stay\./);
  const html = casConfirmHtml({ key: "cas-host", places: 1,
    linkedStayed: [{ label: "Cost portfolio A", units: 100 }] });
  assert.match(html, /It writes into 1 holding account and 1 linked cost record\./);
});

test("the confirm says an undated file will clear the provisional account date", () => {
  const copy = casConfirmCopy({ depository: "CDSL", incoming: 1, replacing: 1,
    clearedAccounts: ["Demat · Test DP · …4321"] });
  assert.match(copy.detail,
    /The file prints no date, so the holdings date on Demat · Test DP · …4321 will be cleared\./);
});

test("the stale branch still discloses a provisional date clearing", () => {
  const copy = casConfirmCopy({
    depository: "CDSL", statementAsOf: "", accountAsOf: "2026-11-05",
    incoming: 1, keeping: 1, stale: true,
    clearedAccounts: ["Provisional account"],
  });
  assert.match(copy.detail,
    /The file prints no date, so the holdings date on Provisional account will be cleared\./);
});

test("the confirm repeats a refused bare credit", () => {
  const copy = casConfirmCopy({
    depository: "CDSL", statementAsOf: "2026-11-05", accountAsOf: "2026-10-31",
    incoming: 1, keeping: 1, stale: true, appliedKinds: { sale: 1 },
    refusedCredits: 1,
  });
  assert.match(copy.detail,
    /The statement's 1 credit has no purchase or transfer wording and will not be added\./);
});

test("the confirm qualifies the account count", () => {
  const html = casConfirmHtml({ depository: "CDSL", key: "cas-host", places: 1,
    linked: [{ label: "Cost portfolio A", units: 20 }] });
  assert.match(html, /It writes into 1 holding account and 1 linked cost record\./);
});

test("the confirm copy still describes a replace for a newer statement", () => {
  const copy = casConfirmCopy({ depository: "CDSL", incoming: 1, replacing: 1,
    removing: 0, staying: 1 });
  assert.equal(copy.title, "Replace 1 existing holding with 1 from the CDSL statement?");
  assert.equal(copy.detail, "No holding will be removed. 1 other stay unchanged.");
  assert.equal(copy.action, "Replace and import");
});
