import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import { releaseGate, renderHook, waitForRelease, verifyAssets } from "./gate.mjs";

const sha = "1".repeat(40);
const other = "2".repeat(40);
const env = {
  GITHUB_SHA: sha, GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "push",
  GITHUB_REPOSITORY: "example/site", GH_TOKEN: "repo-read", RENDER_DEPLOY_HOOK: "https://api.render.com/deploy/srv-abc?key=private",
  SPOKEN_API_ORIGIN: "https://api.example.test", SPOKEN_SITE_ORIGIN: "https://example.test",
};

function prepared(overrides = {}) {
  const calls = [];
  return {
    calls,
    io: {
      current: async () => sha,
      migrate: async () => { calls.push("migrate"); },
      deployServer: async revision => { calls.push("server " + revision); },
      serverReady: async revision => { calls.push("ready " + revision); },
      publish: async revision => { calls.push("frontend " + revision); },
      siteReady: async revision => { calls.push("verified " + revision); },
      ...overrides,
    },
  };
}

test("production only runs for the tested main commit, including manual rechecks", async () => {
  for (const event of ["push", "workflow_dispatch"]) {
    const { io, calls } = prepared();
    await releaseGate({ ...env, GITHUB_EVENT_NAME: event }, io);
    assert.deepEqual(calls, ["migrate", "server " + sha, "ready " + sha, "frontend " + sha, "verified " + sha]);
  }
  for (const changes of [{GITHUB_REF:"refs/heads/test"}, {GITHUB_EVENT_NAME:"pull_request"}, {GITHUB_SHA:"short"}]) {
    const { io, calls } = prepared();
    await assert.rejects(releaseGate({ ...env, ...changes }, io));
    assert.deepEqual(calls, []);
  }
});

test("failures, stale candidates and overlapping pushes cannot advance to frontend", async () => {
  for (const fail of ["migrate", "deployServer", "serverReady"]) {
    const { io, calls } = prepared({ [fail]: async () => { throw Error("failed"); } });
    await assert.rejects(releaseGate(env, io));
    assert.equal(calls.some(c => c.startsWith("frontend")), false);
  }
  for (const newerAt of [1, 2, 3]) {
    let n=0;
    const { io, calls } = prepared({ current: async () => ++n >= newerAt ? other : sha });
    await assert.rejects(releaseGate(env, io), /main/);
    assert.equal(calls.some(c => c.startsWith("frontend")), false);
    if (newerAt === 1) assert.deepEqual(calls, []);
    if (newerAt === 2) assert.deepEqual(calls, ["migrate"]);
  }
});

test("pins a render.com hook and does not log credentials or accept unrelated hosts", () => {
  const url = renderHook(env.RENDER_DEPLOY_HOOK, sha);
  assert.equal(url.searchParams.get("ref"), sha);
  assert.equal(url.searchParams.get("key"), "private");
  for (const bad of ["", "https://other.test/deploy/srv-abc?key=private", "http://api.render.com/deploy/srv-abc?key=private"]) {
    assert.throws(() => renderHook(bad,sha), error => !String(error).includes("private"));
  }
});

test("a healthy old backend, a failed DB, or a stale site do not pass deployment probes", async () => {
  const api = (revision, database="ok") => Response.json({status:"ok",database},{headers:{"X-Spoken-Release":revision}});
  const replies = [api(other), api(sha,"down"), api(sha)];
  const io = { sleep: async () => {}, attempts: 3, fetcher: async () => replies.shift() };
  await waitForRelease(env.SPOKEN_API_ORIGIN, sha, "backend", io);
  assert.equal(replies.length, 0);
  const page = rev => new Response('<meta name="spoken-release" content="'+rev+'">');
  await assert.rejects(waitForRelease(env.SPOKEN_SITE_ORIGIN, sha, "frontend", { ...io, fetcher: async()=>page(other) }));
  await waitForRelease(env.SPOKEN_SITE_ORIGIN, sha, "frontend", { ...io, fetcher: async()=>page(sha) });
  assert.throws(()=>verifyAssets('<html>'+sha+'</html>', sha));
});

test("release depends on every validation and both providers have direct main builds disabled", () => {
  const read = path => readFileSync(new URL("../../"+path,import.meta.url),"utf8");
  const ci = read(".github/workflows/ci.yml");
  const gate = ci.slice(ci.indexOf("\n  production:"));
  for(const job of ["backend","frontend","keepalive","release-tests"]) assert.match(gate.split("runs-on:")[0],new RegExp(job));
  assert.match(gate,/refs\/heads\/main/);
  assert.match(gate,/SPOKEN_RELEASE_ENABLED/);
  assert.match(gate,/cancel-in-progress: false/);
  assert.match(gate,/queue: max/);
  assert.match(gate,/VERCEL_PROJECT_ID:\?[^\n]*[\s\S]*vercel pull --yes/);
  assert.match(gate,/environment: production/);
  assert.match(gate, /MIGRATION_CA_PEM: \$\{\{ vars\.MIGRATION_CA_PEM \}\}/);
  assert.match(gate, /openssl x509 -in "\$HOME\/\.postgresql\/root\.crt" -noout -checkend 0[\s\S]*node ops\/release\/gate\.mjs/);
  assert.ok(!gate.includes("always()"));
  assert.equal(JSON.parse(read("frontend/vercel.json")).git.deploymentEnabled.main,false);
  assert.match(read("render.yaml"),/autoDeployTrigger: "off"/);
});

test("requires the exact compiled API origin and validates cross-origin browser reads", async () => {
  const { verifyApiTarget, probeLegacyClient } = await import("./gate.mjs");
  const api = env.SPOKEN_API_ORIGIN, site = env.SPOKEN_SITE_ORIGIN;
  for (const suffix of [".invalid", "/other"]) {
    assert.throws(() => verifyApiTarget(JSON.stringify(api + suffix), api));
  }
  verifyApiTarget("const b=" + JSON.stringify(api), api);
  for (const allow of [site, "https://wrong.example", null]) {
    const read = () => probeLegacyClient(api, site, sha, async (url, init) => {
      assert.equal(url, api + "/api/words");
      assert.equal(init.headers.Origin, site);
      assert.equal(init.headers["X-Test-Run-Id"], "release-" + sha);
      assert.ok(init.headers["X-Client-Id"].startsWith("release-"));
      return Response.json([], { headers: allow ? { "Access-Control-Allow-Origin": allow } : {} });
    });
    if (allow === site) await read();
    else await assert.rejects(read, /CORS/);
  }
});
