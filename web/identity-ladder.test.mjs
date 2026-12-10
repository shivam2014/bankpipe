import test from "node:test";
import assert from "node:assert/strict";

import { normalizeDemat, accountIdentity, accountKeys, printedIdentity,
  identityMatch, identityMeta, identityNumber, parsedFileIdentity,
  printedIdentityMeta } from "./identity-ladder.js";

const meta = (value) => JSON.stringify(value);
const DEMAT = "1200000000000001";

test("a demat compares by its letters and digits alone", () => {
  assert.equal(normalizeDemat(" 1200 0000-0000 0001 "), DEMAT);
  assert.equal(normalizeDemat("in99/9900/0134/4321"), "IN99990001344321");
  assert.equal(normalizeDemat(""), "");
});

test("an account carries a demat, a UCID and a client code as separate keys", () => {
  assert.deepEqual(accountIdentity({
    number: "IN99990001344321",
    meta: meta({ ucid: "9990001", client_id: "TEST500" }),
  }), { demat: "IN99990001344321", ucid: "9990001", clientId: "TEST500",
    legacy: "" });
  assert.deepEqual(accountIdentity({ number: "1200 0000 0000 0001" }).demat, DEMAT);
  assert.deepEqual(accountIdentity({ number: "9990001" }),
    { demat: "", ucid: "", clientId: "", legacy: "" },
    "a short client code is not a demat");
});

test("a printed demat matches only the same full number", () => {
  const printed = printedIdentity({ accountKey: "1200-0000-0000-0001",
    accountKind: "bo" });
  assert.equal(printed.demat, DEMAT);
  assert.equal(identityMatch(printed, { number: DEMAT }), "demat");
  assert.equal(identityMatch(printed, { number: "1200000000000002" }), "");
  assert.equal(identityMatch(printed, { number: "IN99990000344321" }), "",
    "two accounts with the same last four digits are different accounts");
});

test("a UCID and a client code are identity evidence of their own kind", () => {
  const ucid = printedIdentity({ accountKey: "9990001", accountKind: "ucid" });
  assert.equal(identityMatch(ucid, { meta: meta({ ucid: "9990001" }) }), "ucid");
  const client = printedIdentity({ accountKey: "TEST500", accountKind: "client" });
  assert.equal(identityMatch(client, { meta: meta({ client_id: "TEST500" }) }),
    "client");
});

test("a printed key matches a value filed under another kind", () => {
  const ucid = printedIdentity({ accountKey: "9990001", accountKind: "ucid" });
  const client = printedIdentity({ accountKey: "TEST500", accountKind: "client" });
  assert.equal(identityMatch(ucid, { meta: meta({ demat: "9990001" }) }), "ucid",
    "a UCID left in the demat field still names the account");
  assert.equal(identityMatch(client, { meta: meta({ demat: "TEST500" }) }), "client",
    "a client key left in the demat field still names the account");
  assert.equal(identityMatch(ucid, { meta: meta({ clientKey: "9990001" }) }), "ucid",
    "the printed kind is the reason, not the stored field");
  assert.equal(identityMatch(client, { meta: meta({ ucid: "TEST500" }) }), "client");
});

test("a real demat still leads a key on the same account", () => {
  assert.equal(identityMatch({ demat: DEMAT, ucid: "9990001" },
    { number: DEMAT, meta: meta({ ucid: "9990001" }) }), "demat",
    "the demat is compared before any key");
});

test("a key left in the demat field reads as a legacy value", () => {
  const keys = accountIdentity({ meta: meta({ demat: "9990001" }) });
  assert.equal(keys.demat, "", "a short key is not a demat");
  assert.equal(keys.legacy, "9990001");
  assert.equal(accountIdentity({ meta: meta({ demat: DEMAT }) }).legacy, "",
    "a real BO ID is not a legacy key");
});

test("an account answers both custody numbers it stores", () => {
  const account = { number: "1200000000000001",
    meta: meta({ boId: "IN99990000123456" }) };
  assert.deepEqual([...accountKeys(account)].sort(),
    ["1200000000000001", "IN99990000123456"]);
  const bo = printedIdentity({ accountKey: "IN99990000123456", accountKind: "bo" });
  const demat = printedIdentity({ accountKey: "1200 0000 0000 0001",
    accountKind: "bo" });
  assert.equal(identityMatch(bo, account), "demat");
  assert.equal(identityMatch(demat, account), "demat");
});

test("a parsed report names its demat first, then a BO ID, then a UCID", () => {
  assert.deepEqual(parsedFileIdentity({ demat: "1200 0000 0000 0001" }),
    { accountKey: "1200 0000 0000 0001", accountKind: "bo" },
    "the printed spelling is kept for the create form; comparison normalises it");
  assert.deepEqual(parsedFileIdentity({ identity: { boId: "IN99990000123456" } }),
    { accountKey: "IN99990000123456", accountKind: "bo" });
  assert.deepEqual(parsedFileIdentity({ identity: { ucid: "9990001" } }),
    { accountKey: "9990001", accountKind: "ucid" });
  assert.deepEqual(parsedFileIdentity({ identity: { clientId: "TEST500" } }),
    { accountKey: "TEST500", accountKind: "client" });
  assert.deepEqual(parsedFileIdentity({}), { accountKey: "", accountKind: "" });
});

test("an identity is stored under the field its kind names", () => {
  assert.deepEqual(identityMeta("bo", "1200 0000 0000 0001"),
    { demat: "1200 0000 0000 0001" });
  assert.deepEqual(identityMeta("boId", "IN99990000123456"),
    { boId: "IN99990000123456" });
  assert.deepEqual(identityMeta("ucid", "9990001"), { ucid: "9990001" });
  assert.deepEqual(identityMeta("client", "TEST500"), { clientKey: "TEST500" });
  assert.deepEqual(identityMeta("", "TEST500"), {}, "an unknown kind stores nothing");
  assert.equal(identityNumber("bo", "1200 0000 0000 0001"), "1200 0000 0000 0001");
  assert.equal(identityNumber("boId", "IN99990000123456"), "IN99990000123456");
  assert.equal(identityNumber("ucid", "9990001"), "",
    "a UCID is not a demat number");
  assert.equal(identityNumber("client", "TEST500"), "",
    "a client key is not a demat number");
});

test("every printed key is stored under its own field", () => {
  assert.deepEqual(printedIdentityMeta({ demat: "1200 0000 0000 0001",
    boId: "IN99990000123456", ucid: "9990001", clientId: "TEST500" }),
  { demat: "1200 0000 0000 0001", boId: "IN99990000123456", ucid: "9990001",
    clientKey: "TEST500" });
  assert.deepEqual(printedIdentityMeta({ boId: "IN99990000123456" }),
    { boId: "IN99990000123456" });
  assert.deepEqual(printedIdentityMeta({}), {});
});

test("a UCID stored by kind reads back as a UCID, never a demat", () => {
  const ucid = { id: "digifinn-1", category: "demat", number: "",
    meta: meta({ ucid: "9990001" }) };
  assert.deepEqual(accountIdentity(ucid),
    { demat: "", ucid: "9990001", clientId: "", legacy: "" });
  const client = { id: "zerodha-1", category: "demat", number: "",
    meta: meta({ clientKey: "TEST500" }) };
  assert.deepEqual(accountIdentity(client),
    { demat: "", ucid: "", clientId: "TEST500", legacy: "" });
  const boId = { id: "digifinn-2", category: "demat", number: "",
    meta: meta({ boId: "IN99990000123456" }) };
  assert.equal(accountIdentity(boId).demat, "IN99990000123456",
    "a BO ID stored on its own reads as the demat");
});
