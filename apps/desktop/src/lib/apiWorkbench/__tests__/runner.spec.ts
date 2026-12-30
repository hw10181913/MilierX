// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { createApp, h, nextTick, ref, type App } from "vue";
import { createRequest, type ApiRequest, type ApiResponse, type Pair } from "../model";
import { createAssertion } from "../assertions";
import { previewRequest, runCollection, summarize, exportRunReport } from "../runner";
import { sendRequest } from "../transport";
import CollectionRunner from "@/components/apiWorkbench/CollectionRunner.vue";

vi.mock("../transport", () => ({ sendRequest: vi.fn() }));
const send = vi.mocked(sendRequest);
const saved = (name: string, changes: Partial<ApiRequest> = {}): ApiRequest => ({ ...createRequest(), name, url: "https://example.invalid/" + name, ...changes });
const reply = (status = 200, changes: Partial<ApiResponse> = {}): ApiResponse => ({ status, body: "{}", statusText: "", headers: [], size: 2, durationMs: 19, binary: false, truncated: false, ...changes });
const options = (signal = new AbortController().signal) => ({ signal, confirmed: false, stopOnFailure: false, update: vi.fn() });
const plan = (...requests: ApiRequest[]) => requests.map((request) => previewRequest(request, []));

let app: App | undefined;
afterEach(() => {
  app?.unmount();
  app = undefined;
  document.body.replaceChildren();
  vi.resetAllMocks();
});

it("previews saved requests without sending, hiding private path values and query parameters", () => {
  const variables = [{ key: "id", value: "private-path", secret: true, active: true }];
  const savedRequest = saved("one", { url: "https://example.invalid/<<id>>?t=private-query", timeoutMs: 250 });
  expect(previewRequest(savedRequest, variables)).toMatchObject({ target: "https://example.invalid/…?…", issue: "", timeoutMs: 250 });
  expect(previewRequest(savedRequest, variables, 1400).timeoutMs).toBe(1400);
  expect(previewRequest(savedRequest, [], 0).issue).toBeTruthy();
  expect(send).not.toHaveBeenCalled();
});

it("never sends disabled protocols or requests missing auth values", async () => {
  const previews = plan(
    saved("stream", { kind: "sse" }),
    saved("socket", { kind: "websocket" }),
    saved("token", { authType: "bearer" }),
    saved("password", { authType: "basic", username: "demo" }),
    saved("api", { authType: "api-key", authKey: "X-Site", headers: [{ key: "X-Site", value: "", active: true }] }),
    saved("header", { headers: [{ key: "Authorization", value: "Bearer ", active: true }] }),
    saved("private", { headers: [{ key: "X-Private", value: "", active: true, secret: true }] }),
    saved("query", { params: [{ key: "apiKey", value: "", active: true }] }),
    saved("body", { method: "POST", bodyType: "form", form: [{ key: "password", value: "", active: true }] }),
    saved("bad", { url: "file:///sample" }),
    saved("placeholder", { url: "{{host}}/items" }),
  );
  expect(previews.every((p) => !!p.issue)).toBe(true);
  const rows = await runCollection(previews, [], options());
  expect(rows.every((row) => row.state === "skipped")).toBe(true);
  expect(send).not.toHaveBeenCalled();
});

it("requires confirmation before any write or GraphQL call", async () => {
  for (const req of [saved("write", { method: "DELETE" }), saved("gql", { kind: "graphql", body: "query { user { id } }" })]) {
    await expect(runCollection(plan(saved("read"), req), [], options())).rejects.toThrow(/确认/);
  }
  expect(send).not.toHaveBeenCalled();
});

it("rejects incomplete imports and unsupported scripts before sending and rechecks when running", async () => {
  const blocked = plan(saved("import", { importWarnings: ["missing authentication"] }), saved("script", { testScript: 'pm.environment.set("id",1)' }), saved("syntax", { testScript: "broken test" }));
  expect(blocked[0].issue).toContain("导入");
  expect(blocked.slice(1).every((item) => item.issue.includes("测试脚本"))).toBe(true);
  const [changed] = plan(saved("changed"));
  changed.request.importWarnings = ["missing body"];
  const rows = await runCollection([...blocked, changed], [], options());
  expect(rows.every((row) => row.state === "skipped" && row.reason === "invalid")).toBe(true);
  expect(send).not.toHaveBeenCalled();
});

it("dispatches the exact URL previewed even with dynamic path and query variables", async () => {
  send.mockResolvedValue(reply());
  const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
  try {
    const [item] = plan(saved("remove", { method: "DELETE", url: "https://example.invalid/orders/{{$timestamp}}?t=<<$timestamp>>" }));
    expect(item.target).toBe("https://example.invalid/orders/1?…");
    clock.mockReturnValue(2000);
    const rows = await runCollection([item], [], { ...options(), confirmed: true });
    expect(send.mock.calls[0][0].url).toBe("https://example.invalid/orders/1?t=1");
    expect(exportRunReport(rows, "start")).not.toContain("example.invalid");
  } finally {
    clock.mockRestore();
  }
});

