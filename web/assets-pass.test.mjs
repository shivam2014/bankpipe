import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { NEW_ASSET_CATEGORIES, NEW_DEMAT_KINDS } from "./assets.js";

const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const assetForm = html.slice(html.indexOf("function assetForm("),
  html.indexOf("function bondLabelParts("));
const assetKinds = html.slice(html.indexOf("window.bpAssetKinds ="),
  html.indexOf("window.bpAssetSave ="));
const assetSave = html.slice(html.indexOf("window.bpAssetSave ="),
  html.indexOf("window.bpFdLink ="));
const assetNew = html.slice(html.indexOf("window.bpAssetNew ="),
  html.indexOf("window.bpFixDayOrder ="));
const holdings = html.slice(html.indexOf("function holdingsCard("),
  html.indexOf("// A demat account's holdings arrive"));
const home = html.slice(html.indexOf("async function renderRealHome("),
  html.indexOf("function receiptWhen("));
const upcoming = html.slice(html.indexOf("async function renderRealUpcoming("),
  html.indexOf("window.bpUpcomingSet ="));

test("the New asset list is containers and simple assets only", () => {
  assert.deepEqual(NEW_ASSET_CATEGORIES.map((option) => option.label),
    ["Bank account", "Demat", "Gold", "Cash", "Property", "Insurance"]);
  assert.deepEqual(NEW_DEMAT_KINDS, ["equity"]);
  assert.doesNotMatch(JSON.stringify(NEW_ASSET_CATEGORIES), /Fixed deposit|Bond|folio|Equit/i);
  assert.match(assetForm, /const catOptions = \[\.\.\.NEW_ASSET_CATEGORIES\]/);
  assert.match(assetForm, /catOptions\.push\(\{ id: cat, label: categoryLabel\(cat\), legacy: true \}\)/);
});

