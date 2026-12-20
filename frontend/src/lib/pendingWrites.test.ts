import { afterEach, expect, it, vi } from "vitest";
import { beginOwnerTransition, completeOwnerTransition, flushPendingWrites, patchWordTopicGroup, postSession, prepareWordTranslation, retryPendingOwnerWrites, savePractice } from "./api";
import { initializeAuthSync } from "./authSync";
import { CLIENT_ID_KEY } from "./clientId";
import { clearToken, setToken } from "./authToken";
import { progressGeneration } from "./progressCache";
import { changeSceneCues } from "./sceneCuesApi";

function accountToken(id: number): string {
  return `header.${btoa(JSON.stringify({ sub: String(id) }))}.signature`;
}

const payload = {
  scenario_id: "cafe",
  messages: [{ role: "user" as const, content: "A latte, please." }],
  overall: 80,
  summary: "",
  tip: "",
  scores: [],
};

afterEach(() => {
  completeOwnerTransition("failed");
  clearToken();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("stops a late interview write when the durable guest changed before its storage event", async () => {
  const fetcher = vi.fn().mockResolvedValue(new Response("{}"));
  vi.stubGlobal("fetch", fetcher);
  localStorage.setItem(CLIENT_ID_KEY, "guest-a");
  const cleanup = initializeAuthSync();
  try {
    localStorage.setItem(CLIENT_ID_KEY, "guest-b");
    await expect(savePractice("interview", 4, "Travel", "Guest A answers")).rejects.toMatchObject({ name: "AbortError" });
    expect(fetcher.mock.calls.some(([path]) => String(path).endsWith("/practice"))).toBe(false);
  } finally {
    cleanup();
  }
});

it("does not let an abandoned prompt prevent guest registration", async () => {
  const controller = new AbortController();
  vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_, reject) => {
    init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
  })));
  const pending = prepareWordTranslation(3, "2026-12-12T01:02:03", controller.signal);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  await expect(flushPendingWrites()).resolves.toBeUndefined();
});

it("waits for an in-flight guest save before registration can switch identity", async () => {
  let release!: (response: Response) => void;
  const response = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const fetchMock = vi.fn(() => response);
  vi.stubGlobal("fetch", fetchMock);

  const save = postSession({ ...payload });

  let flushed = false;
  const flush = flushPendingWrites().then(() => {
    flushed = true;
  });
  await Promise.resolve();
  expect(flushed).toBe(false);

  release(
    new Response(JSON.stringify({ id: 41 }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
  );
  await save;
  await flush;
  expect(flushed).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("retires the failed guest save only after confirmation of the same practice receipt", async () => {
  const submit = (key: string) => savePractice("pronunciation", 85, "Hello", "", undefined, key);
  vi.stubGlobal("fetch", vi.fn()
    .mockRejectedValueOnce(new Error("first delivery lost"))
    .mockRejectedValueOnce(new Error("unrelated write lost"))
    .mockResolvedValueOnce(Response.json({ id: 12 })));
  await expect(submit("first")).rejects.toThrow("first delivery lost");
  await expect(submit("other")).rejects.toThrow("unrelated write lost");
  await submit("first");
  await expect(flushPendingWrites()).rejects.toThrow("unrelated write lost");
  await expect(flushPendingWrites()).resolves.toBeUndefined();
});

it("fails the flush when a tracked guest save fails, so registration can abort", async () => {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ detail: "save unavailable" }), {
    status: 503,
    headers: { "Content-Type": "application/json" },
  }));
  vi.stubGlobal("fetch", fetchMock);

  const save = postSession({ ...payload });
  const handled = save.catch((error) => error);

  await expect(flushPendingWrites()).rejects.toThrow("save unavailable");
  await handled;
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("queues a save that starts after registration begins until identity is decided", async () => {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 42 }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  }));
  vi.stubGlobal("fetch", fetchMock);

  beginOwnerTransition();
  const save = postSession({ ...payload });
  await Promise.resolve();
  expect(fetchMock).not.toHaveBeenCalled();

  setToken(accountToken(7));
  completeOwnerTransition("success", 7);
  await save;
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("waits for a registration transition started in another tab", async () => {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 43 }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  }));
  vi.stubGlobal("fetch", fetchMock);
  localStorage.setItem("spoken-client-id", "guest-other-tab");
  localStorage.setItem("spoken-owner-transition", JSON.stringify({
    id: "other-tab", guestId: "guest-other-tab", startedAt: Date.now(),
  }));

  const save = postSession({ ...payload });
  await Promise.resolve();
  expect(fetchMock).not.toHaveBeenCalled();

  setToken(accountToken(8));
  const outcome = JSON.stringify({ id: "other-tab", status: "success", targetUserId: 8 });
  localStorage.setItem("spoken-owner-transition-outcome", outcome);
  window.dispatchEvent(new StorageEvent("storage", {
    key: "spoken-owner-transition-outcome", newValue: outcome,
  }));
  await save;
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("keeps other tabs saving as guests while legacy registration still blocks a second registration", async () => {
  localStorage.setItem("spoken-client-id", "guest-legacy-tab");
  localStorage.setItem("spoken-owner-transition", JSON.stringify({
    id: "legacy-registration", guestId: "guest-legacy-tab", startedAt: Date.now(), queueWrites: false,
  }));
  const fetcher = vi.fn(async (_path: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    expect(headers.get("X-Client-Id")).toBe("guest-legacy-tab");
    expect(headers.has("Authorization")).toBe(false);
    return Response.json({ id: 14 }, { status: 201 });
  });
  vi.stubGlobal("fetch", fetcher);

  expect(() => beginOwnerTransition()).toThrow("另一个标签页正在注册");
  await expect(postSession(payload)).resolves.toMatchObject({ id: 14 });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("does not send a queued save through an unrelated account token", async () => {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 44 }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  }));
  vi.stubGlobal("fetch", fetchMock);
  beginOwnerTransition();
  const save = postSession({ ...payload });
  await Promise.resolve();

  setToken(accountToken(9));
  completeOwnerTransition("success", 7);
  await expect(save).rejects.toThrow("当前登录账号不是该注册记录的目标账号");
  expect(fetchMock).not.toHaveBeenCalled();
});

