import test from "node:test";
import assert from "node:assert/strict";

import { normalizeDemat, accountIdentity, printedIdentity, identityMatch,
  parsedFileIdentity } from "./identity-ladder.js";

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
  }), { demat: "IN99990001344321", ucid: "9990001", clientId: "TEST500" });
  assert.deepEqual(accountIdentity({ number: "1200 0000 0000 0001" }).demat, DEMAT);
  assert.deepEqual(accountIdentity({ number: "9990001" }),
    { demat: "", ucid: "", clientId: "" },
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
