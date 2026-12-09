#!/usr/bin/env node
// A runnable check for the Assets pass behaviours that a pure module test
// cannot reach: the per-unit face editor, a no-op blur that keeps provenance
// and does not repaint, a coupon-only clear that stays cleared, and select mode
// with no buttons or pencils inside the card label.
//
// It needs a browser from the Ratchet lease. It never starts Chrome itself:
//
//   ratchet browser run --purpose "assets probe" -- \
//     node web/tools/probe-assets-pass.mjs
//
// The script starts the local app server, seeds a synthetic demat, drives the
// page through the Chrome DevTools Protocol, and exits non-zero on a failed
// assertion. No real statement data is used.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";

const cdp = process.env.BROWSER_CDP_URL;
if (!cdp) {
  console.error("BROWSER_CDP_URL is not set. Run this under: "
    + "ratchet browser run -- node web/tools/probe-assets-pass.mjs");
  process.exit(1);
}
const root = new URL("../../", import.meta.url).pathname;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

const port = await freePort();
const app = `http://127.0.0.1:${port}/`;
const server = spawn(process.execPath, ["web/server.mjs"], {
  cwd: root,
  env: { ...process.env, PORT: String(port) },
  stdio: "ignore",
});

let socket;
try {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const res = await fetch(app);
      if (res.ok) break;
    } catch { /* the server is still starting */ }
    await sleep(100);
    if (attempt === 79) throw new Error("the app server did not start");
  }

  const list = await (await fetch(`${cdp}/json/list`)).json();
  const target = list.find((item) => item.type === "page") || list[0];
  if (!target) throw new Error("the leased browser has no page target");
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((done, fail) => {
    socket.addEventListener("open", done, { once: true });
    socket.addEventListener("error", fail, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.method === "Page.javascriptDialogOpening") {
      send("Page.handleJavaScriptDialog", { accept: true }).catch(() => {});
      return;
    }
    const slot = pending.get(message.id);
    if (slot) {
      pending.delete(message.id);
      if (message.error) slot.reject(new Error(message.error.message));
      else slot.resolve(message.result);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", {
      expression, awaitPromise: true, returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description
        || result.exceptionDetails.text);
    }
    return result.result.value;
  };

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", {
    width: 390, height: 900, deviceScaleFactor: 2, mobile: true,
  });
  await send("Page.navigate", { url: app });
  await sleep(2200);

  // The first load boots the sample database. Set the real mode, reload, then
  // seed the real database. Without this the writes land in the demo store.
  await evaluate(`(() => {
    localStorage.setItem("bankpipe.welcome.seen", "1");
    localStorage.setItem("bankpipe.mode", "local");
    localStorage.setItem("bp.mode", "real");
    document.getElementById("bp-onboard")?.remove();
    return true;
  })()`);
  await send("Page.navigate", { url: app });
  await sleep(2200);
  await evaluate(`document.getElementById("bp-onboard")?.remove(); true`);

  await evaluate(`(async () => {
    const store = await import("./db.js");
    await store.openDb();
    await store.resetDb();
    await store.createAccount({ id: "demat-1", label: "Demat · test · …0001",
      bank: "Test Bank", number: "IN99990000000001", holder: "TEST HOLDER",
      category: "demat", subtype: "equity" });
    await store.createAccount({ id: "bank-1", label: "Test savings", bank: "Test Bank",
      number: "99990000000001", category: "bank", subtype: "savings" });
    await store.createAccount({ id: "fd-unlinked", label: "Unlinked FD",
      category: "fd", subtype: "fd", principal_paise: 10000000, rate_bps: 700,
      start_date: "2025-01-01", maturity_date: "2027-01-01" });
    await store.createAccount({ id: "bank-gone", label: "Gone Bank",
      category: "bank", subtype: "savings", number: "99990000000002" });
    await store.createAccount({ id: "fd-dangling", label: "Dangling FD",
      category: "fd", subtype: "fd", principal_paise: 10000000, rate_bps: 700,
      start_date: "2025-01-01", maturity_date: "2027-01-01",
      meta: JSON.stringify({ linked_account_id: "bank-gone" }) });
    await store.deleteAccount("bank-gone");
    const lots = [
      { label: "11.90% TWO UNIT BOND 03 Dec 2028", security_id: "INE000000201",
        quantity: 2, face_paise: 10000000, cost_paise: 20000000,
        purchase_date: "2024-01-01", coupon_pct: 11.9, coupon_source: "CAS",
        maturity: "2028-12-03", maturity_source: "CAS", frequency: "Yearly",
        rating: "AA" },
      { label: "9.00% CLEARED COUPON BOND 03 Dec 2027", security_id: "INE000000202",
        quantity: 1, face_paise: 10000000, cost_paise: 10000000,
        purchase_date: "2024-01-01", coupon_pct: 9, coupon_source: "CAS",
        maturity: "2027-12-03", maturity_source: "CAS", frequency: "Yearly",
        rating: "AA" },
      { label: "8.00% NOOP VALUE BOND 03 Dec 2027", security_id: "INE000000203",
        quantity: 1, face_paise: 10000000, cost_paise: 10000000,
        purchase_date: "2024-01-01", coupon_pct: 8, coupon_source: "CAS",
        maturity: "2027-12-03", maturity_source: "CAS", frequency: "Yearly",
        rating: "AA", value_paise: 10050000, value_source: "CAS",
        as_of: "2026-09-30" },
    ];
    for (const lot of lots) {
      await store.upsertHolding("demat-1", { ...lot, category: "bond" });
    }
    return true;
  })()`);
  await send("Page.navigate", { url: app });
  await sleep(2200);
  await evaluate(`(() => {
    document.getElementById("bp-onboard")?.remove();
    window.bpAsset("demat-1", "bond");
    return true;
  })()`);
  await sleep(1000);

  const cardBy = (name) => `[...document.querySelectorAll(".bond-card")]
    .find((card) => card.innerText.includes(${JSON.stringify(name)}))`;

  const ready = await evaluate(`({
    title: document.querySelector("#view h1")?.textContent || "",
    cards: document.querySelectorAll(".bond-card").length,
    body: document.body.innerText.slice(0, 300),
  })`);
  assert.ok(ready.cards >= 3, `the demat page has its cards: ${JSON.stringify(ready)}`);

  // 1. A two-unit lot shows and writes the per-unit face.
  const face = await evaluate(`(async () => {
    const card = ${cardBy("TWO UNIT BOND")};
    const pencil = card?.querySelector('[data-fact="face-at-issue"] .bond-inline-edit');
    if (!pencil) {
      throw new Error("face pencil not found; card=" + (card?.innerText || "missing"));
    }
    pencil.click();
    await new Promise((done) => setTimeout(done, 150));
    const input = document.getElementById("bond-inline-value");
    const shown = input.value;
    input.dispatchEvent(new Event("blur"));
    await new Promise((done) => setTimeout(done, 300));
    const row = (await (await import("./db.js")).listHoldings("demat-1"))
      .find((item) => item.security_id === "INE000000201");
    return { shown, face: row.face_paise, quantity: row.quantity };
  })()`);
  assert.equal(face.shown, "1,00,000.00", "the face editor shows one unit");
  assert.equal(face.face, 10000000, "a two-unit blur leaves face_paise unchanged");

  const faceChanged = await evaluate(`(async () => {
    const card = ${cardBy("TWO UNIT BOND")};
    card.querySelector('[data-fact="face-at-issue"] .bond-inline-edit').click();
    await new Promise((done) => setTimeout(done, 150));
    const input = document.getElementById("bond-inline-value");
    input.value = "1,20,000.00";
    input.dispatchEvent(new Event("blur"));
    await new Promise((done) => setTimeout(done, 900));
    const row = (await (await import("./db.js")).listHoldings("demat-1"))
      .find((item) => item.security_id === "INE000000201");
    return { face: row.face_paise, source: row.face_source, asOf: row.face_as_of,
      today: new Date().toISOString().slice(0, 10) };
  })()`);
  assert.equal(faceChanged.face, 12000000, "the changed face is still one unit");
  assert.equal(faceChanged.source, "Manual", "a changed face names its new source");
  assert.equal(faceChanged.asOf, faceChanged.today);

  // 2. A no-op statement blur keeps CAS provenance and does not repaint.
  const noop = await evaluate(`(async () => {
    const card = ${cardBy("NOOP VALUE BOND")};
    card.querySelector('[data-fact="statement-value"] .bond-inline-edit').click();
    await new Promise((done) => setTimeout(done, 150));
    card.querySelector('[data-fact="statement-value"] .bond-inline-edit').click();
    document.querySelector("#view h1").dataset.probe = "kept";
    document.getElementById("bond-inline-value").dispatchEvent(new Event("blur"));
    await new Promise((done) => setTimeout(done, 300));
    const row = (await (await import("./db.js")).listHoldings("demat-1"))
      .find((item) => item.security_id === "INE000000203");
    return { source: row.value_source, asOf: row.as_of,
      marker: document.querySelector("#view h1")?.dataset.probe || "",
      editor: !!document.getElementById("bond-inline-value") };
  })()`);
  assert.equal(noop.source, "CAS", "a no-op blur keeps the statement source");
  assert.equal(noop.asOf, "2026-09-30");
  assert.equal(noop.marker, "kept", "a no-op blur does not repaint the page");
  assert.equal(noop.editor, false, "a second pencil click does not stack an editor");

  // 3. Clearing only the coupon stays cleared, even though the name prints it.
  const coupon = await evaluate(`(async () => {
    const card = ${cardBy("CLEARED COUPON BOND")};
    card.querySelector('[data-fact="coupon"] .bond-inline-edit').click();
    await new Promise((done) => setTimeout(done, 150));
    const input = document.getElementById("bond-inline-value");
    input.value = "";
    input.dispatchEvent(new Event("blur"));
    await new Promise((done) => setTimeout(done, 800));
    const store = await import("./db.js");
    const row = (await store.listHoldings("demat-1"))
      .find((item) => item.security_id === "INE000000202");
    const after = ${cardBy("CLEARED COUPON BOND")};
    const fact = after?.querySelector('[data-fact="coupon"]');
    const bonds = await import("./bonds.js");
    const analytics = bonds.bondAnalytics(row);
    return { coupon: row.coupon_pct, source: row.coupon_source,
      analyticsCoupon: analytics?.couponPct ?? null,
      analyticsFace: analytics?.faceTotal ?? 0,
      factText: fact?.textContent || "" };
  })()`);
  assert.equal(coupon.coupon, null);
  assert.equal(coupon.source, "cleared");
  assert.equal(coupon.analyticsCoupon, null, "the old label rate is not a coupon");
  assert.equal(coupon.analyticsFace, 10000000, "the principal still reaches the totals");
  assert.doesNotMatch(coupon.factText, /9\.00?%/,
    "the row does not read the old rate back from the label");

  const gaps = await evaluate(`(() => {
    const details = document.querySelector("details.hold-needs");
    if (details) details.open = true;
    return {
      summary: details?.querySelector("summary")?.innerText || "",
      rows: details?.innerText || "",
      bar: document.querySelector(".bond-summary")?.innerText || "",
    };
  })()`);
  assert.match(gaps.rows, /coupon missing/i,
    "the disclosure names the cleared coupon as the need");
  assert.match(gaps.bar, /Principal left/,
    "the book totals still carry the principal");
  assert.match(gaps.bar, /₹/);

  const fetched = await evaluate(`(async () => {
    const realFetch = window.fetch;
    window.fetch = async (url, opts) => {
      if (String(url).includes("/__market/bond")) {
        return new Response(JSON.stringify({
          details: { source: "SMEST", coupon: 9.5, maturity: "2029-12-03",
            face: 100000, frequency: "Yearly", nextInterest: "2027-12-03",
            rating: { text: "AA" }, issuer: "TEST ISSUER" },
          market: null,
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return realFetch(url, opts);
    };
    try {
      await window.bpBondFetchAll("demat-1");
    } finally {
      window.fetch = realFetch;
    }
    await new Promise((done) => setTimeout(done, 300));
    const row = (await (await import("./db.js")).listHoldings("demat-1"))
      .find((item) => item.security_id === "INE000000202");
    return { coupon: row.coupon_pct, source: row.coupon_source,
      maturity: row.maturity };
  })()`);
  assert.equal(fetched.coupon, null, "Fetch online does not refill a cleared coupon");
  assert.equal(fetched.source, "cleared");
  assert.equal(fetched.maturity, "2027-12-03", "the stored maturity is kept");

  // 4. Select mode hides every button and pencil inside the card label.
  const select = await evaluate(`(async () => {
    document.getElementById("holding-select-toggle").click();
    await new Promise((done) => setTimeout(done, 800));
    const cards = [...document.querySelectorAll(".bond-card")];
    return { labels: cards.length,
      tag: cards[0]?.tagName,
      buttons: cards.reduce((n, card) => n + card.querySelectorAll("button").length, 0),
      pencils: cards.reduce((n, card) =>
        n + card.querySelectorAll("[data-edit-field]").length, 0),
      ticks: cards.reduce((n, card) =>
        n + card.querySelectorAll('input[type="checkbox"]').length, 0) };
  })()`);
  assert.ok(select.labels >= 3);
  assert.equal(select.tag, "LABEL", "the card itself is the tick target");
  assert.equal(select.buttons, 0, "no button sits inside the label");
  assert.equal(select.pencils, 0, "no pencil survives select mode");
  assert.ok(select.ticks >= 3);

  // 5. An existing unlinked FD stays unlinked when its form is saved.
  const fd = await evaluate(`(async () => {
    window.bpAsset("fd-unlinked");
    await new Promise((done) => setTimeout(done, 900));
    const picker = document.getElementById("s-fd-account");
    const before = picker?.value ?? "missing";
    await window.bpAssetSave("fd-unlinked");
    await new Promise((done) => setTimeout(done, 900));
    const store = await import("./db.js");
    const row = (await store.listAccounts()).find((item) => item.id === "fd-unlinked");
    let meta = {};
    try { meta = JSON.parse(row.meta || "{}"); } catch (e) {}
    return { before, link: meta.linked_account_id || "" };
  })()`);
  assert.equal(fd.before, "", "an unlinked FD opens on Not linked");
  assert.equal(fd.link, "", "saving an unlinked FD does not attach the first bank");

  // 6. A link whose bank was deleted shows as unlinked and saves empty.
  const dangling = await evaluate(`(async () => {
    window.bpAsset("fd-dangling");
    await new Promise((done) => setTimeout(done, 900));
    const picker = document.getElementById("s-fd-account");
    const before = picker?.value ?? "missing";
    const option = picker?.selectedOptions[0]?.textContent || "";
    await window.bpAssetSave("fd-dangling");
    await new Promise((done) => setTimeout(done, 900));
    const store = await import("./db.js");
    const row = (await store.listAccounts()).find((item) => item.id === "fd-dangling");
    let meta = {};
    try { meta = JSON.parse(row.meta || "{}"); } catch (e) {}
    return { before, option, link: meta.linked_account_id || "" };
  })()`);
  assert.equal(dangling.before, "", "a dangling FD opens on the blank option");
  assert.match(dangling.option, /bank removed/i);
  assert.equal(dangling.link, "", "saving a dangling FD clears the stale link");

  console.log(JSON.stringify({
    ok: true,
    face: face.shown,
    noopSource: noop.source,
    coupon: coupon.source,
    fetchedCoupon: fetched.coupon,
    select: { buttons: select.buttons, pencils: select.pencils },
    fdLink: fd.link,
    danglingLink: dangling.link,
  }, null, 2));
} finally {
  if (socket) socket.close();
  server.kill("SIGTERM");
}
