import { computed, markRaw, onBeforeUnmount, ref } from "vue";
import { createRequest, type ApiRequest, type ApiResponse, type TestResult, type Pair, type Protocol } from "./model";
import { prepareRequest, resolveUrl, expandVariables } from "./request";
import { evaluateTests, testDefinition } from "./assertions";
import { validatePostmanTests } from "./postmanScript";
import { sendRequest } from "./transport";
import { clone, forStorage } from "./library";
import { connectStream, type Message, type StreamState } from "./realtime";

export function createTab(request = createRequest()) {
  return {
    request,
    baseline: JSON.stringify(request),
    panel: request.kind === "graphql" ? "query" : request.kind === "rest" ? "params" : "stream",
    error: "",
    results: [] as TestResult[],
    testedDefinition: "",
    testRevision: 0,
    response: null as ApiResponse | null,
    pending: null as AbortController | null,
    stream: null as ReturnType<typeof connectStream> | null,
    state: "closed" as StreamState,
    messages: [] as Message[],
    message: "",
  };
}
export type RequestTab = ReturnType<typeof createTab>;
export function dirty(tab: RequestTab) {
  return tab.baseline !== JSON.stringify(tab.request);
}

export function useRequests(environment: () => Pair[]) {
  const tabs = ref([createTab()]);
  const activeId = ref(tabs.value[0].request.id);
  const current = computed(() => tabs.value.find((t) => t.request.id === activeId.value) ?? tabs.value[0]);
  const request = computed(() => current.value.request);
  const history = ref<{ request: ApiRequest; status: number; time: number; passed: number; total: number }[]>([]);
  function open(req = createRequest(), reuseBlank = true) {
    if (!tabs.value.some((t) => t.request.id === req.id)) {
      const at = tabs.value.indexOf(current.value);
      const replace = reuseBlank && !dirty(current.value) && !request.value.name && !request.value.url && !current.value.pending && !current.value.stream;
      tabs.value.splice(replace ? at : tabs.value.length, replace ? 1 : 0, createTab(clone(req)));
    }
    activeId.value = req.id;
  }
  function changeKind(kind: Protocol) {
    if (request.value.kind === kind) return;
    const next = createRequest(kind);
    if (kind !== "websocket" && request.value.kind !== "websocket") {
      next.url = request.value.url;
      next.params = clone(request.value.params);
    }
    open(next);
  }
  function stop(tab: RequestTab) {
    tab.pending?.abort();
    tab.stream?.close();
    tab.stream = null;
    tab.state = "closed";
  }
  function close(tab: RequestTab) {
    const i = tabs.value.indexOf(tab);
    if (i < 0) return;
    stop(tab);
    tabs.value.splice(i, 1);
    if (!tabs.value.length) tabs.value.push(createTab());
    if (tab.request.id === activeId.value) activeId.value = tabs.value[Math.min(i, tabs.value.length - 1)].request.id;
  }
  onBeforeUnmount(() => tabs.value.forEach(stop));
  function check(tab: RequestTab, snapshot: ApiRequest, variables: Pair[]) {
    if (!tab.response) return;
    tab.results = evaluateTests(snapshot, tab.response, variables);
    tab.testedDefinition = testDefinition(snapshot);
    tab.testRevision++;
  }
  function retest() {
    const tab = current.value;
    if (tab.pending || !tab.response) return;
    check(tab, tab.request, environment());
  }
  async function run() {
    const tab = current.value,
      r = tab.request;
    if (tab.pending || tab.state !== "closed") {
      stop(tab);
      return;
    }
    tab.error = "";
    tab.response = null;
    tab.results = [];
    tab.testedDefinition = "";
    try {
      const values = clone(environment());
      if (r.kind === "websocket" || r.kind === "sse") {
        const url = resolveUrl(r, values);
        const ws = r.kind === "websocket";
        tab.state = "connecting";
        try {
          tab.stream = markRaw(
            connectStream(
              url,
              ws,
              (ws ? r.protocols : r.eventName) ?? "",
              (state) => {
                tab.state = state;
              },
              (entry) => {
                tab.messages.push(entry);
                if (tab.messages.length > 200) tab.messages.shift();
              },
            ),
          );
        } catch {
          tab.state = "closed";
          throw new Error("无法连接，请检查协议、地址与浏览器安全限制。");
        }
        return;
      }
      const issue = r.testScript?.trim() && validatePostmanTests(r.testScript);
      if (issue) throw new Error("测试脚本未通过检查，请在「测试」中修改后发送。" + issue);
      const prepared = prepareRequest(r, values, r.timeoutMs ?? 30000);
      const snapshot = forStorage(r);
      const controller = markRaw(new AbortController());
      tab.pending = controller;
      const response = await sendRequest(prepared, controller.signal);
      if (controller.signal.aborted) throw new Error("请求已取消");
      tab.response = markRaw(response);
      check(tab, snapshot, values);
      history.value.unshift({ request: snapshot, status: response.status, time: Date.now(), total: tab.results.length, passed: tab.results.filter((t) => t.passed).length });
      if (history.value.length > 40) history.value.pop();
    } catch (e) {
      tab.error = e instanceof Error ? e.message : String(e);
    } finally {
      tab.pending = null;
    }
  }
  function sendMessage() {
    const tab = current.value;
    try {
      tab.stream?.send(expandVariables(tab.message, environment()));
      tab.error = "";
      tab.message = "";
    } catch (e) {
      tab.error = e instanceof Error ? e.message : "消息发送失败";
    }
  }
  return { tabs, activeId, current, request, history, run, retest, sendMessage, open, close, changeKind };
}
