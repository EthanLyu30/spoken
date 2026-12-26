import assert from "node:assert/strict";
import test from "node:test";
import { firstLoad, checkBudget } from "../../frontend/scripts/bundle-budget.mjs";

test("only static imports, not lazy charts or model assets, enter the initial bundle", () => {
  const manifest = {
    "index.html": { file: "assets/start.js", imports: ["react", "helper"], css: ["base.css"], dynamicImports:["charts"] },
    react: { file: "vendor.js", imports:["helper"] },
    helper: { file: "helper.js", imports:["react"], css: ["base.css"] },
    charts: { file: "charts.js", assets: ["speech.wasm"] },
  };
  assert.deepEqual([...firstLoad(manifest)].sort(), ["assets/start.js", "base.css", "helper.js", "vendor.js"]);
  assert.throws(() => firstLoad({}), /manifest/);
  assert.throws(() => firstLoad({ "index.html": { file: "start.js", imports: ["bad"] }}), /bad/);
});

test("a broken manifest or an over-budget script or stylesheet cannot pass", () => {
  assert.doesNotThrow(() => checkBudget({ js:130*1024, css:23*1024 }));
  for (const sizes of [{js:0,css:2},{js:400*1024,css:2},{js:3,css:128*1024}]) {
    assert.throws(() => checkBudget(sizes));
  }
});
