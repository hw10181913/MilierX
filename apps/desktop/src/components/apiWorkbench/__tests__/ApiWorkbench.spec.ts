// @vitest-environment happy-dom
import { createApp, nextTick, type App } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { libraryKey } from "@/lib/apiWorkbench/library";
import ApiWorkbench from "../ApiWorkbench.vue";

let app: App;
let root: HTMLElement;
const fetchMock = vi.fn<typeof fetch>();

function input(selector: string, value: string) {
  const element = root.querySelector<HTMLInputElement>(selector)!;
  element.value = value;
  element.dispatchEvent(new Event("input", { bubbles: true }));
}
function button(selector: string) {
  return root.querySelector<HTMLButtonElement>(selector)!;
}
function action(detail: string) {
  window.dispatchEvent(new CustomEvent("milierx:api-action", { detail }));
}
const address = () => root.querySelector<HTMLInputElement>("[data-api-url]")!;
const send = () => button("[data-api-send]").click();

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  root = document.createElement("div");
  document.body.append(root);
  app = createApp(ApiWorkbench, { active: true });
  app.mount(root);
});
afterEach(() => {
  app.unmount();
  root.remove();
  localStorage.removeItem(libraryKey);
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});
it("shows pasted URL parameters, updates both ways, and sends only enabled rows once", async () => {
  const endpoint = "https://example.invalid/list";
  input("[data-api-url]", endpoint + "?id=1&id=2");
  await nextTick();
  expect(root.querySelector<HTMLInputElement>('[aria-label="参数值2"]')!.value).toBe("2");
  input('[aria-label="参数值2"]', "5");
  await nextTick();
  expect(address().value).toBe(endpoint + "?id=1&id=5");
  button('[aria-label="启用参数1"]').click();
  await nextTick();
  expect(address().value).toBe(endpoint + "?id=5");
  fetchMock.mockResolvedValue(new Response('{"id":5,"label":"<img src=invalid>"}', { status: 422 }));
  send();
  await vi.waitFor(() => expect(root.querySelector("[data-api-status]")?.textContent).toContain("422"));
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(fetchMock.mock.calls[0][0]).toBe(endpoint + "?id=5");
  const body = root.querySelector("[data-api-response]")!;
  expect(body.textContent).toContain("<img src=invalid>");
  expect(body.querySelector("img")).toBeNull();
  expect(localStorage.getItem(libraryKey)).toBeNull();
});
it("routes delayed results to their original tab and never replays on switching", async () => {
  let answer!: (response: Response) => void;
  fetchMock.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  input("[data-api-url]", "https://example.invalid/delayed");
  send();
  action("new");
  await nextTick();
  expect(address().value).toBe("");
  answer(new Response("done"));
  await vi.waitFor(() => expect(button("[data-current-tab=false]")).toBeTruthy());
  button("[data-current-tab=false] button").click();
  await vi.waitFor(() => expect(root.querySelector("[data-api-response]")?.textContent).toBe("done"));
  button("[data-current-tab=false] button").click();
  await nextTick();
  expect(root.querySelector("[data-api-response]")).toBeNull();
  expect(fetchMock).toHaveBeenCalledOnce();
});
it("fails locally before fetch when a required variable is missing", async () => {
  input("[data-api-url]", "<<baseUrl>>/items");
  send();
  await nextTick();
  expect(root.querySelector('[role="alert"]')?.textContent).toContain("<<baseUrl>>");
  expect(fetchMock).not.toHaveBeenCalled();
});
it("can cancel a pending request without issuing a second call or storing history", async () => {
  fetchMock.mockImplementationOnce(
    (_, init) =>
      new Promise((_resolve, reject) => {
        init!.signal!.addEventListener("abort", () => reject(new Error("aborted")));
      }),
  );
  input("[data-api-url]", "https://example.invalid/slow");
  send();
  await nextTick();
  send();
  await vi.waitFor(() => expect(root.querySelector('[role="alert"]')?.textContent).toContain("请求已取消"));
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(root.querySelector("[data-api-response]")).toBeNull();
  expect(localStorage.getItem(libraryKey)).toBeNull();
});