it("keeps a queued save when the registration outcome is unknown", async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  beginOwnerTransition();
  const save = postSession({ ...payload });
  await Promise.resolve();

  completeOwnerTransition("unknown", undefined, "response lost");
  await expect(save).rejects.toThrow("response lost");
  expect(fetchMock).not.toHaveBeenCalled();
});

it("rejects a second registration transition in the same tab", () => {
  beginOwnerTransition();
  expect(() => beginOwnerTransition()).toThrow("正在进行");
  completeOwnerTransition("failed");
});


it("retains a failed save for a later registration flush", async () => {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ detail: "save unavailable" }), {
    status: 503,
    headers: { "Content-Type": "application/json" },
  }));
  vi.stubGlobal("fetch", fetchMock);
  const save = postSession({ ...payload }).catch((error) => error);
  await save;
  await expect(flushPendingWrites()).rejects.toThrow("save unavailable");
});


it("keeps an existing account write out of a guest registration transition", async () => {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 45 }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  }));
  vi.stubGlobal("fetch", fetchMock);
  beginOwnerTransition();
  setToken(accountToken(2));

  await postSession({ ...payload });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const headers = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].headers as Record<string, string>;
  expect(headers.Authorization).toBe(`Bearer ${accountToken(2)}`);
  completeOwnerTransition("failed");
});

it("clears a stale transition marker before starting a new registration", () => {
  localStorage.setItem("spoken-owner-transition", JSON.stringify({
    id: "stale", guestId: "guest-stale", startedAt: Date.now() - 24 * 60 * 60 * 1000,
  }));
  const transition = beginOwnerTransition();
  expect(transition.id).not.toBe("stale");
  expect(JSON.parse(localStorage.getItem("spoken-owner-transition")!).id).toBe(transition.id);
  completeOwnerTransition("failed");
});

it("merges queued writes instead of replacing another module's record", async () => {
  const old = {
    id: "old-record", transitionId: "old-transition", guestId: "guest-old",
    path: "/api/sessions", method: "POST", body: "{}", headers: {}, createdAt: Date.now(),
  };
  localStorage.setItem("spoken-owner-pending-writes", JSON.stringify([old]));
  beginOwnerTransition();
  const save = postSession({ ...payload }).catch(() => undefined);
  await Promise.resolve();

  const rows = JSON.parse(localStorage.getItem("spoken-owner-pending-writes")!) as Array<{ id: string }>;
  expect(rows.some((row) => row.id === "old-record")).toBe(true);
  expect(rows.length).toBeGreaterThanOrEqual(2);
  completeOwnerTransition("failed");
  await save;
});

