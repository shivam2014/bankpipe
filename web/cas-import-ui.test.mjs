import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// The import inbox and the CAS card are one module. These checks fail when the
// wiring that keeps the preview, the writer and the receipt on the same plan is
// removed; the planner itself is covered by cas-apply.test.mjs and
// cas-events.test.mjs.
const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const between = (start, end) => {
  const from = html.indexOf(start);
  const to = html.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `could not read ${start} … ${end}`);
  return html.slice(from, to);
};

test("a movements-only statement never offers the replace dialog", () => {
  assert.match(html, /const movementsOnly = !\(cas\.holdings \|\| \[\]\)\.length/);
  assert.match(html, /replacing && !confirmed && !movementsOnly/);
  assert.match(html, /confirmed: allowAbsentRemoval && confirmed && !movementsOnly/);
});

test("the card lets a statement create the demat it also moves", () => {
  // The decision lives in one pure function so the card, the button and the
  // footer cannot disagree: a movement account is placed by an account on file,
  // by a target this import will create from the statement's own rows, or by a
  // target whose empty number the writer fills. The page only reads the verdict.
  assert.match(html, /const gap = movementAccountGap\(\{/);
  assert.match(html, /targets: bundle\.casTargets/);
  assert.match(html, /bundle\.movementBlocked = gap\.blocked/);
  assert.match(html, /gap\.reason/);
  assert.match(html, /!safety\.blocked && !bundle\.movementBlocked/);
});

test("the credit warnings collapse to one line with the detail behind a disclosure", () => {
  assert.match(html, /const digest = importWarningDigest\(warnings\)/);
  assert.match(html, /digest\.groups\.map/);
  assert.match(html, /<details class="import-change-more"><summary>Which/);
});

test("a movement named by its own account receives the disposal without holdings", () => {
  assert.match(html, /const movementBos = new Set/);
  assert.match(html, /const movementHome = movementBos\.has\(accountBo\)/);
  assert.match(html, /movementHome\s*\n?\s*\|\| held\.some/);
  // Only a demat target, so a cost-only portfolio never receives movements.
  assert.match(html, /categoryOf\(account\) !== "demat"/);
});

test("a padded demat is offered and accepted by the movement gap", () => {
  // The page reads the effective category at each of the four CAS filters, so a
  // padded or capitalised demat reaches the movement gap the same way Assets
  // and the import list already accept it.
  assert.match(html,
    /const asset = accounts\.find\(\(item\) => categoryOf\(item\) === "demat"/);
  assert.match(html,
    /\.filter\(\(row\) => categoryOf\(row\.account\) === "demat"\)/);
  assert.match(html, /const demats = all\.filter\(\(a\) => categoryOf\(a\) === "demat"/);
  assert.match(html, /categoryOf\(account\) !== "demat"/);
});

test("a movement BO absent from the holdings table still passes its account", () => {
  assert.match(html, /casMovementAccountBos\(\{ accounts,/);
  assert.match(html, /routeAccounts: route\.accounts/);
});

test("a movement-only demat is seeded into the preview", () => {
  assert.match(html, /casPreviewAccounts\(\{/);
  assert.match(html, /const previewAccounts = casPreviewAccounts/);
  assert.match(html, /for \(const account of previewAccounts\)/);
  assert.match(html, /const headerHoldings = writableHoldings\.length/);
  assert.match(html, /const kindCount = \{\}/);
  assert.match(html, /for \(const holding of writableHoldings\)/);
});

test("the inbox preview includes a movement-named demat missing from the holdings table", () => {
  assert.match(html, /const extraMovementTargets = casPreviewAccounts/);
  assert.match(html, /for \(const extra of extraMovementTargets\)/);
  assert.match(html, /accounts: \[extra\.boId\]/);
});

test("the inbox picks a movement-only demat into its import set", () => {
  assert.match(html, /const units = casImportUnits\(\{/);
  assert.match(html, /movements: cas\.transactions/);
});

test("a zero-unit fund is not shown as a folio unit", () => {
  // The folio units come from casRoute, whose positive-folio rule keeps a
  // zero-unit row in the demat and out of the folio ticks.
  assert.match(html, /filter\(\(group\) => group\.kind === "mf" && group\.folio\)/);
  assert.equal(/casFolioHoldings/.test(html), false);
});

test("the writer groups rows through the shared folio rule", () => {
  assert.match(html, /casGroupByAsset\(\{ holdings: cas\.holdings/);
  assert.match(html, /picked: card\.picked \|\| null/);
});

test("a manual demat target takes the statement's rows, never a positive folio", () => {
  assert.match(html,
    /byAsset\.set\(id, casManualTargetRows\(cas\.holdings, importDay\)\)/);
  // The rule lives in the pure module, so the card, the manual preview and the
  // writer share it.
  assert.match(html, /casManualTargetEvents\(card\.cas\.transactions, card\.cas\.holdings\)/);
  assert.match(html, /casManualTargetEvents\(cas\.transactions, withheldRows\)/);
});

test("the card demat rows use the shared folio rule", () => {
  assert.match(html, /const dematRowsOf = \(bo\) => casDematRows\(writableHoldings, bo\)/);
});

test("unticking a seeded movement-only demat stops its sale", () => {
  assert.match(html, /card\.picked && \(named \|\| movementHome\)/);
});

test("a trade-only statement with no account is not reported ready", () => {
  assert.match(html, /bundle\.movementBlocked/);
  assert.match(html, /!safety\.blocked && !bundle\.movementBlocked/);
  assert.match(html, /No account on file can take this statement's movements/);
});

test("the inbox receipt carries the sold, linked and conflict counts", () => {
  assert.match(html, /sold: outcome\.sold \|\| 0/);
  assert.match(html, /linkedSold: outcome\.linkedSold \|\| 0/);
  assert.match(html, /created: Number\(outcome\.created \|\| 0\)/);
  assert.match(html, /const receipt = bpImportReceipt\(\{ identityOnly, live, label, removed,/);
  assert.match(html, /linkedSold \? \[`\$\{linkedSold\} sale/);
  assert.match(html, /conflicts\.length \? "" : "good"/);
});

test("the CAS preview lists a sold row with its cost", () => {
  assert.match(html, /casSoldLines\(plan, \{ money \}\)/);
});

test("a movement-only card keeps its manual target and says it has no account", () => {
  assert.match(html, /const movementLines = /);
  assert.match(html, /const noHome = !hasTarget/);
  assert.match(html, /No account for these\s+movements yet/);
  assert.match(html, /const manual = \(!route\.demat \|\| !routeHomed\) && manualTargets\.length/);
});

test("the card requires a homed route or a manual target before Import", () => {
  assert.match(html, /\(!!route\.demat && routeHomed\) \|\| \(!!manual && manualTargets\.length > 0\)/);
  assert.match(html, /manualTarget: !!manualTargetId && manualTargetId === assetId/);
  assert.match(html, /onchange="bpCasManualPreview\('\$\{hostId\}', this\.value\)"/);
  assert.match(html, /manualTarget: true,/);
});

test("the preview and the writer share the closed-holding rule", () => {
  assert.match(html, /import \{[^}]*casClosedRow, /);
  assert.equal(/function casClosedRow\(/.test(html), false);
  assert.match(html, /casClosedRow\(row, importDay\)/);
  assert.match(html, /const writableHoldings = casWritableHoldings\(cas\.holdings, cardImportDay\)/);
  assert.match(html, /casManualTargetRows\(cas\.holdings, importDay\)/);
});

test("an identity-only target contributes no rows to the write", () => {
  assert.match(html, /casImportHoldings\(\{ parsed, targets \}\)/);
  assert.match(html, /accounts: scoped\.accounts/);
});

test("linked warnings do not enable Import as if they were sales", () => {
  assert.match(html, /const hasSales = salePlans\.some/);
  assert.match(html, /\.concat\(linkedLines, movementLines\)/);
  assert.equal(/\.concat\(linkedLines, linkedWarnings\)/.test(html), false);
});

test("the CAS inbox matches a folio by its number, not by AMC label or ISIN", () => {
  assert.match(html, /accountKey: group\.folioNo, accountKind: "folio"/);
  assert.match(html, /amc: group\.amc,/);
  // The grouping key is the plan's own key, from the row's AMC as printed. A
  // "Folio" fallback here made the exact offer invisible on the card.
  assert.match(html, /const amc = String\(row\.amc \|\| ""\)\.trim\(\)/);
  assert.match(html, /const key = folioKey\(\{ amc, folioNo \}\)/);
  assert.match(html, /const choiceKey = `\$\{bundle\.key\}:\$\{folioKey\(group\)\}`/);
  assert.match(html, /boId: folioKey\(group\)/);
  assert.match(html, /folio: true, amc: group\.amc/);
});

test("the CAS card groups fund units and sales by folio", () => {
  assert.match(html, /const folioGroups = \[\.\.\.route\.groups, \.\.\.route\.homeless\]/);
  assert.match(html, /const key = folioKey\(group\)/);
  assert.match(html, /folioTail\(group\.folioNo\)/);
  assert.match(html, /normalizeFolio\(holding\.folio\) === normalizeFolio\(group\.folioNo\)/);
  const unitKeys = html.match(
    /const unitKey = \(g\) => \(g\.kind === "mf" && g\.folio\)\s*\n?\s*\? folioKey\(g\)/g) || [];
  assert.equal(unitKeys.length, 2, "the card and the writer share one folio key");
});

test("the inbox keeps a new folio row's cost through the plan", () => {
  assert.match(html,
    /casCostedImportHoldings\(\{ holdings: scoped\.holdings, targets: importTargets \}\)/);
});

test("account creation makes one account per folio, not one per AMC label", () => {
  assert.match(html, /const folioNo = String\(group\.folioNo \|\| ""\)\.trim\(\)/);
  assert.match(html, /const folio = normalizeFolio\(folioNo\)/);
  assert.match(html, /done\.has\(folioKey\(group\)\)\) continue;/);
  assert.match(html, /done\.add\(folioKey\(group\)\);/);
  // Only a folio with no owner anywhere is a new account. A settled owner, a
  // manual total and a contested pair all refuse to create.
  assert.match(html,
    /if \(folioOwnership\(\{ folio: folioNo, amc \}, all\)\.state !== "new"\) continue;/);
  assert.equal(/accountFolios\(a\)\.includes\(folio\)/.test(html), false);
  assert.match(html, /number: folioNo/);
  assert.match(html, /folios: \[folioNo\]/);
  assert.match(html, /folioTail\(folioNo\)/);
  assert.equal(
    /String\(a\.label \|\| ""\)\.toLowerCase\(\)\.includes\(amc\.toLowerCase\(\)\)\)\) continue;/
      .test(html), false);
});

test("a sold-only holdings card keeps its add actions", () => {
  assert.match(html, /No live holdings/);
  assert.match(html, /\$\{isDemat \|\| cat === "bonds" \|\| isFolio/);
});

test("an exact folio offer shows the manual total, not a new-account line", () => {
  assert.match(html, /"Existing folio · choose below"/);
  assert.match(html, /"Kept the manual total"/);
  // The generic identity buttons are hidden for an exact offer, so no click can
  // adopt without the money copy.
  assert.match(html, /target\.offer\?\.basis !== "folio"/);
  assert.match(html, /targetId = offer\.state === "adopt" \? offer\.chosen : ""/);
  assert.match(html, /offer\?\.state === "kept" \? "kept"/);
  assert.match(html, /offer && !targetId && !decided \? "decide"/);
  assert.match(html, /: \(targetRow \? "update" : "create"\)/);
  assert.match(html, /target\.action !== "decide"/);
  assert.match(html, /target\.action === "decide"/);
});

test("the exact keep button passes __skip__ and never creates a second folio", () => {
  assert.match(html, /onChoose\(offer, "__skip__"\)/);
  assert.match(html, /accountId === "__skip__" \? "__skip__"/);
  assert.match(html, /folioChoices\[target\.offer\.key\] = "__skip__"/);
  assert.match(html, /target\.action !== "update"\) \{\s*\n\s*units\.delete/);
  assert.match(html, /offer\.state !== "adopt" && offer\.state !== "kept"/);
  assert.match(html, /Keep the manual total/);
  assert.match(html, /none of its rows were imported/);
  assert.match(html, /const keptKeys = new Set/);
  assert.match(html, /Finish without importing/);
  assert.match(html, /heldFolio === "decide" \? "Choose below"/);
});

test("the offer and the route read the same enriched account list", () => {
  // A manual total without its rows looks value-only; a real home with rows
  // looks the same unless every fund account is enriched before routing.
  assert.match(html, /const assets = await bpCasFundAccounts\(await store\.listAccounts\(\), store\)/);
  assert.match(html, /bpCasFolioPlan\(cas\.holdings, assets, priorChoices\)/);
  assert.match(html, /const folioPlan = bpCasFolioPlan\(cas\.holdings,/);
  assert.match(html, /await bpCasFundAccounts\(await store\.listAccounts\(\), store\),/);
  assert.match(html, /const current = casRoute\(cas,/);
  assert.match(html, /bpCasFundAccounts\(await store\.listAccounts\(\), store\), \{ adopt \}\)/);
});

test("an exact folio unit is disabled while the offer is undecided", () => {
  assert.match(html, /held \|\| conflict \? "disabled" : ""/);
  assert.match(html, /kept the manual total" : "choose below/);
  assert.match(html, /cardState\.picked\.delete\(offer\.key\)/);
  assert.match(html, /cardState\.picked\.delete\(group\.key\)/);
});

test("a contested folio has no target, no create and an honest receipt", () => {
  // The resolver reads the plan's homes and contested states, not the label
  // sort, so the preview names the account the route writes.
  assert.match(html, /const home = folioPlan\.homes\.find/);
  assert.match(html, /const conflict = folioPlan\.contested\.find/);
  assert.match(html, /targetId = bpImportAccountRow\(home\.id\) \? home\.id : ""/);
  assert.match(html, /target\.action === "conflict"/);
  assert.match(html, /action: conflict \? "conflict"/);
  assert.match(html, /Two accounts hold this folio · not imported/);
  assert.match(html, /target\.action !== "conflict"\);/);
  assert.match(html, /none of its rows were\s+imported\. Remove one duplicate/);
  assert.match(html, /units\.delete\(group\.key\)/);
  assert.match(html, /const contested = card\.folioPlan\?\.contested \|\| \[\]/);
  assert.match(html, /two accounts hold this folio · not imported/);
  assert.match(html, /const contestedKeys = new Set/);
});

test("the writer boundary refuses an unanswered folio offer", () => {
  assert.match(html, /function bpCasPendingFolioMessage\(plan\)/);
  assert.match(html, /filter\(\(offer\) => !offer\.chosen\)/);
  assert.match(html, /const pendingFolio = bpCasPendingFolioMessage\(folioPlan\)/);
  assert.match(html, /const pendingFolio = bpCasPendingFolioMessage\(/);
  assert.match(html, /still need the adopt-or-keep/);
});

test("a guess offer says why it is a guess and waits for the choice", () => {
  // The real shape: the number column holds "Payment From …", not a folio. The
  // offer must label the guess and still ask before adopting.
  assert.match(html, /Same fund\?/);
  assert.match(html, /class="import-pill">Guess<\/span>/);
  assert.match(html, /<div class="import-folio-head"><b>Same fund\?<\/b>\$\{guess\}<\/div>/);
  assert.match(html, /The existing row has no folio on file\./);
  assert.match(html, /offer\.chosen === "__create__"/);
  assert.match(html, /offer\.basis !== "folio" && offer\.chosen === "__create__"/);
  assert.match(html, /target\.offer\?\.basis === "guess"/);
  assert.match(html, /Similar account · choose below/);
  assert.match(html, /if \(!targetId && !offer && !match\.tie\)/);
  assert.match(html, /if \(target\.folioChoice === "__create__"\)/);
  assert.match(html, /folioChoices\[target\.offer\.key\] = "__create__"/);
});

test("a value-only folio offer compares the manual total and the statement", () => {
  assert.match(html, /const folioPlan = folioAdoptionPlan\(\{/);
  assert.match(html, /bundle\.folioPlan = folioPlan/);
  assert.match(html, /const offerHtml = target\.offer/);
  assert.match(html, /casFolioOfferHtml\(target\.offer,/);
  assert.match(html, /row\(`Existing \$\{candidate\.label\}`, money\(candidate\.valuePaise\)\)/);
  assert.match(html, /row\("This statement", money\(offer\.valuePaise\)\)/);
  assert.match(html, /diff \? row\("Difference"/);
  assert.match(html, /Adopt into \$\{esc\(candidate\.label\)\}/);
  assert.match(html, /Keep both/);
  assert.match(html, /market movement/);
  assert.match(html, /Keep both counts both; choose it only if the manual total is a separate position\./);
});

test("the guess puts the green on Adopt when the values corroborate it", () => {
  // The gap threshold is the same one the warning uses. Below it, the sole
  // candidate is the likely home, and Keep both is not a default because it
  // counts the same position twice. A warned gap recommends neither.
  assert.match(html, /const recommended = !exact && !large && choosable\.length === 1/);
  assert.match(html, /const adopted = \(candidate\) => chosen === candidate\.id\s*\n\s*\|\| \(!chosen && candidate\.id === recommended\)/);
  assert.match(html, /adopted\(candidate\) \? " primary" : ""/);
  assert.match(html, /chosen === "__create__" \|\| \(!chosen && !choosable\.length\) \? " primary" : ""/);
});

test("the exact folio offer keeps the same structure without the guess", () => {
  assert.match(html, /const guess = exact \? ""/);
  assert.match(html, /const guessWhy = exact \? ""/);
  assert.match(html, /const diff = Number\(candidate\?\.diffPaise\) \|\| 0/);
  assert.match(html, /diff \? row\("Difference"/);
  assert.match(html, /Adopt replaces the manual total\./);
  assert.match(html, /Keep the manual total\. No rows are imported\./);
});

test("the writer routes only the folio targets the person chose", () => {
  assert.match(html, /const adopt = folioPlan\.targets/);
  assert.match(html,
    /casRoute\(cas, await bpCasFundAccounts\(await store\.listAccounts\(\), store\)\)/);
  assert.match(html, /const folioChoices = \{\}/);
  assert.match(html, /casRoute\(cas, accounts, \{ adopt: folioChoices \}\)/);
  assert.match(html, /folioChoices\[target\.offer\.key\] = target\.targetId/);
  assert.match(html, /card\.folioChoices/);
});

test("the receipt says when a folio was adopted, kept or left ambiguous", () => {
  assert.match(html, /was not linked: \$\{offer\.reason\}/);
  assert.match(html, /was not linked because you chose Keep both/);
  assert.match(html, /was not linked; it is a new account and both/);
  assert.match(html, /adopted into \$\{adopted\.label\}/);
});

test("the old CAS card offers adoption and keeps the choice", () => {
  assert.match(html, /window\.bpCasAdoptChoice = \(key, folio, accountId\)/);
  assert.match(html, /card\.folioChoices = \{ \.\.\.\(card\.folioChoices \|\| \{\}\),/);
  assert.match(html, /const folioPlan = bpCasFolioPlan\(cas\.holdings,/);
  assert.match(html, /const adopt = folioPlan\.targets/);
});

test("the old CAS card waits for an exact folio answer before Import", () => {
  assert.match(html, /const undecidedFolio = \(cardState\.folioPlan\?\.offers \|\| \[\]\)/);
  assert.match(html, /offer\.state !== "adopt" && offer\.state !== "kept"/);
  assert.match(html, /&& hasTarget && !safety\.blocked && !undecidedFolio;/);
});

test("adoption replaces the manual total and writes the folio on the account", () => {
  // The manual total goes only when this write actually stored rows: an empty
  // plan must not erase a total it did not replace.
  assert.match(html, /if \(folioAccount && holdings\.length\) \{\s*\n\s*delete meta\.current_value_paise;/);
  assert.match(html, /nextMeta\.folios = \[\.\.\.new Set\(\[\.\.\.known, \.\.\.folios\]\)\]/);
  assert.match(html, /if \(nextNumber\) patch\.number = nextNumber;/);
  // A demat never answers to a folio: only a fund account collects the numbers.
  assert.match(html, /const folios = folioAccount \? \[\.\.\.new Set\(holdings/);
});

test("a statement with no printed total offers keep or a named removal, never a default replace", () => {
  // The card says the statement cannot prove it lists everything.
  assert.match(html, /This statement prints no total\./);
  // The gate is the absence of a printed total, not a client-side flag.
  assert.match(html, /if \(replaceGate && !safety\.totalPrinted\) \{/);
  // The rows and their value are on screen before the destructive choice.
  assert.match(html, /keeps the \$\{one \? "holding" : `\$\{removing\} holdings`\} on file/);
  assert.match(html, /money\(removingPaise\)/);
  assert.match(html, /wouldDrop\.slice\(0, 5\)/);
  // Keeping is the primary; removing is a separate button.
  assert.match(html, /onclick="bpCasImportKeep\('\$\{key\}'\)"/);
  assert.match(html, /onclick="bpCasImportReplaceNoTotal\('\$\{key\}'\)"/);
  // The override is one argument on one call, not a stored acceptance.
  assert.match(html,
    /window\.bpCasImportReplaceNoTotal = \(key = "cas-host"\) =>\s*\n\s*window\.bpCasImport\(key, true, \{ replaceAbsent: true, replaceWithoutTotal: true \}\);/);
  assert.match(html, /replaceWithoutTotal: allowAbsentRemoval && !!opts\.replaceWithoutTotal/);
  assert.equal(/card\.replaceWithoutTotal|state\.replaceWithoutTotal|acceptNoTotal/.test(html),
    false);
});

test("the printed-total dialog keeps its replace path", () => {
  assert.match(html, /} else if \(replaceGate\) \{/);
  // The copy and its buttons live in cas-confirm.js, where the dialog can be
  // rendered and checked without a DOM.
  assert.match(html, /ask\.innerHTML = casConfirmHtml\(\{/);
});

test("the confirm learns the linked cost writes from the same plan", () => {
  assert.match(html, /const linkedPlan = planLinkedSales\(\{ dematPlan: preview,/);
  assert.match(html, /casLinkedWrite\(entry\.plan\)/);
  assert.match(html, /casRefusedCreditKey\(item, assetId\)/);
  assert.match(html, /linked: linkedWrites/);
  assert.equal(/linkedStayed/.test(html), false, "the unreachable guard is gone");
  assert.match(html, /clearedAccounts,/);
  assert.match(html, /refusedCredits: refusedCreditKeys\.size/);
});

test("the CAS receipt counts holding accounts, not cost records", () => {
  assert.match(html, /holdings into \$\{places\} holding account/);
});

test("the CAS writer dates the account from the statement, never from today", () => {
  assert.match(html, /const nextMeta = \{ \.\.\.casNextAccountMeta\(meta, \{/);
});

test("the CAS inbox patches identity before the writer and dates rows from the statement", () => {
  assert.equal((html.match(/const meta = casNextAccountMeta\(metaOf\(account\), \{/g) || []).length, 2,
    "both the pre-write and post-write patches use the one meta function");
  assert.match(html, /casRowStampDate\(cas, today\)/);
});

test("a kept folio keeps its movements out of the preview and the write", () => {
  const resolver = between("function bpImportResolveCas", "function bpImportPlanFiles");
  // The preview list drops the folio's ISIN before any target plans a sale.
  assert.match(resolver, /const withheldRows = \(base\?\.parsed\?\.holdings \|\| \[\]\)\.filter/);
  assert.match(resolver, /const movements = casManualTargetEvents\(base\?\.parsed\?\.transactions \|\| \[\], withheldRows\)/);
  assert.match(resolver, /if \(target\.folio && \(target\.action === "kept" \|\| target\.action === "decide"/);
  assert.match(resolver, /holdings: rows, events: movements,/);
  assert.match(resolver, /assetId: target\.targetId, asOf: bundle\.asOf \|\| "", confirmed: false/);
  // The writer reads the statement's full list, not the scoped subset it was
  // handed by the inbox.
  assert.match(html, /const withheldRows = \(card\.allHoldings \|\| cas\.holdings \|\| \[\]\)\.filter/);
  assert.match(html, /allHoldings: parsed\.holdings/);
});

test("a kept folio does not stop an unrelated movement or manual target", () => {
  assert.match(html, /const writable = \(card\.eventAssets \|\| \[\]\)\.length > 0 \|\| !!manualTarget/);
  assert.match(html, /if \(!window\.bpCasRoute\.groups\.length && !writable\) \{/);
});

test("a choice never carries into a different statement", () => {
  // Both the success path and the drop path clear every prefixed key.
  const apply = between("window.bpImportApplyPlan = async", "window.bpImportApplyAll");
  assert.match(apply, /choice\.startsWith\(`\$\{bundle\.key\}:`\)/);
  const drop = between("window.bpImportDropPlan", "function bpImportScrollBehavior");
  assert.match(drop, /choice\.startsWith\(`\$\{bundle\.key\}:`\)/);
  // The old card keeps its answers only for the file that asked the question.
  assert.match(html, /const sameFile = !!prior\.file && prior\.file === file/);
  assert.match(html, /const priorChoices = sameFile \? \(prior\.folioChoices \|\| \{\}\) : \{\}/);
  assert.match(html, /folioChoices: priorChoices, owner: sameFile \? prior\.owner : undefined/);
});

test("a manual target is a demat, never a fund account", () => {
  assert.match(html, /const manualTargets = assets\.filter\(\(a\) => categoryOf\(a\) === "demat"\s*\n\s*&& !isFolioAccount\(a\)\)/);
});

test("an adopted folio account gets no synthetic DP", () => {
  assert.match(html, /if \(target\.dpName && !target\.folio\) meta\.dp = target\.dpName/);
});

test("the inbox counts and writes the zero-unit folio row with its demat", () => {
  const resolver = between("function bpImportResolveCas", "function bpImportPlanFiles");
  // The zero-unit row is not a folio position, so it is not in the folio group.
  assert.match(resolver, /if \(!\(Number\(row\.quantity\) > 0\)\) continue/);
  // It stays in the demat's rows, which is the account that stores it.
  assert.match(resolver, /!\(row\.category === "mf" && row\.folio && Number\(row\.quantity\) > 0\)/);
});

test("a zero-unit-only statement creates the demat instead of claiming it did", () => {
  // A non-folio mutual-fund group is demat history, not a folio. The create
  // loop must route it to the demat branch or the zero-unit-only statement
  // creates no account while the card says it did.
  assert.match(html, /if \(group\.folio\) \{/);
  assert.equal((html.match(/createdCount \+= 1;/g) || []).length, 2,
    "the folio and demat create branches both count a new account");
  assert.match(html, /if \(!movements && createdCount\) \{/);
});

test("a kept folio does not finish while a movement has no home", () => {
  assert.match(html, /if \(messages\.length && !movementEvents\.length\) \{/);
  // The writer asks the same scoping question per target before any write.
  assert.match(html, /const unhomed = casUnhomedMovements\(\{ events, targets: writeTargets,/);
  assert.match(html, /const reason = `The statement's \$\{one \? "movement has" : "movements have"\} no `/);
});

test("a depository target can never be a fund folio", () => {
  const resolver = between("function bpImportResolveCas", "function bpImportPlanFiles");
  assert.match(resolver, /if \(chosen && isFolioAccount\(chosen\)\) targetId = ""/);
  assert.match(html, /if \(account && isFolioAccount\(account\)\) \{/);
  assert.match(html, /A depository statement cannot attach to a mutual fund/);
  // The movement target list excludes a fund account, by ISIN overlap too.
  assert.match(html, /categoryOf\(account\) !== "demat"\s*\n\s*\|\| isFolioAccount\(account\)\) continue;/);
});

test("dropping an entry clears the answers that belonged to it", () => {
  const drop = between("window.bpImportDropEntry", "window.bpImportDropPlan");
  assert.match(drop, /state\.bundles \|\| \[\]\)\.filter/);
  assert.match(drop, /choice\.startsWith\(`\$\{bundle\.key\}:`\)/);
  assert.match(drop, /delete state\.acceptAsk\[bundle\.key\]/);
});

test("a statement whose every account is new is one press and no chooser", () => {
  // The new-account verdict is one predicate, so the note, the chooser and the
  // button cannot disagree about whether there is a decision.
  const helpers = between("function bpImportCasCreateTargets", "function bpImportCasProposal");
  assert.match(helpers, /target\.action === "create"/);
  assert.match(helpers, /!\(target\.match\?\.matches \|\| \[\]\)\.length/,
    "an account on file is a candidate, never a default create");
  assert.match(helpers, /!target\.offer && !target\.home && !target\.contested/);
  assert.match(helpers, /creates\.length === targets\.length/);
  const status = between("function bpImportPlanStatus", "function bpImportCasCreateTargets");
  assert.match(status, /bpImportCasNewTargets\(bundle\)\.length/);
  assert.match(status, /key: "ready", label: "Ready", tone: "good", note: ""/,
    "a ready statement whose accounts are all new says Ready, not Needs an account");
  const details = between("function bpImportPlanAccountDetails",
    "function bpImportPlanReviewDetails");
  assert.match(details, /bpImportCasNewTargets\(bundle\)\.length \|\| bpImportCasInlineCreate\(plan\)/,
    "no chooser is drawn over accounts that are all new");
  const actions = between("function bpImportPlanActions", "function bpImportPlanRowHtml");
  assert.match(actions, /status\.key === "ready" && bpImportCasNewTargets\(bundle\)\.length/,
    "only a ready all-new plan draws the create press, never a review-blocked one");
  assert.match(actions, /Import and create \$\{count\} accounts/,
    "the one action names how many accounts it creates");
  assert.match(actions, /keys\.map\(\(key\) => jsArg\(key\)\)/,
    "the press carries every new account, not only the first");
  assert.match(html, /createChoice: choice === "__create__"/,
    "a folio the press creates counts as a resolved target");
});

test("an all-new statement that is ready reports Ready, not Needs an account", () => {
  const source = [
    between("function bpImportPlanStatus", "function bpImportCasCreateTargets"),
    between("function bpImportCasCreateTargets", "function bpImportCasProposal"),
  ].join("\n");
  const { bpImportPlanStatus } = new Function("bpImportPlanDateBlocked", `${source}
    return { bpImportPlanStatus };`)(() => false);
  const target = (boId) => ({ boId, action: "create", targetId: "",
    createChoice: false, autoCreate: true, needsChoice: false,
    match: { matches: [] }, offer: null, home: null, contested: null, rows: [{}] });
  const status = bpImportPlanStatus({ ready: true, head: { family: "cas",
    casTargets: [target("9999000012345678"), target("9999000098765432")] } });
  assert.deepEqual(status, { key: "ready", label: "Ready", tone: "good", note: "" });
});