it("runs once, serially, against a fixed snapshot and reports 4xx expectations independently from HTTP failures", async () => {
  const variables: Pair[] = [{ key: "code", value: "404", active: true }];
  const first = saved("first", { assertions: [{ ...createAssertion("status"), expected: "<<code>>" }] });
  const second = saved("second", { testScript: 'pm.test("Not found", () => pm.response.to.have.status(404));' });
  const last = saved("last", { method: "POST", bodyType: "json", body: '{"ok":true}', timeoutMs: 1234 });
  const opts = { ...options(), confirmed: true };
  let release!: (response: ApiResponse) => void;
  send
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    )
    .mockResolvedValueOnce(reply(404))
    .mockResolvedValueOnce(reply(404))
    .mockResolvedValueOnce(reply());
  const pending = runCollection(plan(first, second, saved("third"), last), variables, opts);
  expect(send).toHaveBeenCalledTimes(1);
  const updates = opts.update.mock.calls;
  expect(updates[updates.length - 1][0][0].state).toBe("running");
  last.body = "modified";
  variables[0].value = "1";
  release(reply(404));
  const rows = await pending;
  expect(send.mock.calls.map(([wire]) => new URL(wire.url).pathname)).toEqual(["/first", "/second", "/third", "/last"]);
  expect(send.mock.calls[3][0]).toMatchObject({ timeoutMs: 1234, body: '{"ok":true}' });
  expect(rows.map((r) => r.state)).toEqual(["passed", "passed", "failed", "untested"]);
  expect(rows[2].reason).toBe("http");
  expect(summarize(rows)).toMatchObject({ passed: 2, failed: 1, untested: 1, tests: 2, testsPassed: 2 });
});

it("shows failed assertions and honors fail-fast, even on 200", async () => {
  send.mockResolvedValue(reply());
  const requests = plan(saved("one", { assertions: [{ ...createAssertion("status"), expected: "201" }] }), saved("two"));
  const result = await runCollection(requests, [], { ...options(), stopOnFailure: true });
  expect(result[0]).toMatchObject({ state: "failed", status: 200, tests: [{ passed: false }] });
  expect(result[1]).toMatchObject({ state: "skipped", reason: "stopped" });
  expect(send).toHaveBeenCalledOnce();
});

it("marks timeout, network error and an incomplete response as failures without storing raw error text", async () => {
  send
    .mockRejectedValueOnce("请求超时")
    .mockRejectedValueOnce(new Error("private-network-error"))
    .mockResolvedValueOnce(reply(200, { truncated: true }));
  const rows = await runCollection(plan(saved("one"), saved("two"), saved("three")), [], options());
  expect(rows.every((r) => r.state === "failed")).toBe(true);
  expect(rows.map((r) => r.reason)).toEqual(["timeout", "network", "truncated"]);
  expect(JSON.stringify(rows)).not.toContain("private-network-error");
});

it("honors a passing status assertion on a truncated response while failing body checks", async () => {
  send.mockResolvedValue(reply(200, { truncated: true }));
  const rows = await runCollection(plan(saved("status", { assertions: [createAssertion("status")] }), saved("body", { assertions: [createAssertion("validJson")] }), saved("last")), [], { ...options(), stopOnFailure: true });
  expect(rows.map((row) => row.state)).toEqual(["passed", "failed", "skipped"]);
  expect(summarize(rows)).toMatchObject({ tests: 2, testsPassed: 1, passed: 1, failed: 1, skipped: 1 });
});

it("cancels only the active request, ignores a late response and never starts pending requests", async () => {
  const controller = new AbortController();
  send.mockImplementationOnce((_, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(reply()))));
  const pending = runCollection(plan(saved("first"), saved("second")), [], options(controller.signal));
  controller.abort();
  const rows = await pending;
  expect(rows.map((r) => r.state)).toEqual(["cancelled", "skipped"]);
  expect(send).toHaveBeenCalledOnce();
  await runCollection(plan(saved("other")), [], options(controller.signal));
  expect(send).toHaveBeenCalledOnce();
});

it("does not export raw names, messages, URLs or user-supplied values", async () => {
  send.mockResolvedValue(reply(201, { body: "private-response" }));
  const req = saved("private-name", { testScript: 'pm.test("private-label",()=>pm.response.to.have.status(200));' });
  const rows = await runCollection(plan(req), [], options());
  const report = exportRunReport(rows, "2026-01-01T00:00:00Z");
  expect(report).not.toMatch(/private-|example.invalid/);
  expect(JSON.parse(report).results).toMatchObject([{ index: 1, status: 201, method: "GET", state: "failed", tests: [{ index: 1, passed: false }] }]);
});