it("sends the same queued record only once when retries race", async () => {
  const token = accountToken(3);
  const record = {
    id: "one-record", transitionId: "one-transition", guestId: "guest-one",
    path: "/api/sessions", method: "POST", body: JSON.stringify(payload),
    headers: {}, createdAt: Date.now(),
  };
  localStorage.setItem("spoken-owner-pending-writes", JSON.stringify([record]));
  localStorage.setItem("spoken-owner-transition-outcome", JSON.stringify({
    id: "one-transition", status: "success", targetUserId: 3,
  }));
  setToken(token);
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ id: 46 }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  }));
  vi.stubGlobal("fetch", fetchMock);

  const counts = await Promise.all([retryPendingOwnerWrites(), retryPendingOwnerWrites()]);
  const saves = fetchMock.mock.calls.filter(([url, init]) =>
    String(url).endsWith("/api/sessions") && init?.method === "POST");
  expect(saves).toHaveLength(1);
  expect(counts[0] + counts[1]).toBe(1);
});


it("does not let a different guest adopt another guest's registration", async () => {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ id: 47 }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  }));
  vi.stubGlobal("fetch", fetchMock);
  localStorage.setItem("spoken-client-id", "guest-B");
  localStorage.setItem("spoken-owner-transition", JSON.stringify({
    id: "guest-A-transition", guestId: "guest-A", startedAt: Date.now(),
  }));

  await postSession({ ...payload });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const headers = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].headers as Record<string, string>;
  expect(headers["X-Client-Id"]).toBe("guest-B");
});

it("does not let an old registration completion clear a newer marker", () => {
  const old = beginOwnerTransition();
  localStorage.setItem("spoken-owner-transition", JSON.stringify({
    id: "newer", guestId: "guest-newer", startedAt: Date.now(),
  }));
  completeOwnerTransition("success", 5, undefined, old.id);
  expect(JSON.parse(localStorage.getItem("spoken-owner-transition")!).id).toBe("newer");
  completeOwnerTransition("failed");
});

it("does not resurrect a record removed by another module", async () => {
  beginOwnerTransition();
  const save = postSession({ ...payload }).catch(() => undefined);
  await Promise.resolve();
  const before = JSON.parse(localStorage.getItem("spoken-owner-pending-writes")!) as Array<{ id: string }>;
  const oldId = before[before.length - 1].id;
  // Simulate another tab confirming and removing that record.
  localStorage.setItem("spoken-owner-pending-writes", JSON.stringify(before.filter((row) => row.id !== oldId)));

  const save2 = postSession({ ...payload }).catch(() => undefined);
  await Promise.resolve();
  const after = JSON.parse(localStorage.getItem("spoken-owner-pending-writes")!) as Array<{ id: string }>;
  expect(after.some((row) => row.id === oldId)).toBe(false);
  completeOwnerTransition("failed");
  await Promise.all([save, save2]);
});

it("retains a late 409 guest-claimed write for claim recovery", async () => {
  localStorage.setItem("spoken-client-id", "guest-late");
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ detail: "guest_data_claimed" }), {
    status: 409,
    headers: { "Content-Type": "application/json" },
  }));
  vi.stubGlobal("fetch", fetchMock);

  const saved = postSession({ ...payload });
  const transition = beginOwnerTransition();
  completeOwnerTransition("success", 11, undefined, transition.id, true);
  await expect(saved).rejects.toThrow("guest_data_claimed");
  const queued = JSON.parse(localStorage.getItem("spoken-owner-pending-writes")!) as Array<{ id: string; guestId: string }>;
  expect(queued.some((row) => row.guestId === "guest-late")).toBe(true);
});

it("replays a queued 204 delete without parsing a body", async () => {
  const token = accountToken(11);
  const record = {
    id: "queued-delete", transitionId: "delete-transition", guestId: "guest-delete",
    path: "/api/words/9", method: "DELETE", body: null, headers: {}, createdAt: Date.now(),
  };
  localStorage.setItem("spoken-owner-pending-writes", JSON.stringify([record]));
  localStorage.setItem("spoken-owner-transition-outcome", JSON.stringify({
    id: "delete-transition", status: "success", targetUserId: 11,
  }));
  setToken(token);
  const fetcher = vi.fn(async () => ({ ok: true, status: 204, json: async () => { throw new SyntaxError("no body"); } }));
  vi.stubGlobal("fetch", fetcher);

  const before = progressGeneration();
  await retryPendingOwnerWrites();
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(progressGeneration()).toBe(before + 1);
  expect(JSON.parse(localStorage.getItem("spoken-owner-pending-writes") || "[]")).toHaveLength(0);
});

