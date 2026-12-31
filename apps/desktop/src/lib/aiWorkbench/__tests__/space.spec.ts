// @vitest-environment happy-dom
import { createApp, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newDoc, useAiSpace, type Doc, type Login, type Space, type SpaceStatus } from "../space";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));

const login: Login = { mode: "milierx", serverUrl: "https://identity.invalid", username: "alice", password: "fixture" };
const status = (workspace: string, extras: Partial<SpaceStatus> = {}): SpaceStatus => ({
  workspace,
  mode: workspace === "local" ? "local" : "milierx",
  displayName: workspace,
  conflicts: [],
  logs: [],
  pending: 0,
  ...extras,
});
const session = (title: string) => newDoc("session", { title, messages: [] }, "session-" + title);
const calls = (name: string) => invoke.mock.calls.filter(([command]) => command === name).map(([, args]) => args);
const syncs = () => calls("ai_space_sync");
const advance = async (ms = 1) => {
  await vi.advanceTimersByTimeAsync(ms);
  await nextTick();
};

let app: App | undefined;
let space: Space;
let active: SpaceStatus;
let files: Map<string, Doc[]>;
let online: boolean;
let syncResult: () => Promise<SpaceStatus>;
let searchResult: () => Promise<unknown[]>;
let knowledge: { bound: boolean; running: boolean; chunks: number; ocrPending: number; lastSuccess: number | null };

function network(enabled: boolean) {
  online = enabled;
  window.dispatchEvent(new Event(enabled ? "online" : "offline"));
}

async function mount(user = "local") {
  active = status(user);
  app = createApp({
    setup() {
      space = useAiSpace();
      return () => null;
    },
  });
  app.mount(document.createElement("div"));
  await advance();
  expect(space.ready).toBe(true);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-01T12:00:00Z"));
  online = true;
  vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
  files = new Map(["local", "alice", "bob"].map((id) => [id, [session(id)]]));
  knowledge = { running: false, bound: false, chunks: 1, ocrPending: 0, lastSuccess: null };
  syncResult = async () => active;
  searchResult = async () => [];
  invoke.mockReset().mockImplementation(async (command: string, args) => {
    if (command === "ai_space_status") return active;
    if (command === "ai_space_login") return (active = status(args.request.username));
    if (args.workspace !== active.workspace) throw new Error("个人空间已切换");
    if (command === "ai_space_logout") return (active = status("local"));
    if (command === "ai_space_load") return files.get(args.workspace) ?? [];
    if (command === "ai_space_save") {
      const batch: Doc[] = args.documents;
      const old = files.get(args.workspace) ?? [];
      files.set(args.workspace, [...batch, ...old.filter((d) => !batch.some((b) => b.id === d.id))]);
      return;
    }
    if (command === "ai_space_sync") return syncResult();
    if (command === "ai_knowledge_start") knowledge = { ...knowledge, running: true, bound: true };
    if (command === "ai_knowledge_cancel") knowledge = { ...knowledge, running: false };
    if (["ai_knowledge_start", "ai_knowledge_cancel", "ai_knowledge_status"].includes(command)) {
      return { productOnly: false, ...knowledge, username: args.workspace };
    }
    if (command === "ai_knowledge_search") return searchResult();
    throw new Error("Unexpected command " + command);
  });
});

