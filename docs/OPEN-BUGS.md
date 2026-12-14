# Open bugs

Recorded 12 Dec 2026, with the app live at `a6b07b8`.

Two bugs were recorded. Both were in the import path and reported by the owner.
Both are fixed and merged to `main` on 14 Dec 2026. Everything below is what
was observed or measured; suspicion is marked as suspicion.

---

## 1. Picked files disappear from the import queue

**What the owner saw**

1. Open Import in a real database.
2. Choose files, then select four files at once:
   - `holdings-report.xlsx`
   - `holdings-report-2.xlsx`
   - `upcoming-cashflows.xlsx`
   - `upcoming-cashflows-2.xlsx`
3. Two rows appear:
   - `holdings-report.xlsx`, Ready
   - `upcoming-cashflows.xlsx`, Ready
4. The two `-2` files are absent. No error, no notice, no account question.

The question "why is there no radio picker" has a separate answer: the picker
only renders when a file still needs an account. Both visible rows already
match one, so the press replaces the picker. A file waiting for an account
would show the picker, so the missing pair is not waiting. It is gone.

**What was measured**

- A reproduction in the demo store with the same four files shows all four
  entering the queue as entries. The loss therefore happens after the drop,
  during grouping or preparation, not in the picker.
- The queue's internal state is not exposed in the UI, so the point of loss is
  not visible from the page.
- No alert, console error or receipt records the loss.

**Suspected causes (not proven)**

- A bundle rule that folds a second file of the same kind and report date into
  the first row without saying so.
- Routing a file to the bank queue, which is a different list.
- A duplicate rule keyed on the already-imported report.
- A render that omits entries which are neither ready nor asking a question.

**Planned fix**

1. A fate line under the drop zone: one line per picked file, with the file
   name and exactly one state:
   - Ready, and the account it matches
   - Waiting for an account
   - Bundled into the row above, naming that row
   - Sent to the bank queue
   - Refused, with the reason
2. The list collapses behind a summary once every file is ready, so it does
   not add noise in the normal case.
3. Then remove whichever rule drops a file, or make it name itself.
4. Tests: four files in, four lines out; a bundled file names its bundle; a
   refused file names its reason; nothing is ever dropped without a line.

**Status**

Fixed 14 Dec 2026 and merged to `main` in the `import-fates` merge. The drop was
not a bundle rule. When a file
matched an account, `bpImportInboxPrepare` called `sourceRecordableAccount`
without importing it, threw `ReferenceError`, and skipped the line that builds
the plans. `bpImportInboxRender` then hid every entry that already had a
`bundleKey` but no plan, which is why the files disappeared with no notice.

The helper is imported now, and the render keeps any entry no plan owns instead
of hiding it on `bundleKey`. The fate line under the drop zone shows one line per
picked file: Ready with its account, Waiting for an account, Bundled into the
named row, Sent to the bank queue, or Refused with the reason. It collapses to a
summary only when every file is ready. Tests cover the four-file drop, a file
with no plan, a folded duplicate and a refused file.

The two `-2` files are not lost. Dropped together with both DigiFinn demats on
file, the owner's four files each show Ready against their own account: the
older pair on the first demat, the `-2` pair on the second. Each cashflow report
matches its demat by the bonds it lists, not by a printed number.

A static check in `web/page-imports.test.mjs` now fails when the page's module
calls a name that a local module exports but the page never imported. The page
itself is covered too: `scripts/check-import-drop.mjs` drops a synthetic
workbook into the real Import screen in headless Chrome and fails on a page
error or a fate that does not name its account. Both were proven against this
bug by removing the import and watching them fail. The `test` workflow runs the
web suite and the drop check on every pull request.

---

## 2. Importing an existing database asks for the passphrase twice

**What the owner saw**

1. Reset BankPipe.
2. Import an existing database.
3. Enter the database passphrase in the import dialog.
4. Press Import and replace.
5. The app then shows Unlock BankPipe and asks for the same passphrase again.

**What is known from the code**

- The import dialog resolves with the passphrase, writes the sealed file, and
  then calls the open path with that same passphrase, before going to Home.
- So either the open throws at that moment and the app shows its alert and
  reloads, or something reloads the page between the write and the open.
- The owner's report does not say whether an alert appeared. That single detail
  separates the two cases.

**Planned reproduction**

Create a database with a known passphrase, copy its sealed bytes out of the
browser, reset, then import those bytes and watch whether Home appears or the
Unlock screen does. This is a synthetic database, no real data.

**Planned fix**

- If the open throws, show the real reason in the dialog and keep the
  passphrase field, instead of falling back to a generic Unlock screen.
- If a reload happens, remove it from that path, or carry the passphrase in
  memory across it. The passphrase is never stored.
- Tests: a successful import lands on Home; an import that cannot open says why
  and does not silently become an Unlock screen.

**Status**

Fixed 14 Dec 2026. Reproduced first with a synthetic sealed database in the
browser: reset, import through the onboarding file picker, and the page
reloaded into `Unlock BankPipe` with no alert. The reload was the cause, not a
thrown open. The onboarding path wrote the file and then reloaded, which
dropped the in-memory passphrase before any open was attempted.

The fix moves the open into the import dialog: the passphrase that unlocked the
file is handed to `openDb` before the dialog closes, and the onboarding picker
finishes on Home instead of reloading. The passphrase stays in memory and is
never stored. A wrong passphrase keeps the dialog open with
"That passphrase did not open this file. Nothing was changed." An open that
fails after the write says the database was replaced and a snapshot was kept,
then names the reason.

Tests: `web/import-sealed.test.mjs` drives the real dialog handler and the
picker handler. Browser check: after a reset and import, Home renders unlocked;
a wrong passphrase leaves the database empty and the dialog open.

---

## Not a bug, for context

- The two 2027 rows in the owner's ledger are statement summary lines read as
  transactions by an older parser. New imports refuse a row with no narration.
  Existing rows are hidden reversibly on open, with a notice and Undo.
- Clearing all data now removes lockers and saved settings and says so.
- Database repairs run once by version.
