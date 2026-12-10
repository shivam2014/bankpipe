// One ladder for placing a file or a cost portfolio: the demat it prints, then
// the client key an account carries, then the ISINs they share, then a new
// account. The import matcher, the cost-portfolio home and the import card all
// read their keys from here, so a demat spelled with spaces compares the same
// way in every path.

import { boId } from "./bo-id.js";

const text = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
const upper = (value) => text(value).toUpperCase();

function metaOf(source) {
  if (source?.meta && typeof source.meta === "object") return source.meta;
  try { return JSON.parse(source?.meta || "{}") || {}; } catch (e) { return {}; }
}

// A demat compares by its letters and digits alone. The comparison key is the
// full 16-character BO ID; a shorter client code is not a demat and comes back
// empty from accountIdentity().
export function normalizeDemat(value) {
  return String(value ?? "").replace(/[^0-9A-Za-z]/g, "").toUpperCase();
}

/**
 * The meta field one identity kind is stored under. A printed demat and a BO
 * ID are both custody numbers, but a UCID and a client key are not: each keeps
 * its own field so the ladder can read it back by kind.
 * @param {string} kind
 * @returns {"demat"|"boId"|"ucid"|"clientKey"|""}
 */
export function identityField(kind) {
  const value = String(kind || "").toLowerCase();
  if (value === "demat" || value === "bo") return "demat";
  if (value === "boid" || value === "bo_id") return "boId";
  if (value === "ucid") return "ucid";
  if (value === "client" || value === "clientkey" || value === "client_key") {
    return "clientKey";
  }
  return "";
}

/** The meta fragment for one identity kind, empty when the kind is unknown. */
export function identityMeta(kind, value) {
  const field = identityField(kind);
  const raw = String(value ?? "").trim();
  return field && raw ? { [field]: raw } : {};
}

/**
 * The meta fragment for every key a parsed report prints. A report may name a
 * demat and a UCID; both are stored so a later file printing either finds the
 * account.
 * @param {{demat?: string, boId?: string, ucid?: string, clientId?: string}} identity
 * @returns {object}
 */
export function printedIdentityMeta(identity = {}) {
  const out = {};
  const add = (kind, value) => {
    const raw = String(value ?? "").trim();
    if (raw) Object.assign(out, identityMeta(kind, raw));
  };
  add("demat", identity.demat);
  add("boId", identity.boId);
  add("ucid", identity.ucid);
  add("client", identity.clientId);
  return out;
}

/** The account number a kind fills. Only a custody number is a number. */
export function identityNumber(kind, value) {
  const field = identityField(kind);
  return field === "demat" || field === "boId" ? String(value ?? "").trim() : "";
}

/**
 * The keys one stored account carries. A demat is only a real BO ID; a broker
 * UCID or client code is a separate key and never masquerades as a demat.
 * A BO ID stored on its own still reads as the demat it is. A key the old
 * parser left in the demat field stays readable as a legacy value.
 * @param {object} account
 * @returns {{demat: string, ucid: string, clientId: string, legacy: string}}
 */
export function accountIdentity(account = {}) {
  const meta = metaOf(account);
  const raw = account?.bo_id || account?.number || meta?.bo_id || meta?.boId
    || meta?.demat || "";
  const id = boId(raw);
  const dematField = normalizeDemat(meta?.demat || "");
  const legacy = dematField && boId(dematField).kind !== "bo" ? dematField : "";
  return {
    demat: id.kind === "bo" ? id.boId : "",
    ucid: upper(meta?.ucid || account?.ucid || ""),
    clientId: upper(meta?.clientKey || account?.clientKey
      || meta?.client_id || ""),
    legacy,
  };
}

/**
 * Every custody number the account stores. A chosen demat and a printed BO ID
 * can sit in different fields; both name the same kind of account.
 * @param {object} account
 * @returns {Set<string>}
 */
export function custodyKeys(account = {}) {
  const meta = metaOf(account);
  const out = new Set();
  for (const value of [account?.bo_id, account?.number, meta?.bo_id,
    meta?.boId, meta?.demat]) {
    const id = boId(value || "");
    if (id.kind === "bo") out.add(id.boId);
  }
  return out;
}

/**
 * Every value an account can answer a printed key with. A key names the
 * client, not the field the old parser filed it under. Both custody numbers
 * answer a printed demat.
 * @param {object} account
 * @returns {Set<string>}
 */
export function accountKeys(account = {}) {
  const keys = accountIdentity(account);
  return new Set([...custodyKeys(account), keys.ucid, keys.clientId, keys.legacy]
    .filter(Boolean));
}

/**
 * The keys a file prints, from the accountKey/accountKind the inbox already
 * stored. A file with no key answers with empty strings.
 * @param {{accountKey?: string, accountKind?: string}} file
 * @returns {{demat: string, ucid: string, clientId: string}}
 */
export function printedIdentity(file = {}) {
  const value = text(file?.accountKey || "");
  if (!value) return { demat: "", ucid: "", clientId: "" };
  const kind = String(file?.accountKind || "");
  const id = boId(value);
  if (kind === "bo" || kind === "demat" || (!kind && id.kind === "bo")) {
    return { demat: id.kind === "bo" ? id.boId : "", ucid: "", clientId: "" };
  }
  if (kind === "ucid") return { demat: "", ucid: upper(value), clientId: "" };
  if (kind === "client") return { demat: "", ucid: "", clientId: upper(value) };
  return { demat: "", ucid: "", clientId: "" };
}

/**
 * Which key names this account. A demat is the strongest evidence, then a
 * UCID, then a broker client code. A printed key matches any field the account
 * stores it under, so a wrong-kind guess cannot miss. Empty when nothing
 * matches.
 * @param {{demat?: string, ucid?: string, clientId?: string}} printed
 * @param {object} account
 * @returns {"demat"|"ucid"|"client"|""}
 */
export function identityMatch(printed = {}, account = {}) {
  if (printed.demat && custodyKeys(account).has(printed.demat)) return "demat";
  const stored = accountKeys(account);
  if (printed.ucid && stored.has(printed.ucid)) return "ucid";
  if (printed.clientId && stored.has(printed.clientId)) return "client";
  return "";
}

/**
 * The account a parsed report should target, in ladder order: the demat it
 * prints, then a BO ID, then a UCID, then a client code. The printed spelling
 * is kept for the create form; comparison normalises it.
 * @param {object} parsed
 * @returns {{accountKey: string, accountKind: string}}
 */
export function parsedFileIdentity(parsed = {}) {
  const identity = parsed?.identity || {};
  const demat = text(parsed?.demat || identity.demat || "");
  if (demat) return { accountKey: demat, accountKind: "bo" };
  if (identity.boId) return { accountKey: text(identity.boId), accountKind: "bo" };
  if (identity.ucid) return { accountKey: text(identity.ucid), accountKind: "ucid" };
  if (identity.clientId) return { accountKey: text(identity.clientId), accountKind: "client" };
  return { accountKey: "", accountKind: "" };
}
