import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

// Vite records dynamicImports separately. They are not part of first paint.
export function firstLoad(manifest) {
  const visited = new Set();
  const files = new Set();
  function visit(key) {
    if (visited.has(key)) return;
    const chunk = manifest[key];
    if (!chunk?.file) throw Error("Missing Vite manifest chunk: " + key);
    visited.add(key);
    files.add(chunk.file);
    for (const path of chunk.css ?? []) files.add(path);
    for (const dependency of chunk.imports ?? []) visit(dependency);
  }
  visit("index.html");
  return files;
}

const limits = { js: 144 * 1024, css: 26 * 1024 };

export function checkBudget(totals) {
  for (const [suffix, limit] of Object.entries(limits)) {
    if (!(totals[suffix] > 0 && totals[suffix] <= limit)) {
      throw Error(`Expected 1–${limit} gzip bytes of initial ${suffix}, received ${totals[suffix]}`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const directory = process.argv[2] || "dist";
  const manifest = JSON.parse(readFileSync(join(directory, ".vite/manifest.json"), "utf8"));
  const totals = { js:0, css:0 };
  for (const file of firstLoad(manifest)) {
    const suffix = file.split(".").pop();
    if (!Object.hasOwn(totals, suffix)) throw Error("Unexpected first load file " + file);
    const bytes = gzipSync(readFileSync(join(directory, file))).length;
    totals[suffix] += bytes;
    console.log(file, bytes);
  }
  console.log("Initial gzip bytes", totals);
  checkBudget(totals);
}