it("drops a queued history save when the matching practice was explicitly deleted", async () => {
  const record = {
    id: "deleted-practice-save", transitionId: "restore-test", guestId: "guest-deleted",
    path: "/api/sessions", method: "POST", body: JSON.stringify(payload), headers: {}, createdAt: Date.now(),
  };
  localStorage.setItem("spoken-owner-pending-writes", JSON.stringify([record]));
  localStorage.setItem("spoken-owner-transition-outcome", JSON.stringify({ id: "restore-test", status: "success", targetUserId: 91 }));
  setToken(accountToken(91));
  const fetcher = vi.fn(async () => Response.json({ detail: { code: "practice_record_deleted", message: "已删除" } }, { status: 409 }));
  vi.stubGlobal("fetch", fetcher);
  await retryPendingOwnerWrites();
  await retryPendingOwnerWrites();
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(JSON.parse(localStorage.getItem("spoken-owner-pending-writes") || "[]")).toHaveLength(0);
});

it("retains a late 409 against the original guest after the page switches account", async () => {
  localStorage.setItem("spoken-client-id", "guest-late-a");
  let release!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => { release = resolve; });
  const fetcher = vi.fn(() => pending);
  vi.stubGlobal("fetch", fetcher);

  const save = postSession({ ...payload });
  const transition = beginOwnerTransition();
  completeOwnerTransition("success", 11, undefined, transition.id, true);
  setToken(accountToken(12));
  release(new Response(JSON.stringify({ detail: "guest_data_claimed" }), {
    status: 409,
    headers: { "Content-Type": "application/json" },
  }));
  await expect(save).rejects.toBeInstanceOf(DOMException);

  const rows = JSON.parse(localStorage.getItem("spoken-owner-pending-writes") || "[]") as Array<{ guestId: string; id: string }>;
  expect(rows).toHaveLength(1);
  expect(rows[0].guestId).toBe("guest-late-a");
  expect(rows[0].id).toContain("late-");
});

it("keeps identical content from different guests as separate recovery records", async () => {
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ detail: "guest_data_claimed" }), {
    status: 409,
    headers: { "Content-Type": "application/json" },
  }));
  vi.stubGlobal("fetch", fetcher);

  localStorage.setItem("spoken-client-id", "guest-one");
  const first = postSession({ ...payload });
  const firstTransition = beginOwnerTransition();
  completeOwnerTransition("success", 11, undefined, firstTransition.id, true);
  await expect(first).rejects.toMatchObject({ status: 409 });
  localStorage.setItem("spoken-client-id", "guest-two");
  const second = postSession({ ...payload });
  const secondTransition = beginOwnerTransition();
  completeOwnerTransition("success", 12, undefined, secondTransition.id, true);
  await expect(second).rejects.toMatchObject({ status: 409 });

  const rows = JSON.parse(localStorage.getItem("spoken-owner-pending-writes") || "[]") as Array<{ id: string; guestId: string }>;
  expect(rows).toHaveLength(2);
  expect(new Set(rows.map((row) => row.id)).size).toBe(2);
  expect(new Set(rows.map((row) => row.guestId))).toEqual(new Set(["guest-one", "guest-two"]));
});

it("keeps a post-logout save as guest even when a legacy tab left the claimed ID active", async () => {
  localStorage.setItem("spoken-client-id", "guest-from-legacy-logout");
  const earlier = beginOwnerTransition();
  completeOwnerTransition("success", 11, undefined, earlier.id, true);
  const fetcher = vi.fn(async (_path: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    if (headers.has("X-Claim-Protocol")) {
      return Response.json({ detail: "guest_data_claimed" }, { status: 409 });
    }
    expect(headers.get("X-Client-Id")).toBe("guest-from-legacy-logout");
    expect(headers.has("Authorization")).toBe(false);
    return Response.json({ id: 18 }, { status: 201 });
  });
  vi.stubGlobal("fetch", fetcher);

  await expect(postSession({ ...payload })).resolves.toEqual({ id: 18 });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(JSON.parse(localStorage.getItem("spoken-owner-pending-writes") || "[]")).toHaveLength(0);
});

it("does not retry a late claimed cue write into the old guest space after a different tab changes identity", async () => {
  localStorage.setItem("spoken-client-id", "claim-from-another-tab");
  let release!: (response: Response) => void;
  const late = new Promise<Response>(resolve => { release = resolve; });
  const fetcher = vi.fn().mockReturnValueOnce(late)
    .mockResolvedValueOnce(Response.json({ revision: 1, cues: [] }));
  vi.stubGlobal("fetch", fetcher);

  const saving = changeSceneCues({ scenarioId: "cafe" }, [], { action: "add_hint", sentence: "Can I pay here?" });
  const rejected = expect(saving).rejects.toMatchObject({ name: "AbortError" });
  setToken(accountToken(31));
  release(Response.json({ detail: "guest_data_claimed" }, { status: 409 }));
  await rejected;
  expect(fetcher).toHaveBeenCalledTimes(1);
  await expect(flushPendingWrites()).resolves.toBeUndefined();
});