it("evaluates a snapshot, marks later edits and rechecks locally even when all rules are removed", async () => {
  let answer!: (response: Response) => void;
  fetchMock.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  input("[data-api-url]", "https://example.invalid/delayed");
  button("[data-api-panel=tests]").click();
  await nextTick();
  button("[data-api-preset=status]").click();
  await nextTick();
  send();
  await nextTick();
  input('[aria-label="预期值1"]', "201");
  answer(new Response('{"code":0}'));
  await vi.waitFor(() => expect(button("[data-api-test-result][data-passed=true]")).toBeTruthy());
  expect(button("[data-api-test-results]").textContent).toMatch(/规则已修改/);
  button(".test-nav .rerun").click();
  await nextTick();
  expect(button("[data-api-test-result][data-passed=false]").textContent).toMatch(/201.*200/);
  button(".test-nav button:nth-child(2)").click();
  await nextTick();
  input("[data-api-script]", 'pm.test("业务返回值", () => pm.expect(pm.response.json().code).to.eql(0));');
  button(".test-nav .rerun").click();
  await nextTick();
  expect(root.querySelectorAll("[data-api-test-result]")).toHaveLength(2);
  expect(button("[data-api-test-result][data-passed=true]").textContent).toContain("业务返回值");
  input("[data-api-script]", "");
  button(".test-nav button:first-child").click();
  await nextTick();
  button('[aria-label="删除断言1"]').click();
  await nextTick();
  button(".test-nav .rerun").click();
  await nextTick();
  expect(button("[data-api-test-results]").textContent).toMatch(/未配置测试/);
  expect(fetchMock).toHaveBeenCalledOnce();
});
it("blocks invalid script expressions before dispatch, including on GraphQL", async () => {
  button("[data-api-kind=graphql]").click();
  await nextTick();
  input("[data-api-url]", "https://example.invalid/graphql");
  input("[data-api-query]", "{ status }");
  button("[data-api-panel=tests]").click();
  await nextTick();
  button(".test-nav button:nth-child(2)").click();
  await nextTick();
  input("[data-api-script]", 'pm.test("invalid", () => window.alert(1));');
  send();
  await nextTick();
  expect(button(".api-response [role=alert]").textContent).toContain("测试脚本未通过检查");
  expect(fetchMock).not.toHaveBeenCalled();
  fetchMock.mockResolvedValue(new Response('{"data":{"status":"ok"}}'));
  input("[data-api-script]", 'pm.test("有效", () => pm.expect(pm.response.json().data.status).to.equal("ok"));');
  send();
  await vi.waitFor(() => expect(button("[data-api-test-result][data-passed=true]")).toBeTruthy());
  expect(fetchMock).toHaveBeenCalledOnce();
});
it("clears a previous score on transport failure and cancellation", async () => {
  input("[data-api-url]", "https://example.invalid/error");
  button("[data-api-panel=tests]").click();
  await nextTick();
  button("[data-api-preset=status]").click();
  fetchMock.mockResolvedValueOnce(new Response("done"));
  send();
  await vi.waitFor(() => expect(button("[data-api-test-result][data-passed=true]")).toBeTruthy());
  fetchMock.mockRejectedValueOnce(new Error("failed"));
  send();
  await vi.waitFor(() => expect(button(".api-response [role=alert]")).toBeTruthy());
  expect(button("[data-api-test-result]")).toBeNull();
  fetchMock.mockImplementationOnce((_, init) => new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("aborted")))));
  send();
  await nextTick();
  send();
  await vi.waitFor(() => expect(button(".api-response [role=alert]").textContent).toMatch(/请求已取消/));
  expect(button("[data-api-results-tab]")).toBeNull();
});
