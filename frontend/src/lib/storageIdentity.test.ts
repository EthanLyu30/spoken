import {afterEach,beforeEach,expect,it,vi} from "vitest";
beforeEach(()=>{vi.resetModules();localStorage.clear();sessionStorage.clear();});
afterEach(()=>{vi.restoreAllMocks();localStorage.clear();sessionStorage.clear();});
it.each(["getItem","setItem"] as const)("keeps a unique stable guest when storage %s fails",async(method)=>{
  vi.spyOn(Storage.prototype,method).mockImplementation(()=>{throw new Error("storage denied");});
  const first=await import("./clientId");
  const id=first.getClientId();
  expect(id).not.toBe("anon");expect(first.getClientId()).toBe(id);
  vi.resetModules();
  const second=await import("./clientId");
  expect(second.getClientId()).not.toBe(id);
});
it.each(["anon","ANON","u:1","   "])("replaces a reserved or empty persisted guest ID %s",async(id)=>{
  localStorage.setItem("spoken-client-id",id);
  const {getClientId}=await import("./clientId");
  const actual=getClientId();
  expect(actual).not.toBe(id);expect(actual.trim()).not.toBe("");
});
it("keeps an existing real guest identity if subsequent storage reads fail",async()=>{
  localStorage.setItem("spoken-client-id","existing-device");
  const {getClientId}=await import("./clientId");
  expect(getClientId()).toBe("existing-device");
  vi.spyOn(Storage.prototype,"getItem").mockImplementation(()=>{throw new Error("storage denied");});
  expect(getClientId()).toBe("existing-device");
});
it("starts a fresh guest after accessible site identity storage is cleared",async()=>{
  localStorage.setItem("spoken-client-id","previous-device");
  const {getClientId}=await import("./clientId");expect(getClientId()).toBe("previous-device");
  localStorage.removeItem("spoken-client-id");
  const fresh=getClientId();expect(fresh).not.toBe("previous-device");expect(getClientId()).toBe(fresh);
});
it("preserves explicit guest history when a failed rotation can only remove the old ID", async () => {
  localStorage.setItem("spoken-client-id", "guest-with-history");
  const client = await import("./clientId");
  const denied = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
  const next = client.rotateClientId();
  expect(next).not.toBe("guest-with-history");
  expect(client.browserGuestHistoryIds()).toEqual([next, "guest-with-history"]);
  denied.mockRestore();
  expect(client.getClientId()).toBe(next);
  vi.resetModules();
  const restored = await import("./clientId");
  expect(restored.browserGuestHistoryIds()).toEqual([next, "guest-with-history"]);
  expect(restored.getClientId()).toBe(next);
});

it("does not recreate intentionally cleared guest history on logout", async () => {
  const client = await import("./clientId");
  client.getClientId();
  localStorage.clear();
  const next = client.rotateClientId();
  expect(client.browserGuestHistoryIds()).toEqual([next]);
});

it("rejects the previous active guest if another tab archived it but could not replace it", async () => {
  const client = await import("./clientId");
  const old = client.getClientId();
  vi.resetModules();
  const other = await import("./clientId");
  const write = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
    if (key === "spoken-client-id") throw new Error("quota");
    write.call(this, key, value);
  });
  vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => { throw new Error("restricted"); });
  other.rotateClientId();
  expect(client.getClientId()).not.toBe(old);
  expect(client.browserGuestHistoryIds()).toContain(old);
});

it("uses the tab's backup after reload when only local storage denies rotation", async () => {
  localStorage.setItem("spoken-client-id", "retired-visitor");
  const client = await import("./clientId");
  const write = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
    if (this === localStorage) throw new Error("quota");
    write.call(this, key, value);
  });
  vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => { throw new Error("restricted"); });
  client.rotateClientId();
  vi.resetModules();
  const reloaded = await import("./clientId");
  const active = reloaded.getClientId();
  expect(active).not.toBe("retired-visitor");
  expect(reloaded.browserGuestHistoryIds()).toEqual([active, "retired-visitor"]);
  vi.restoreAllMocks();
  expect(reloaded.getClientId()).toBe(active);
  sessionStorage.clear();
  vi.resetModules();
  expect((await import("./clientId")).browserGuestHistoryIds()).toEqual([active, "retired-visitor"]);
});
it("uses the new account token after overwrite failure and none after removal failure",async()=>{
  localStorage.setItem("spoken-token","old-account-token");
  const tokens=await import("./authToken");
  expect(tokens.getToken()).toBe("old-account-token");
  vi.spyOn(Storage.prototype,"setItem").mockImplementation(()=>{throw new Error("quota");});
  tokens.setToken("new-account-token");
  expect(tokens.getToken()).toBe("new-account-token");
  vi.spyOn(Storage.prototype,"removeItem").mockImplementation(()=>{throw new Error("storage denied");});
  tokens.clearToken();expect(tokens.getToken()).toBeNull();
});
it("retains the current token in memory when storage later becomes unreadable",async()=>{
  const tokens=await import("./authToken");tokens.setToken("current-account-token");
  vi.spyOn(Storage.prototype,"getItem").mockImplementation(()=>{throw new Error("storage denied");});
  expect(tokens.getToken()).toBe("current-account-token");
});
it("does not silently adopt another tab's token while reading the current request identity", async () => {
  localStorage.setItem("spoken-token", "account-a");
  const tokens = await import("./authToken");
  expect(tokens.getToken()).toBe("account-a");
  localStorage.setItem("spoken-token", "account-b");
  expect(tokens.getToken()).toBe("account-a");
});