test("Assets has one New asset button and a red Delete assets button", () => {
  const actions = html.slice(html.indexOf("const actions = `<div class=\"asset-actions\">"),
    html.indexOf("const selectHint ="));
  assert.match(actions, /<button class="btn primary" id="asset-new"/);
  assert.match(actions, /New asset<\/button>/);
  assert.match(actions, /Import a statement<\/button>/);
  assert.match(actions, /<button class="btn danger asset-delete-link" id="asset-select-toggle"[\s\S]*?Delete assets<\/button>/);
  assert.doesNotMatch(actions, /linkish/,
    "Delete assets is a normal button, not the quiet link");
  const order = ["New asset", "Import a statement", "Delete assets"]
    .map((label) => actions.indexOf(`>${label}</button>`));
  assert.ok(order.every((at, index) => at >= 0 && (index === 0 || at > order[index - 1])),
    "the top row is New asset, Import a statement, Delete assets");
  assert.match(html, /\.asset-actions\{[^}]*justify-content:flex-start/);
  assert.doesNotMatch(html, /\.asset-actions\{[^}]*justify-content:flex-end/,
    "the row is not right-aligned");
  assert.doesNotMatch(html, /\.asset-delete-link\.on\{/,
    "selecting no longer fills the header control");
  assert.doesNotMatch(html, /Add bank account/);
  assert.doesNotMatch(html, /Add other asset/);
});

test("selecting has one Delete control and it lives in the bar", () => {
  const actions = html.slice(html.indexOf("const actions = `<div class=\"asset-actions\">"),
    html.indexOf("const selectHint ="));
  const selecting = actions.slice(actions.indexOf("? `<button"),
    actions.indexOf(": `<button"));
  assert.match(selecting, /class="btn asset-select-cancel"/);
  assert.match(selecting, />Cancel<\/button>/);
  assert.doesNotMatch(selecting, /Delete/,
    "the header control is not a second Delete");
  assert.match(html, /class="btn danger asset-bulk-delete" id="asset-bulk-delete"/);
  assert.match(html, /bulkDeleteBarText\(selSummary\.count/);
  assert.match(html, /id="asset-bulk-delete"\$\{selSummary\.count \? "" : " disabled"\}/,
    "the bar Delete is disabled until something is ticked");
  const selectBar = html.slice(html.indexOf("const selectBar = selecting ?"),
    html.indexOf("const head ="));
  assert.doesNotMatch(selectBar, /bpAssetSelectOff\(\)/,
    "the bar no longer carries a Cancel");
  assert.doesNotMatch(selectBar, />Cancel</);
  assert.equal((selecting.match(/Cancel<\/button>/g) || []).length, 1,
    "selecting has exactly one Cancel, in the header");
  assert.match(html, /\.btn\.danger\.asset-bulk-delete\{[^}]*background:var\(--red\)[^}]*color:var\(--bg\)/,
    "the bar Delete is filled red with page-background text");
});

test("the new asset form waits for a category and clears the old fields", () => {
  assert.match(assetForm, /<option value="" \$\{cat \? "" : "selected"\}>Select an option<\/option>/);
  assert.match(assetForm, /id="s-cat-fields" style="display:\$\{cat \? "contents" : "none"\}"/);
  assert.match(assetForm, /id="asset-save"[\s\S]*?\$\{isNew && !cat \? "disabled" : ""\}>\$\{isNew \? "Continue" : "Save"\}/);
  assert.match(assetForm, /id="s-stage-note">Fields appear after you pick a category/);
  assert.match(assetKinds, /if \(previous && previous !== cat\)/);
  assert.match(assetKinds,
    /document\.querySelectorAll\("#s-cat-fields input, #s-cat-fields select, #s-cat-fields textarea"\)/);
  assert.match(assetKinds, /if \(save\) save\.disabled = !cat/);
});

test("a new demat cannot be created as a folio", () => {
  assert.match(assetForm, /cat === "demat" && isNew \? NEW_DEMAT_KINDS : typesFor\(cat\)/);
  assert.match(assetKinds, /const types = cat === "demat" && newForm \? NEW_DEMAT_KINDS : typesFor\(cat\)/);
  assert.match(assetSave, /New mutual fund folios are not created from this screen/);
});

test("FD, bond and folio creation name the deferred path", () => {
  assert.match(assetSave, /if \(!id && category === "bonds"\)[\s\S]*?New standalone bond portfolios are not created/);
  assert.match(assetSave, /if \(!id && category === "fd" && !val\("s-fd-account"\)\)[\s\S]*?FDs section/);
  assert.match(assetNew, /const allowed = NEW_ASSET_CATEGORIES\.some/);
  assert.match(assetNew, /A fixed deposit is added from its bank account's FDs section/);
  assert.match(assetNew, /Bonds are added inside a Demat account/);
  assert.match(html, /Fixed deposits are added from\s+their bank account's FDs section/);
  assert.match(html, /Bonds are added inside a\s+Demat account/);
});

test("the account page adds bonds with the lean form and an import path", () => {
  const form = html.slice(html.indexOf("function renderBondHoldingForm()"),
    html.indexOf("window.bpBondLabelPreview ="));
  assert.match(form, /const leanAdd = !holdingId/);
  assert.match(form, /Add a bond/);
  assert.match(form, /Required: name, units and what you paid\. Terms can wait\./);
  assert.match(form, /Import a statement<\/button>[\s\S]*?from a broker or the CAS/);
  assert.match(form, /id="bh-issuer"/, "the full form carries the issuer");
  assert.match(form, /bpBondHoldingSave/);
  const save = html.slice(html.indexOf("window.bpBondHoldingSave ="),
    html.indexOf("window.bpBondHoldingDelete ="));
  assert.match(save, /if \(!holdingId\) \{[\s\S]*?bondFormPlan\(\{ name, isin: val\("bh-isin"\), units, cost/);
  assert.doesNotMatch(save, /Enter the interest rate\./);
});

test("the holdings header is one line and keeps no banner or Enter value", () => {
  assert.match(holdings, /const need = bondNeedsDetails\(rows\)/);
  assert.match(holdings, /const statusText = `\$\{s\.count\} holding/);
  assert.match(holdings, /<details class="hold-needs needs-details">/);
  assert.match(holdings, /Fetch online/);
  assert.match(holdings, /onclick="\$\{importAction\}">Import<\/button>/);
  assert.doesNotMatch(holdings, /bpHoldingsEdit\(/);
  assert.doesNotMatch(holdings, /bondGapBannerHtml/);
  assert.match(holdings, /id="holding-select-toggle"/);
  assert.match(holdings, /id="holding-bulk-delete"/);
  assert.match(holdings, /bpHoldingBulkDelete/);
});

test("the inline pencil writes one stored fact and refresh keeps the page", () => {
  assert.match(html, /window\.bpBondFactEdit = \(assetId, holdingId, factKey\)/);
  const book = readFileSync(new URL("./bond-book.js", import.meta.url), "utf8");
  assert.match(book, /data-edit-field="\$\{esc\(f\.edit\.field\)\}"/);
  assert.match(html, /await store\.upsertHolding\(assetId, \{ id: Number\(holdingId\) \|\| holdingId, \.\.\.patch \}\)/);
  assert.match(html, /window\.bpAssetRefresh\(assetId\)/);
  assert.match(html, /event\.key==='Enter'[\s\S]*?this\.blur\(\)/);
  assert.match(html, /event\.key==='Escape'[\s\S]*?bpBondFactCancel/);
});

test("Home and Upcoming read bond lots, and Home still excludes matured", () => {
  assert.match(home, /const bondDue = bondUpcomingItems\(assets, holdingsByAccount, today\)/);
  assert.match(home, /classPart: "bond"/);
  assert.match(home, /when: bondWhenText\(item\.days\)/);
  assert.doesNotMatch(home, /bondMaturityItems/);
  assert.match(upcoming, /bondMaturityItems\(assets, holdingsByAccount, today\)/);
  assert.match(upcoming, /bond: true/);
  assert.match(upcoming, /x\.bond \? \(x\.bondInferred \? "face value inferred" : "face value"\)/);
  assert.match(html, /holdingsDateLabel\(dates, dateLabel\)/);
  assert.match(html, /\["demat", "bonds"\]\.includes\(categoryOf\(a\)\)/);
});