afterEach(() => {
  app?.unmount();
  app = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("AI personal workspace on desktop", () => {
  it("does not request an image when the source is unbound, learning, offline, syncing or conflicted", async () => {
    const id = "f".repeat(64);
    await mount();
    const reject = async () => {
      await expect(space.restoreImage(id)).rejects.toThrow("无法补充原图");
    };
    await reject();
    knowledge = { ...knowledge, bound: true, running: true };
    await space.refreshKnowledge();
    await reject();
    knowledge.running = false;
    await space.refreshKnowledge();
    network(false);
    await reject();
    network(true);
    space.syncing = true;
    await reject();
    space.syncing = false;
    space.status = status("local", { conflicts: [{ id: "abc", kind: "knowledge", version: "1" }] });
    await reject();
    space.status = status("local");
    await expect(space.restoreImage("bad-id")).rejects.toThrow();
    expect(calls("ai_knowledge_restore_image")).toHaveLength(0);
    const valid = "data:image/png;base64,YQ==";
    invoke.mockResolvedValueOnce(valid);
    expect(await space.restoreImage(id)).toBe(valid);
    expect(calls("ai_knowledge_restore_image")).toEqual([{ workspace: "local", id }]);
    invoke.mockResolvedValueOnce("https://example.test/not-local.png");
    await expect(space.restoreImage(id)).rejects.toThrow("格式无效");
  });
  it("imports a same-name local original offline as plain Base64, then queues sync only for the owner", async () => {
    online = false;
    await mount("alice");
    const id = "c".repeat(64);
    const file = new File(["abc"], "测试.png");
    await expect(space.importImage("unknown", file)).rejects.toThrow();
    await expect(space.importImage(id, new File([], file.name))).rejects.toThrow("非空");
    const valid = "data:image/png;base64,YWJj";
    invoke.mockResolvedValueOnce(valid);
    expect(await space.importImage(id, file)).toBe(valid);
    expect(calls("ai_knowledge_import_image")).toEqual([{ workspace: "alice", id, name: file.name, data: "YWJj" }]);
    expect(calls("ai_space_save")).toHaveLength(0);
    expect(space.status.pending).toBe(1);
    expect(syncs()).toHaveLength(0);
    network(true);
    await advance(600);
    expect(syncs()).toEqual([{ workspace: "alice", resolutions: undefined }]);
  });
  it("accepts only local attachment identifiers and supported raster data for the reader", async () => {
    online = false;
    await mount();
    const id = "a".repeat(64);
    for (const invalid of ["", id.toUpperCase(), id.slice(1), "http://example.invalid/img", "../image.png"]) expect(await space.readImage(invalid)).toBeNull();
    expect(calls("ai_knowledge_image")).toHaveLength(0);
    const maxImage = "data:image/png;base64," + Buffer.alloc(8 * 1024 * 1024).toString("base64");
    invoke.mockResolvedValueOnce(maxImage);
    expect((await space.readImage(id))?.length).toBe(maxImage.length);
    for (const type of ["jpeg", "png", "gif", "webp"]) {
      const uri = "data:image/" + type + ";base64,YWJj";
      invoke.mockResolvedValueOnce(uri);
      expect(await space.readImage(id)).toBe(uri);
      expect(invoke).toHaveBeenLastCalledWith("ai_knowledge_image", { workspace: "local", id });
    }
    for (const unsafe of ["https://example.invalid/img.png", "file:///image.png", "data:image/svg+xml;base64,YQ==", "data:image/png,raw", "data:image/png;base64,bad:'", "data:text/html;base64,YQ==", null]) {
      invoke.mockResolvedValueOnce(unsafe);
      expect(await space.readImage(id)).toBeNull();
    }
    expect(syncs()).toHaveLength(0);
  });
  it("drops a previous user's pending image response after logout", async () => {
    await mount("alice");
    let finish!: () => void;
    invoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve("data:image/png;base64,YQ==");
        }),
    );
    const result = space.readImage("b".repeat(64));
    await space.open("logout");
    finish();
    expect(await result).toBeNull();
  });
  it("checks only distinct locators in bounded batches and hides knowledge when status is unavailable", async () => {
    await mount();
    const sources = Array.from({ length: 65 }, (_, i) => ({ id: "doc-" + i, title: "标题", text: "资料" }));
    expect(await space.visibleKnowledge(sources)).toBeUndefined();
    expect(calls("ai_knowledge_visible")).toHaveLength(0);
    invoke.mockResolvedValueOnce({ ...knowledge, productOnly: true });
    await space.refreshKnowledge();
    invoke.mockResolvedValueOnce(Array(64).fill(true)).mockResolvedValueOnce([false]);
    const visible = await space.visibleKnowledge([...sources, sources[0], { title: "附件", text: "个人" }]);
    expect(visible?.size).toBe(64);
    expect(visible?.has("id:doc-64")).toBe(false);
    expect(calls("ai_knowledge_visible").map((batch) => batch.references.length)).toEqual([64, 1]);
    expect(JSON.stringify(calls("ai_knowledge_visible"))).not.toContain("资料");
    invoke.mockRejectedValueOnce(new Error("unavailable"));
    await expect(space.refreshKnowledge()).rejects.toThrow("unavailable");
    expect(await space.visibleKnowledge(sources)).toEqual(new Set());
    expect(calls("ai_knowledge_visible")).toHaveLength(2);
  });
  it("keeps checking earlier citations after switching the current knowledge site", async () => {
    await mount();
    invoke.mockResolvedValueOnce({ ...knowledge, bound: true, productOnly: false, checkReferences: true });
    await space.refreshKnowledge();
    expect(space.restrictKnowledge).toBe(true);
    invoke.mockResolvedValueOnce([false, true]);
    const visible = await space.visibleKnowledge([
      { id: "old", title: "旧引用", text: "旧资料" },
      { id: "new", title: "新引用", text: "新资料" },
    ]);
    expect(visible).toEqual(new Set(["id:new"]));
  });
  it("only saves local drafts on disk across polling and reconnects", async () => {
    await mount();
    const draft = session("draft");
    await space.save(draft);
    network(false);
    network(true);
    await advance(600_000);
    expect(space.label).toBe("仅本机");
    expect(calls("ai_space_save")).toEqual([{ workspace: "local", documents: [expect.objectContaining({ id: draft.id })] }]);
    expect(syncs()).toEqual([]);
    expect(calls("ai_knowledge_start")).toEqual([]);
    expect(space.sessions.map((d) => d.id)).toContain(draft.id);
  });

  it("reconciles a signed-in user's offline edits after reconnect without importing guest documents", async () => {
    await mount();
    await space.open(login);
    await advance();
    expect(calls("ai_space_login")).toEqual([{ request: login }]);
    expect(syncs()).toEqual([{ workspace: "alice", resolutions: undefined }]);
    expect(space.sessions.map((d) => d.id)).toEqual(["session-alice"]);
    network(false);
    const draft = session("offline");
    await space.save(draft);
    await advance(360_000);
    expect(space.status.pending).toBe(1);
    expect(space.label).toContain("离线");
    expect(syncs()).toHaveLength(1);
    expect(files.get("alice")?.map((d) => d.id)).toContain(draft.id);
    syncResult = async () => {
      files.get("alice")!.push(session("cloud"));
      return status("alice", { lastSync: Date.now() });
    };
    network(true);
    await advance(600);
    expect(syncs()).toHaveLength(2);
    expect(space.status.pending).toBe(0);
    expect(space.sessions.map((d) => d.id).sort()).toEqual(["session-alice", "session-cloud", "session-offline"]);
    expect(files.get("local")?.map((d) => d.id)).toEqual(["session-local"]);
  });

  it.each(["local", "cloud"] as const)("waits for an explicit %s decision tied to the exact conflict revision", async (choice) => {
    const conflict = { id: "session-alice", kind: "session", version: "both-edits" };
    syncResult = async () => status("alice", { conflicts: [conflict], pending: 1 });
    await mount("alice");
    expect(space.label).toBe("有同步冲突");
    network(false);
    network(true);
    await advance(360_000);
    expect(syncs()).toHaveLength(1);
    syncResult = async () => status("alice");
    await space.sync([{ ...conflict, choice }], true);
    expect(syncs()[1]).toEqual({ workspace: "alice", resolutions: [{ ...conflict, choice }] });
    expect(space.status.conflicts).toEqual([]);
    expect(space.status.pending).toBe(0);
  });

  it("resolves documents offline using an ID or a legacy locator without sending the excerpt", async () => {
    online = false;
    await mount();
    const source = { title: "目录", text: "摘录", url: "https://example.invalid/wiki/42" };
    const full = { id: "kb", kind: "page", title: "目录", text: "整篇内容", partial: false, titleOnly: false, related: [] };
    invoke.mockResolvedValueOnce(full);
    expect(await space.readDocument(source)).toEqual(full);
    invoke.mockResolvedValueOnce(full);
    expect(await space.readDocument({ ...source, id: "kb" })).toEqual(full);
    expect(await space.readDocument({ title: "上传资料", text: "本机文件" })).toBeNull();
    expect(calls("ai_knowledge_read")).toEqual([
      { workspace: "local", url: source.url },
      { workspace: "local", id: "kb" },
    ]);
    expect(syncs()).toEqual([]);
  });

  it("drops the old document if the workspace changes before the reader gets its response", async () => {
    await mount("alice");
    let finish!: () => void;
    invoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ id: "a", text: "old document" });
        }),
    );
    const reading = space.readDocument({ id: "a", title: "title", text: "excerpt" });
    await space.open("logout");
    finish();
    expect(await reading).toBeNull();
  });

  it("retains the retry queue on failure and backs off before retrying", async () => {
    await mount("alice");
    syncResult = async () => status("alice", { error: "连接失败", pending: 1 });
    await space.save(session("retry"));
    await advance(5000);
    expect(space.label).toBe("同步待重试");
    expect(syncs()).toHaveLength(2);
    syncResult = async () => status("alice");
    await advance(19_999);
    expect(syncs()).toHaveLength(2);
    await advance(1);
    expect(syncs()).toHaveLength(3);
    expect(space.status.error).toBeUndefined();
    expect(space.sessions.map((d) => d.id)).toContain("session-retry");
  });

  it("drops another user's pending search result and cancels their deferred sync on logout", async () => {
    await mount("alice");
    let resolve!: (value: unknown[]) => void;
    searchResult = () =>
      new Promise((done) => {
        resolve = done;
      });
    const hit = space.search("旧用户的资料");
    await space.save(session("first"));
    await space.open("logout");
    expect(calls("ai_space_logout")).toEqual([{ workspace: "alice" }]);
    expect(space.workspace).toBe("local");
    expect(space.sessions.map((d) => d.id)).toEqual(["session-local"]);
    expect(space.kb?.username).toBe("local");
    resolve([{ title: "old account" }]);
    expect(await hit).toEqual([]);
    await advance(6000);
    expect(syncs()).toHaveLength(1);
    await space.open({ ...login, username: "bob" });
    await advance();
    expect(space.sessions.map((d) => d.id)).toEqual(["session-bob"]);
    expect(syncs().map((s) => s.workspace)).toEqual(["alice", "bob"]);
  });

  it("clears old data immediately when another window changes identity during sync", async () => {
    await mount("alice");
    let finish!: (s: SpaceStatus) => void;
    syncResult = () =>
      new Promise((done) => {
        finish = done;
      });
    const pending = space.sync();
    await advance();
    expect(space.syncing).toBe(true);
    active = status("bob");
    window.dispatchEvent(new Event("focus"));
    await advance();
    expect(space.ready).toBe(false);
    expect(space.sessions).toEqual([]);
    expect(space.kb).toBeUndefined();
    await expect(space.save(session("blocked"))).rejects.toThrow();
    syncResult = async () => active;
    finish(status("alice"));
    await pending;
    await advance();
    expect(space.ready).toBe(true);
    expect(space.workspace).toBe("bob");
    expect(space.sessions.map((d) => d.id)).toEqual(["session-bob"]);
    expect(space.kb?.username).toBe("bob");
  });

  it("reopens the new workspace if another window switches accounts during a pending learning command", async () => {
    await mount("alice");
    let complete!: () => void;
    invoke.mockImplementationOnce(
      () =>
        new Promise((done) => {
          complete = () => done({ ...knowledge, username: "alice", bound: true, running: true });
        }),
    );
    const started = space.control("start");
    active = status("bob");
    window.dispatchEvent(new Event("focus"));
    await advance();
    expect(space.ready).toBe(false);
    expect(space.sessions).toEqual([]);
    complete();
    await started;
    await advance();
    expect(space.ready).toBe(true);
    expect(space.workspace).toBe("bob");
    expect(space.kb?.username).toBe("bob");
    expect(space.kb?.running).toBe(false);
    expect(space.sessions.map((d) => d.id)).toEqual(["session-bob"]);
  });

  it("surfaces a failed write without pretending it was saved and lets the next write continue", async () => {
    await mount();
    invoke.mockRejectedValueOnce(new Error("写入失败 https://user:private@site.invalid/path?secret=private"));
    await expect(space.save(session("lost"))).rejects.toThrow("写入失败");
    expect(space.error).toBe("写入失败 https://site.invalid/path");
    expect(space.sessions.map((d) => d.id)).not.toContain("session-lost");
    await space.save(session("saved"));
    expect(space.sessions.map((d) => d.id)).toContain("session-saved");
  });

  it("keeps guest data available after a failed login without queuing an upload", async () => {
    await mount();
    invoke.mockRejectedValueOnce(new Error("身份验证失败"));
    await space.open(login);
    expect(space.error).toBe("身份验证失败");
    expect(space.workspace).toBe("local");
    expect(space.ready).toBe(true);
    expect(space.sessions.map((d) => d.id)).toEqual(["session-local"]);
    await advance(10_000);
    expect(syncs()).toEqual([]);
  });

  it("defers cloud sync until manual learning completes and never puts source credentials in the document queue", async () => {
    await mount("alice");
    const source = { url: "https://docs.invalid", username: "user", password: "test-only" };
    await space.control("start", source);
    expect(calls("ai_knowledge_start")).toEqual([{ workspace: "alice", source, ocr: false }]);
    await space.sync();
    expect(syncs()).toHaveLength(1);
    knowledge = { ...knowledge, running: false, lastSuccess: Date.now() };
    await advance(6501);
    expect(syncs()).toHaveLength(2);
    expect(space.kb?.running).toBe(false);
    expect(calls("ai_space_save")).toEqual([]);
    expect(JSON.stringify(syncs())).not.toContain(source.password);
  });

  it("resumes due learning only when online and never starts a second run while busy", async () => {
    online = false;
    knowledge.bound = true;
    await mount();
    await advance(4000);
    expect(calls("ai_knowledge_start")).toHaveLength(0);
    network(true);
    await advance(40_000);
    expect(calls("ai_knowledge_start")).toEqual([{ workspace: "local", source: undefined, ocr: false }]);
    await advance(35_000);
    expect(calls("ai_knowledge_start")).toHaveLength(1);
    expect(syncs()).toEqual([]);
  });

  it("requires explicit automatic OCR opt-in and disables it after cancellation", async () => {
    knowledge = { ...knowledge, bound: true, lastSuccess: Date.now(), ocrPending: 1 };
    await mount();
    await advance(4000);
    expect(calls("ai_knowledge_start")).toEqual([]);
    await space.prefs({ autoOcr: true });
    await advance(30_000);
    expect(calls("ai_knowledge_start")).toEqual([{ workspace: "local", source: undefined, ocr: true }]);
    await space.control("cancel");
    expect(space.preferences.autoOcr).toBe(false);
    await advance(95_000);
    expect(calls("ai_knowledge_start")).toHaveLength(1);
  });

  it("stops polling and unsubscribes from network and focus events on unmount", async () => {
    await mount("alice");
    await space.save(session("pending"));
    app!.unmount();
    app = undefined;
    const before = invoke.mock.calls.length;
    network(false);
    network(true);
    window.dispatchEvent(new Event("focus"));
    await advance(600_000);
    expect(invoke.mock.calls).toHaveLength(before);
  });
});