it("does not retry a claimed cue write before the other tab's identity change is observed locally", async () => {
  localStorage.setItem("spoken-client-id", "claimed-before-tab-reconciles");
  const fetcher = vi.fn(async () => Response.json({ detail: "guest_data_claimed" }, { status: 409 }));
  vi.stubGlobal("fetch", fetcher);

  await expect(changeSceneCues({ scenarioId: "airport" }, [], { action: "add_hint", sentence: "Is this my gate?" }))
    .rejects.toMatchObject({ status: 409 });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("does not replay an unproven claimed group edit in the guest space", async () => {
  localStorage.setItem("spoken-client-id", "claimed-whole-topic");
  const fetcher = vi.fn(async () => Response.json({ detail: "guest_data_claimed" }, { status: 409 }));
  vi.stubGlobal("fetch", fetcher);

  await expect(patchWordTopicGroup("旧报价", "商务英语")).rejects.toMatchObject({ status: 409 });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("continues after a missing delete instead of blocking later saves", async () => {
  const token = accountToken(13);
  localStorage.setItem("spoken-owner-pending-writes", JSON.stringify([
    {
      id: "missing-delete", transitionId: "t13", guestId: "guest-13",
      path: "/api/words/404", method: "DELETE", body: null, headers: {}, createdAt: Date.now(),
    },
    {
      id: "later-save", transitionId: "t13", guestId: "guest-13",
      path: "/api/sessions", method: "POST", body: JSON.stringify(payload), headers: {}, createdAt: Date.now(),
    },
  ]));
  localStorage.setItem("spoken-owner-transition-outcome", JSON.stringify({
    id: "t13", status: "success", targetUserId: 13,
  }));
  setToken(token);
  const fetcher = vi.fn(async (url: string) => {
    if (String(url).includes("/api/words/404")) {
      return new Response(JSON.stringify({ detail: "not found" }), { status: 404, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ id: 9 }), { status: 201, headers: { "Content-Type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetcher);

  await retryPendingOwnerWrites();
  const rows = JSON.parse(localStorage.getItem("spoken-owner-pending-writes") || "[]") as Array<{ id: string }>;
  expect(rows.map((row) => row.id)).toEqual(["missing-delete"]);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("does not count a record held by another tab's send lease", async () => {
  const token = accountToken(14);
  const record = {
    id: "lease-held", transitionId: "t14", guestId: "guest-14",
    path: "/api/sessions", method: "POST", body: JSON.stringify(payload), headers: {}, createdAt: Date.now(),
  };
  localStorage.setItem("spoken-owner-pending-writes", JSON.stringify([record]));
  localStorage.setItem("spoken-owner-transition-outcome", JSON.stringify({
    id: "t14", status: "success", targetUserId: 14,
  }));
  localStorage.setItem("spoken-owner-write-send:lease-held", JSON.stringify({ token: "other-tab", at: Date.now() }));
  setToken(token);
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);

  const sent = await retryPendingOwnerWrites();
  expect(sent).toBe(0);
  expect(fetcher).not.toHaveBeenCalled();
  expect(JSON.parse(localStorage.getItem("spoken-owner-pending-writes") || "[]")).toHaveLength(1);
});


it("rejects a queued save that another tab is sending instead of reporting success", async () => {
  const transition = beginOwnerTransition();
  const save = postSession(payload);
  let record: { id: string } | undefined;
  for (let attempt = 0; attempt < 20 && !record; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const rows = JSON.parse(localStorage.getItem("spoken-owner-pending-writes") || "[]") as Array<{ id: string }>;
    record = rows.find((row) => row.id !== "lease-held" && row.id !== "queued-delete" && row.id !== "missing-delete");
  }
  expect(record).toBeDefined();
  setToken(accountToken(21));
  localStorage.setItem(`spoken-owner-write-send:${record!.id}`, JSON.stringify({ token: "other-tab", at: Date.now() }));
  completeOwnerTransition("success", 21, undefined, transition.id);

  await expect(save).rejects.toThrow(/另一标签/);
  const rows = JSON.parse(localStorage.getItem("spoken-owner-pending-writes") || "[]") as Array<{ id: string }>;
  expect(rows.some((row) => row.id === record!.id)).toBe(true);
});
