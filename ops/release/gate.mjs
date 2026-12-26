// Production entry point. Only the protected main CI job receives credentials.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const commit = /^[0-9a-f]{40}$/;

function requireValue(env, key) {
  if (!env[key]?.trim()) throw Error("Missing " + key);
  return env[key].trim();
}

export function renderHook(value, sha) {
  let url;
  try { url = new URL(value); } catch { throw Error("Invalid Render deploy hook"); }
  if (url.origin !== "https://api.render.com" || url.username || url.password ||
      !/^\/deploy\/srv-[a-z0-9-]+$/.test(url.pathname) || !url.searchParams.get("key") || !commit.test(sha)) {
    throw Error("Invalid Render deploy hook or revision");
  }
  url.searchParams.set("ref", sha);
  return url;
}

export function verifyAssets(html, sha) {
  if (!commit.test(sha) || !html.includes(`<meta name="spoken-release" content="${sha}">`)) {
    throw Error("Missing or mismatched frontend revision");
  }
}

export function verifyApiTarget(entryScript, api) {
  if (!entryScript.includes(JSON.stringify(api))) throw Error("Frontend API origin mismatch");
}

export async function probeLegacyClient(api, site, sha, fetcher = fetch) {
  const response = await fetcher(api + "/api/words", {
    headers: { Origin: site, "X-Client-Id": "release-" + crypto.randomUUID(), "X-Test-Run-Id": "release-" + sha },
    redirect: "error", signal: AbortSignal.timeout(10000),
  });
  if (api !== site && response.headers.get("access-control-allow-origin") !== site) {
    throw Error("Old frontend CORS probe failed");
  }
  if (!response.ok || !Array.isArray(await response.json())) throw Error("Old frontend compatibility probe failed");
}

export async function waitForRelease(origin, sha, component,
  { fetcher = fetch, attempts = 60, sleep = delay } = {}) {
  const backend = component === "backend";
  for (let i = 0; i < attempts; i++) {
    try {
      const response = await fetcher(origin + (backend ? "/api/ready" : "/"), {
        redirect: "error", cache: "no-store", signal: AbortSignal.timeout(8000),
        headers: { "Cache-Control": "no-cache" },
      });
      if (!response.ok) throw Error("Not ready");
      if (backend) {
        const data = await response.json();
        if (response.headers.get("x-spoken-release") === sha && data.status === "ok" && data.database === "ok") return;
      } else {
        verifyAssets(await response.text(), sha);
        return;
      }
    } catch { /* A rolling deploy can briefly return a timeout or the previous build. */ }
    if (i + 1 < attempts) await sleep(6000);
  }
  throw Error(component + " did not serve the checked revision in time");
}

export async function releaseGate(env, io) {
  const sha = env.GITHUB_SHA;
  if (!commit.test(sha) || env.GITHUB_REF !== "refs/heads/main" ||
      !["push", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME)) throw Error("Only a checked main commit can deploy");
  const assertHead = async () => {
    if (await io.current() !== sha) throw Error("main changed, stopping this release");
  };
  await assertHead();
  await io.migrate();
  await assertHead();
  await io.deployServer(sha);
  await io.serverReady(sha);
  await assertHead();
  await io.publish(sha);
  await io.siteReady(sha);
}

function origin(env, key) {
  const value = requireValue(env, key);
  const url = new URL(value);
  if (url.protocol !== "https:" || url.origin !== value) throw Error("Expected HTTPS origin for " + key);
  return value;
}

function production(env) {
  const api = origin(env, "SPOKEN_API_ORIGIN");
  const site = origin(env, "SPOKEN_SITE_ORIGIN");
  const token = requireValue(env, "GH_TOKEN");
  const repo = requireValue(env, "GITHUB_REPOSITORY");
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw Error("Invalid repository");
  const hook = renderHook(requireValue(env, "RENDER_DEPLOY_HOOK"), env.GITHUB_SHA);
  const db = requireValue(env, "MIGRATION_DATABASE_URL");
  if (!/^postgresql(?:\+psycopg2?)?:\/\//.test(db)) throw Error("PostgreSQL migration URL required");
  const envFor = (...keys) => Object.fromEntries(keys.map(key => [key, requireValue(env, key)]));
  const common = { ...envFor("PATH", "HOME"), CI: "true" };
  const vercel = { ...common, ...envFor("VERCEL_TOKEN", "VERCEL_ORG_ID", "VERCEL_PROJECT_ID") };
  const output = ".vercel/output/static";
  const html = readFileSync(join(output, "index.html"), "utf8");
  verifyAssets(html, env.GITHUB_SHA);
  const entry = html.match(/src="\/(assets\/index-[\w-]+\.js)"/)?.[1];
  if (!entry) throw Error("Frontend entry not found");
  verifyApiTarget(readFileSync(join(output, entry), "utf8"), api);
  return {
    async current() {
      const response = await fetch(`https://api.github.com/repos/${repo}/git/ref/heads/main`, {
        headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json" },
        redirect: "error", signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw Error("Cannot verify main");
      return (await response.json()).object.sha;
    },
    migrate() {
      for (const action of ["upgrade", "check"]) {
        execFileSync("python", ["-m", "app.migrate", action], {
          cwd: "backend", stdio: "inherit", env: { ...common, DATABASE_URL: db },
        });
      }
    },
    async deployServer() {
      const response = await fetch(hook, { method: "POST", redirect: "error", signal: AbortSignal.timeout(20000) });
      if (!response.ok) throw Error("Render refused release");
    },
    async serverReady(sha) {
      await waitForRelease(api, sha, "backend");
      // Check the legacy word-list contract without looking up any learner.
      await probeLegacyClient(api, site, sha);
    },
    publish() {
      execFileSync("vercel", ["deploy", "--prebuilt", "--prod", "--yes"], { stdio: "inherit", env: vercel });
    },
    siteReady: sha => waitForRelease(site, sha, "frontend"),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await releaseGate(process.env, production(process.env));
    console.log("Verified backend and frontend at", process.env.GITHUB_SHA);
  } catch (error) {
    // No provider request URLs, command arguments or database errors in CI.
    const known = /^(Missing |Invalid |Expected |PostgreSQL |Frontend |Only a |main changed|Cannot verify|Render refused|Old frontend|backend did|frontend did)/;
    console.error(known.test(error.message) ? error.message : "Release stopped. Check the last completed provider step.");
    process.exitCode = 1;
  }
}
