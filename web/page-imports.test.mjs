import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// The page's module script lives inside index.html, so a name can be used
// without being imported and nothing fails until that branch runs. That is how
// a matched import file threw ReferenceError and vanished. This check reads the
// same text a browser would: every bare name that a local module exports and
// the page calls must come from an import or a local declaration.

const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const moduleScript = html.match(/<script type="module">([\s\S]*?)<\/script>/);
assert.ok(moduleScript, "index.html carries a module script");
const source = moduleScript[1];

// Drop comments, strings and template text so a word in prose is not a use.
function bareCode(text) {
  let out = "";
  let index = 0;
  while (index < text.length) {
    const two = text.slice(index, index + 2);
    const char = text[index];
    if (two === "//") {
      const end = text.indexOf("\n", index);
      index = end === -1 ? text.length : end;
    } else if (two === "/*") {
      const end = text.indexOf("*/", index + 2);
      index = end === -1 ? text.length : end + 2;
    } else if (char === '"' || char === "'" || char === "`") {
      index += 1;
      while (index < text.length && text[index] !== char) {
        if (text[index] === "\\") index += 1;
        index += 1;
      }
      index += 1;
      out += " ";
    } else {
      out += char;
      index += 1;
    }
  }
  return out;
}

const code = bareCode(source);

function importSpecs(text) {
  const specs = [];
  const pattern = /\bimport\s*(?:[\w$]+\s*,\s*)?(?:(\*\s*as\s+[\w$]+)|\{([^}]*)\})\s*from\s*["'](\.\/[^"']+)["']/g;
  for (const match of text.matchAll(pattern)) {
    const names = [];
    if (match[1]) names.push(match[1].replace(/\*\s*as\s+/, ""));
    for (const piece of (match[2] || "").split(",")) {
      const part = piece.trim();
      if (!part) continue;
      const alias = part.split(/\s+as\s+/);
      names.push((alias[1] || alias[0]).trim());
    }
    specs.push({ path: match[3], names });
  }
  return specs;
}

function exportsOf(path) {
  const text = readFileSync(new URL(path, import.meta.url), "utf8");
  const names = new Set();
  for (const match of text.matchAll(/export\s+(?:async\s+)?(?:function|class)\s+([\w$]+)/g)) {
    names.add(match[1]);
  }
  for (const match of text.matchAll(/export\s+(?:const|let|var)\s+([\w$]+)/g)) {
    names.add(match[1]);
  }
  for (const match of text.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const piece of match[1].split(",")) {
      const part = piece.trim();
      if (!part) continue;
      const alias = part.split(/\s+as\s+/);
      names.add((alias[1] || alias[0]).trim());
    }
  }
  return names;
}

function localNames(text) {
  const names = new Set();
  for (const match of text.matchAll(/(?:^|\s)(?:async\s+)?function\s+([\w$]+)/g)) {
    names.add(match[1]);
  }
  for (const match of text.matchAll(/(?:^|\s)(?:const|let|var|class)\s+([\w$]+)/g)) {
    names.add(match[1]);
  }
  return names;
}

test("every exported name the page calls is imported", () => {
  const specs = importSpecs(source);
  assert.ok(specs.length > 40, `expected the page's module imports, found ${specs.length}`);
  const imported = new Set(specs.flatMap((spec) => spec.names));
  for (const match of source.matchAll(/\{([^{}\n]*)\}\s*=\s*await\s+import\(\s*["'](\.\/[^"']+)["']\s*\)/g)) {
    for (const piece of match[1].split(",")) {
      const part = piece.trim();
      if (!part) continue;
      const alias = part.split(/\s*:\s*/);
      imported.add((alias[1] || alias[0]).trim());
    }
  }
  const declared = localNames(code);
  const missing = [];
  for (const spec of specs) {
    for (const name of exportsOf(spec.path)) {
      if (imported.has(name) || declared.has(name)) continue;
      const use = new RegExp(`(?<![\\w$.])${name.replace(/\$/g, "\\$")}\\s*\\(`);
      if (use.test(code)) missing.push(`${name} (from ${spec.path})`);
    }
  }
  assert.deepEqual(missing, [],
    `index.html calls names it never imported: ${missing.join(", ")}`);
});
