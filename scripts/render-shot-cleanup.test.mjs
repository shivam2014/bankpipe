// Regression tests for render-shot process ownership.
//
// The failure these cover: a render kills Chrome's main process, deletes the
// profile before Chrome exits, and leaves the whole tree behind when the
// render itself is killed. The next render then starts another Chrome without
// looking at the orphan it left.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromePath } from "./render-shot.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE);
const SCRIPT = join(HERE, "render-shot.mjs");
const PREFIX = "bankpipe-render-";
const CHROME = chromePath();

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function profiles() {
  try {
    return readdirSync(tmpdir()).filter((name) => name.startsWith(PREFIX));
  } catch {
    return [];
  }
}

function chromeProcs() {
  const out = execFileSync("/bin/ps", ["-Awwo", "pid=,ppid=,command="], { encoding: "utf8" });
  const rows = [];
  for (const line of out.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (!match) continue;
    const [, pid, ppid, cmd] = match;
    if (!cmd.includes(CHROME)) continue;
    if (!cmd.includes("--headless")) continue;
    const profile = cmd.match(/--user-data-dir=(\S+)/);
    if (!profile) continue;
    if (!profile[1].includes(PREFIX)) continue;
    rows.push({ pid: Number(pid), ppid: Number(ppid), profile: profile[1] });
  }
  return rows;
}

function killProfile(profile) {
  for (const proc of chromeProcs().filter((row) => row.profile === profile)) {
    try { process.kill(proc.pid, "SIGKILL"); } catch { /* already gone */ }
  }
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* still held */ }
}

async function waitFor(check, ms, label) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = check();
    if (value) return value;
    await sleep(50);
  }
  throw new Error(`timeout: ${label}`);
}

function runRender(args) {
  return spawn(process.execPath, [SCRIPT, ...args], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function waitExit(child, ms = 10000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return child.exitCode ?? child.signalCode;
  }
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout waiting for render exit")), ms);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve(code ?? signal);
    });
  });
}

function makePage() {
  const dir = mkdtempSync(join(tmpdir(), "render-shot-test-"));
  const file = join(dir, "page.html");
  writeFileSync(file, "<!doctype html><html><body><h1 id=x>ok</h1></body></html>");
  return { dir, file };
}

async function startLongRender(before) {
  const page = makePage();
  const out = join(page.dir, "out.png");
  const child = runRender(["--page", page.file, "--width", "390", "--out", out, "--wait", "60000"]);
  const profile = await waitFor(() => {
    const fresh = profiles().filter((name) => !before.has(name));
    for (const name of fresh) {
      const row = chromeProcs().find((candidate) => candidate.profile.endsWith(`/${name}`));
      if (row) return row.profile;
    }
    return null;
  }, 15000, "render Chrome");
  return { child, profile, ...page };
}

test("normal render leaves no Chrome and no profile", { timeout: 60000 }, async () => {
  const before = new Set(profiles());
  const { dir, file } = makePage();
  const out = join(dir, "out.png");
  const child = runRender(["--page", file, "--width", "390", "--out", out, "--wait", "50"]);
  let stderr = "";
  child.stderr.on("data", (data) => { stderr += data; });
  const code = await waitExit(child, 30000);
  assert.equal(code, 0, stderr);
  assert.ok(existsSync(out), "screenshot was not written");
  await sleep(300);
  const leftProfiles = profiles().filter((name) => !before.has(name));
  assert.deepEqual(leftProfiles, [], `profiles left: ${leftProfiles.join(", ")}`);
  const leftChrome = chromeProcs().filter((row) => !before.has(row.profile.split("/").pop()));
  assert.deepEqual(leftChrome.map((row) => row.pid), [], "Chrome left running");
  rmSync(dir, { recursive: true, force: true });
});

test("SIGTERM during a render kills Chrome and removes the profile", { timeout: 60000 }, async () => {
  const before = new Set(profiles());
  const { child, profile, dir } = await startLongRender(before);
  try {
    child.kill("SIGTERM");
    await waitExit(child, 10000);
    await waitFor(() => !chromeProcs().some((row) => row.profile === profile),
      5000, "Chrome exit after SIGTERM");
    await waitFor(() => !existsSync(profile), 5000, "profile removal after SIGTERM");
  } finally {
    killProfile(profile);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SIGKILL leaves an orphan, and the next render reaps it", { timeout: 60000 }, async () => {
  const before = new Set(profiles());
  const { child, profile, dir } = await startLongRender(before);
  try {
    child.kill("SIGKILL");
    await waitExit(child, 10000);
    assert.ok(chromeProcs().some((row) => row.profile === profile),
      "test setup: orphan did not survive SIGKILL");

    const out = join(dir, "second.png");
    const second = runRender(["--page", join(dir, "page.html"), "--width", "390",
      "--out", out, "--wait", "50"]);
    let stderr = "";
    second.stderr.on("data", (data) => { stderr += data; });
    const code = await waitExit(second, 30000);
    assert.equal(code, 0, stderr);
    assert.ok(existsSync(out), "second screenshot was not written");
    await waitFor(() => !chromeProcs().some((row) => row.profile === profile),
      5000, "orphan Chrome reap on next render");
    await waitFor(() => !existsSync(profile), 5000, "orphan profile reap on next render");
  } finally {
    killProfile(profile);
    rmSync(dir, { recursive: true, force: true });
  }
});
