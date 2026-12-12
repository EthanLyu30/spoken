import { afterEach, expect, it, vi } from "vitest";
import { getStats, deleteWord, getWords, loginUser, postWord } from "./api";
import { progressGeneration } from "./progressCache";
import { setToken, clearToken, getToken, TOKEN_KEY } from "./authToken";
import { getClientId } from "./clientId";
afterEach(() => { vi.unstubAllGlobals(); clearToken(); });
it("sends a device timezone and invalidates progress after deletion", async () => {
  const fetcher = vi.fn().mockResolvedValue({ok:true,json:async()=>({})});
  vi.stubGlobal("fetch", fetcher);
  await getStats();
  expect(fetcher.mock.calls[0][1].headers["X-Timezone"]).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
  const before = progressGeneration();
  await deleteWord({ id: 1, created_at: "2026-11-25" });
  expect(progressGeneration()).toBe(before + 1);
});
it("rejects a response from a previous account", async () => {
  let resolve!: (value: unknown) => void;
  vi.stubGlobal("fetch", vi.fn(() => new Promise(r => { resolve = r; })));
  setToken("old");
  const pending = getStats();
  setToken("new");
  resolve({ok:true,json:async()=>({today_count:1})});
  await expect(pending).rejects.toThrow();
});

it("falls back to UTC when the device timezone cannot be resolved", async () => {
  const formatter = vi.spyOn(Intl, "DateTimeFormat").mockImplementation(() => { throw new Error("unavailable"); });
  const fetcher = vi.fn().mockResolvedValue({ok:true,json:async()=>({})});
  vi.stubGlobal("fetch", fetcher);
  await getStats();
  expect(fetcher.mock.calls[0][1].headers["X-Timezone"]).toBe("UTC");
  formatter.mockRestore();
});
it("rejects a stale unauthorized response before exposing its status", async () => {
  let resolve!: (value: unknown) => void;
  vi.stubGlobal("fetch", vi.fn(() => new Promise(r => { resolve = r; })));
  setToken("old");
  const pending = getStats();
  setToken("new");
  resolve({ok:false,status:401,json:async()=>({detail:"expired"})});
  await expect(pending).rejects.toMatchObject({name:"AbortError"});
});

it("ends an expired account session without dispatching its pending word write as a guest", async () => {
  const expired = `header.${btoa(JSON.stringify({ sub: "1", exp: Math.floor(Date.now() / 1000) - 120 }))}.signature`;
  const guest = getClientId();
  const fetcher = vi.fn();
  setToken(expired);
  vi.stubGlobal("fetch", fetcher);

  await expect(postWord({ text: "boarding pass" })).rejects.toMatchObject({ status: 401 });
  expect(fetcher).not.toHaveBeenCalled();
  expect(getToken()).toBeNull();
  expect(getClientId()).not.toBe(guest);
});

it("ends the current account session when an authenticated read is rejected", async () => {
  const fetcher = vi.fn().mockResolvedValue({ ok: false, status: 401, json: async () => ({ detail: "未登录或登录已过期" }) });
  setToken("revoked-account");
  vi.stubGlobal("fetch", fetcher);

  await expect(getWords()).rejects.toMatchObject({ status: 401 });
  expect(fetcher).toHaveBeenCalledOnce();
  expect(fetcher.mock.calls[0][1].headers.Authorization).toBe("Bearer revoked-account");
  expect(getToken()).toBeNull();
});

it("preserves a newer login saved by another tab before an old 401 arrives", async () => {
  let resolve!: (value: unknown) => void;
  vi.stubGlobal("fetch", vi.fn(() => new Promise(r => { resolve = r; })));
  setToken("old-account");
  const pending = getWords();
  localStorage.setItem(TOKEN_KEY, "new-account");
  resolve({ ok: false, status: 401, json: async () => ({ detail: "未登录或登录已过期" }) });

  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(getToken()).toBe("new-account");
  expect(localStorage.getItem(TOKEN_KEY)).toBe("new-account");
});

it("preserves an existing session when signing in with the wrong password", async () => {
  setToken("valid-account");
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 401, json: async () => ({ detail: "邮箱或密码不正确" }) }));
  await expect(loginUser("test@example.test", "incorrect")).rejects.toMatchObject({ status: 401 });
  expect(getToken()).toBe("valid-account");
});

it("does not dispatch an old request if identity changes while constructing headers", async () => {
  const client = await import("./clientId");
  const spy = vi.spyOn(client, "getClientId").mockImplementation(() => { setToken("new"); return "device"; });
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  setToken("old");
  await expect(getStats()).rejects.toMatchObject({name:"AbortError"});
  expect(fetcher).not.toHaveBeenCalled();
  spy.mockRestore();
});

it("accepts an empty 204 response when deleting a word", async () => {
  const fetcher = vi.fn().mockResolvedValue({ ok: true, status: 204, json: async () => { throw new SyntaxError("no body"); } });
  vi.stubGlobal("fetch", fetcher);
  const before = progressGeneration();
  await expect(deleteWord({ id: 9, created_at: "2026-11-25" })).resolves.toBeUndefined();
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(progressGeneration()).toBe(before + 1);
});
