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
  assert.match(html, /Keep and import/);
  assert.doesNotMatch(html, /Replace 1 existing holding/);
});

test("the confirm copy names a reflected sale and the disagreement", () => {
  const copy = casConfirmCopy({
    depository: "CDSL", statementAsOf: "2026-10-31", accountAsOf: "2026-11-05",
    incoming: 1, adding: 0, replacing: 0, keeping: 1, removing: 0, staying: 0,
    stale: true, reflectedDebits: 1, conflicts: 1,
  });
  assert.equal(copy.title, "Keep the account as it is and import the CDSL statement?");
  assert.equal(copy.detail, "The account is valued as on 2026-11-05, and the statement is "
    + "dated 2026-10-31. The holding it names that is already on file is not replaced by "
    + "this file's units, value or date. No new holding will be added. The statement's "
    + "1 sale or transfer is already reflected in the row on file, so the units do not "
    + "change. The report on file disagrees about the units.");
  assert.equal(copy.action, "Keep and import");
});

test("the confirm copy says an applied sale will be recorded", () => {
  const copy = casConfirmCopy({
    depository: "CDSL", statementAsOf: "2026-11-05", accountAsOf: "2026-10-31",
    incoming: 1, adding: 0, replacing: 0, keeping: 1, removing: 0, staying: 0,
    stale: true, appliedDebits: 1,
  });
  assert.equal(copy.title, "Import the CDSL statement and apply 1 sale?");
  assert.equal(copy.detail, "The account is valued as on 2026-10-31, and the statement is "
    + "dated 2026-11-05. The holding it names that is already on file is not replaced by "
    + "this file's units, value or date. No new holding will be added. The statement's "
    + "1 sale or transfer will be recorded.");
  assert.equal(copy.action, "Apply and import");
});

test("the confirm copy calls a purchase a purchase", () => {
  const copy = casConfirmCopy({
    depository: "CDSL", statementAsOf: "2026-11-05", accountAsOf: "2026-10-31",
    incoming: 1, adding: 0, replacing: 0, keeping: 1, removing: 0, staying: 0,
    stale: true, appliedCredits: 1,
  });
  assert.equal(copy.title, "Import the CDSL statement and apply 1 purchase?");
  assert.equal(copy.detail, "The account is valued as on 2026-10-31, and the statement is "
    + "dated 2026-11-05. The holding it names that is already on file is not replaced by "
    + "this file's units, value or date. No new holding will be added. The statement's "
    + "1 purchase will be recorded.");
  assert.equal(copy.action, "Apply and import");
});

test("the confirm copy still describes a replace for a newer statement", () => {
  const copy = casConfirmCopy({ depository: "CDSL", incoming: 1, replacing: 1,
    removing: 0, staying: 1 });
  assert.equal(copy.title, "Replace 1 existing holding with 1 from the CDSL statement?");
  assert.equal(copy.detail, "No holding will be removed. 1 other stay unchanged.");
  assert.equal(copy.action, "Replace and import");
});