it("selects an implicit parent folder without splitting escaped slashes, and requires renewed confirmation after switching environments", async () => {
  const requests = [saved("one", { url: "{{host}}/one", folder: "shop/orders", method: "POST" }), saved("two", { folder: "shop/items" }), saved("three", { folder: "shop\\/old/items" }), saved("four")];
  const environments = ["dev", "test"].map((id) => ({ id, name: id, values: [{ key: "host", value: "https://" + id + ".invalid", active: true }] }));
  const slot = document.createElement("div");
  document.body.append(slot);
  app = createApp({ render: () => h(CollectionRunner, { open: true, requests, environments, environmentId: "dev", initialFolder: "shop" }) });
  app.mount(slot);
  await vi.waitFor(() => expect(document.querySelectorAll("[data-runner-row]")).toHaveLength(2));
  const folders = document.querySelector<HTMLSelectElement>('[aria-label="集合目录"]')!;
  expect(Array.from(folders.options).map((option) => option.textContent)).toEqual(["全部目录", "shop", "shop/orders", "shop/items", "shop\\/old", "shop\\/old/items", "未分组"]);
  const approve = document.querySelector<HTMLInputElement>("[data-runner-confirm]")!;
  const start = document.querySelector<HTMLButtonElement>("[data-runner-start]")!;
  approve.click();
  await nextTick();
  expect(start.disabled).toBe(false);
  const environment = document.querySelector<HTMLSelectElement>('[aria-label="运行环境"]')!;
  environment.value = "test";
  environment.dispatchEvent(new Event("change"));
  await nextTick();
  expect(approve.checked).toBe(false);
  expect(start.disabled).toBe(true);
  expect(document.body.textContent).toContain("https://test.invalid/one");
  expect(send).not.toHaveBeenCalled();
});

it("clears every selection when another window changes the saved requests or environments", async () => {
  const requests = ref([saved("old")]);
  const environments = ref([{ id: "env", name: "test", values: [] }]);
  const slot = document.createElement("div");
  document.body.append(slot);
  app = createApp({ render: () => h(CollectionRunner, { open: true, requests: requests.value, environments: environments.value, environmentId: "env" }) });
  app.mount(slot);
  const get = (selector: string) => document.querySelector<HTMLInputElement>(selector)!;
  await vi.waitFor(() => expect(get("[data-runner-start]").disabled).toBe(false));
  requests.value = [...requests.value, saved("new")];
  await nextTick();
  expect(get('[aria-label="选择 old"]').checked).toBe(false);
  expect(get('[aria-label="选择 new"]').checked).toBe(false);
  expect(get("[data-runner-start]").disabled).toBe(true);
  get('[aria-label="选择 new"]').click();
  await nextTick();
  expect(get("[data-runner-start]").disabled).toBe(false);
  environments.value = [];
  await nextTick();
  expect(get("[data-runner-start]").disabled).toBe(true);
  expect(send).not.toHaveBeenCalled();
});

it("mounts the real dialog, disables impossible requests, reorders, asks before POST, and retains the latest report", async () => {
  const requests = [saved("one"), saved("two", { method: "POST", assertions: [createAssertion()] }), saved("bad", { url: "{{missing}}" }), saved("socket", { kind: "websocket" })];
  const open = ref(true);
  const slot = document.createElement("div");
  document.body.append(slot);
  app = createApp({
    render: () =>
      h(CollectionRunner, {
        open: open.value,
        requests,
        environments: [],
        environmentId: "",
        "onUpdate:open": (v) => {
          open.value = v;
        },
      }),
  });
  app.mount(slot);
  const get = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!;
  await vi.waitFor(() => expect(document.querySelectorAll("[data-runner-row]")).toHaveLength(3));
  expect(get('[aria-label="选择 bad"]').disabled).toBe(true);
  expect(get("[data-runner-start]").disabled).toBe(true);
  get('[aria-label="上移 two"]').click();
  await nextTick();
  get("[data-runner-confirm]").click();
  await nextTick();
  expect(get("[data-runner-start]").disabled).toBe(false);
  expect(send).not.toHaveBeenCalled();
  send.mockResolvedValue(reply());
  get("[data-runner-start]").click();
  await vi.waitFor(() => expect(document.querySelectorAll("[data-runner-result]")).toHaveLength(2));
  expect(send.mock.calls.map(([wire]) => wire.method)).toEqual(["POST", "GET"]);
  await vi.waitFor(() => expect(get("[data-runner-export]")).toBeTruthy());
  open.value = false;
  await nextTick();
  open.value = true;
  await vi.waitFor(() => expect(get("[data-runner-start]")).toBeTruthy());
  expect(get("[data-runner-start]").disabled).toBe(true);
  Array.from(document.querySelectorAll("button"))
    .find((b) => b.textContent === "上次结果")!
    .click();
  await nextTick();
  expect(document.querySelectorAll("[data-runner-result]")).toHaveLength(2);
  expect(send).toHaveBeenCalledTimes(2);
});
