// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newDoc, useAiSpace, type Doc, type Space } from "@/lib/aiWorkbench/space";
import type { AgentRequest } from "@/lib/aiWorkbench/agent";
import AiWorkbench from "../AiWorkbench.vue";

const mock = vi.hoisted(() => ({ invoke: vi.fn(), run: vi.fn<(input: AgentRequest) => Promise<string>>() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mock.invoke }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/lib/aiWorkbench/agent", async () => ({ ...(await import("@/lib/aiWorkbench/models")), runAgent: mock.run }));
vi.mock("@/stores/settingsStore", () => ({
  AI_PROVIDER_PRESETS: {},
  useSettingsStore: () => ({ aiConfigs: [{ id: "desktop", provider: "ollama", endpoint: "http://localhost:11434/v1", model: "demo" }] }),
}));

const hit = { title: "验收手册", text: "验收前请核对设备编号。" };
const tool = { server: "台账", url: "https://tools.test/mcp", tool: "lookup", arguments: { id: "A123" } };
const active = ref(true);
let app: App;
let host: HTMLElement;
let space: Space;
let store: Map<string, Doc>;
let failWrite: boolean;
let productOnly: boolean;
const visible = vi.fn();
const removed = { id: "removed", title: "内部日报标题", text: "日报敏感原文" };
const product = { url: "https://example.test/faq", title: "产品介绍", text: "公开产品说明" };
const personal = { title: "个人日报.txt", text: "自己编写的附件" };

function button(label: string) {
  const element = Array.from(document.querySelectorAll("button")).find((b) => (b.getAttribute("aria-label") || b.textContent.trim()) === label);
  if (!element) throw new Error("找不到按钮 " + label);
  return element;
}
async function click(label: string) {
  button(label).click();
  await nextTick();
}
async function fill(label: string, value: string) {
  const field = host.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(`[aria-label="${label}"]`)!;
  field.value = value;
  field.dispatchEvent(new Event(field.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  await nextTick();
}
async function ask(question: string) {
  await fill("输入消息", question);
  await click("发送消息");
}
async function chooseModel() {
  const select = host.querySelector<HTMLSelectElement>('[aria-label="选择模型"]')!;
  await fill("选择模型", select.options[1].value);
  await vi.waitFor(() => expect(space.preferences.modelId).toBeTruthy());
}
async function settled() {
  await vi.waitFor(() => expect(space.working).toBe(false));
  await nextTick();
}
async function dialog(text: string) {
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')?.textContent).toContain(text));
}
async function mount() {
  app = createApp(
    defineComponent(() => {
      space = useAiSpace();
      return () => h(AiWorkbench, { active: active.value, space });
    }),
  );
  app.mount(host);
  await vi.waitFor(() => expect(space.kb?.chunks).toBe(1));
}

beforeEach(async () => {
  vi.resetAllMocks();
  active.value = true;
  failWrite = false;
  productOnly = false;
  visible.mockImplementation((refs: { id?: string; url?: string }[]) => refs.map((s) => s.url === product.url));
  host = document.createElement("div");
  document.body.append(host);
  store = new Map();
  mock.invoke.mockImplementation(async (command: string, args: { workspace?: string; documents?: Doc[]; references?: unknown[] }) => {
    if (command === "ai_space_status") return { workspace: "local", mode: "local", conflicts: [], pending: 0, logs: [] };
    if (args.workspace !== "local") throw new Error("未知工作空间");
    if (command === "ai_space_load") return structuredClone([...store.values()]);
    if (command === "ai_knowledge_status") return { chunks: 1, documents: 1, bound: true, productOnly };
    if (command === "ai_knowledge_visible") return visible(args.references);
    if (command === "ai_knowledge_search") return [hit];
    if (command === "ai_space_save") {
      if (failWrite) throw new Error("磁盘已满");
      for (const doc of args.documents!) store.set(doc.id, structuredClone(doc));
      return;
    }
    throw new Error("未预期的调用 " + command);
  });
  mock.run.mockResolvedValue("已完成核对 [1]");
  await mount();
});
afterEach(() => {
  app.unmount();
  host.remove();
});

describe("AI 工作台", () => {
  async function loadHistory() {
    productOnly = true;
    await space.refreshKnowledge();
    await space.save(
      newDoc("session", {
        title: "测试历史",
        messages: [
          { role: "user", at: 1, text: "我自己输入的日报问题" },
          { role: "assistant", at: 2, text: "旧回答复述日报敏感原文", sources: [removed, product, personal] },
        ],
      }),
    );
    await click("测试历史");
  }
  it("按索引核对新旧引用，不在模型上下文、搜索或旧回答中泄露失效资料，原记录仍保留", async () => {
    await loadHistory();
    await vi.waitFor(() => expect(host.textContent).toContain(product.text));
    expect(visible).toHaveBeenCalledWith([{ id: removed.id }, { url: product.url }]);
    expect(host.textContent).not.toContain(removed.title);
    expect(host.textContent).not.toContain(removed.text);
    expect(host.textContent).toContain(personal.text);
    expect(host.textContent).toContain("我自己输入的日报问题");
    await fill("搜索会话", removed.text);
    expect(host.textContent).toContain("没有匹配的会话");
    await chooseModel();
    await click("检索知识库");
    await ask("继续");
    await settled();
    expect(mock.run.mock.calls[0][0].messages).toEqual([
      { role: "user", text: "我自己输入的日报问题" },
      { role: "user", text: "继续" },
    ]);
    expect(JSON.stringify([...store.values()])).toContain(removed.text);
    expect(host.textContent).not.toContain(removed.text);
    window.dispatchEvent(new CustomEvent("milierx:ai-action", { detail: "knowledge" }));
    await nextTick();
    expect(host.textContent).toContain("FAQ");
    productOnly = false;
    await space.refreshKnowledge();
    await nextTick();
    expect(host.textContent).toContain(removed.text);
  });
  it("校验未完成或失败时不闪现知识摘录，个人附件正常显示", async () => {
    let reject!: (reason: Error) => void;
    visible.mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        }),
    );
    await loadHistory();
    expect(host.textContent).not.toContain(removed.text);
    expect(host.textContent).not.toContain(product.text);
    expect(host.textContent).toContain(personal.text);
    reject(new Error("校验失败"));
    await vi.waitFor(() => expect(host.textContent).toContain("暂时无法核对"));
    expect(host.textContent).not.toContain(removed.title);
    expect(host.textContent).not.toContain(removed.text);
  });
  it("发送前会重新核对批准期间变更的资料", async () => {
    productOnly = true;
    await space.refreshKnowledge();
    await chooseModel();
    vi.spyOn(space, "search").mockResolvedValueOnce([product]);
    await ask("核对产品");
    await dialog(product.text);
    visible.mockResolvedValueOnce([false]);
    await click("仅允许这一次");
    await settled();
    expect(mock.run).not.toHaveBeenCalled();
    expect(host.textContent).toContain("引用范围已变化");
  });
  it("本地检索仅查询本空间，重开后可以检索、重命名和确认删除会话", async () => {
    await ask("验收步骤");
    await settled();
    expect(mock.invoke).toHaveBeenCalledWith("ai_knowledge_search", { workspace: "local", query: "验收步骤", limit: 5 });
    expect(mock.run).not.toHaveBeenCalled();
    expect(host.querySelector("details[open]")?.textContent).toContain(hit.text);
    expect(space.sessions[0].data.messages[1]).toMatchObject({ state: "complete", local: true, sources: [hit] });
    expect(space.usage[0].data).toMatchObject({ model: "本地检索", status: "完成" });
    await click("重命名会话");
    await fill("会话标题", "核对记录");
    await click("保存标题");
    await vi.waitFor(() => expect(space.sessions[0].data.title).toBe("核对记录"));
    app.unmount();
    await mount();
    await fill("搜索会话", "其他记录");
    expect(host.textContent).toContain("没有匹配的会话");
    await fill("搜索会话", "验收步骤");
    await click("核对记录");
    expect(host.querySelector('[role="log"]')?.textContent).toContain(hit.text);
    await click("删除会话");
    expect(space.sessions).toHaveLength(1);
    await click("确认删除");
    await vi.waitFor(() => expect(space.sessions).toHaveLength(0));
    expect([...store.values()].find((d) => d.kind === "session")?.deleted).toBe(true);
  });

  it("新会话只保存引用编号与片段，点击查看全文才加载本机内容", async () => {
    const source = { ...hit, id: "doc-1", kind: "page", partial: false, titleOnly: false, url: "https://wiki.invalid/item" };
    const full = { ...source, text: "全文末尾内容", related: [] };
    mock.invoke.mockResolvedValueOnce(undefined).mockResolvedValueOnce([source]);
    await ask("验收指南");
    await settled();
    const entry = space.sessions[0].data.messages[1].sources![0];
    expect(entry.id).toBe(source.id);
    expect(entry.url).toBeUndefined();
    expect(entry.text).toBe(hit.text);
    expect(mock.run).not.toHaveBeenCalled();
    mock.invoke.mockResolvedValueOnce(full);
    await click("查看全文");
    await dialog(full.text);
    expect(mock.invoke).toHaveBeenLastCalledWith("ai_knowledge_read", { workspace: "local", id: source.id, url: undefined });
    expect(JSON.stringify([...store.values()])).not.toContain(full.text);
    await click("关闭阅读器");
  });

  it("图片附件入口优先查看原图，引用要审批，图片数据和 OCR 不进入模型或新历史记录", async () => {
    const attachment = { id: "b".repeat(64), title: "截图.PNG", kind: "attachment", partial: true, text: "不可读的识别内容", data: "data:image/png;base64,YQ==" };
    await chooseModel();
    window.dispatchEvent(new CustomEvent("milierx:ai-action", { detail: "knowledge" }));
    await nextTick();
    await fill("搜索业务知识", "截图");
    mock.invoke.mockResolvedValueOnce([attachment]);
    await click("搜索");
    await vi.waitFor(() => expect(host.textContent).toContain("查看原图"));
    expect(host.textContent).not.toContain(attachment.text);
    await click("引用到会话");
    await click("检索知识库");
    await ask("整理引用");
    await dialog(attachment.title);
    expect(mock.run).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain(attachment.text);
    await click("仅允许这一次");
    await settled();
    expect(host.querySelector('[role="log"]')?.textContent).toContain("查看原图");
    const request = mock.run.mock.calls[0][0];
    expect(request.sources?.[0].title).toBe(attachment.title);
    for (const payload of [request, [...store.values()]]) {
      expect(JSON.stringify(payload)).not.toContain(attachment.text);
      expect(JSON.stringify(payload)).not.toContain(attachment.data);
    }
  });

  it("从知识库搜索和会话引用打开同一图文阅读器，阅读不写入会话、不请求外部模型", async () => {
    const source = { ...hit, id: "doc-1", kind: "page", partial: false, titleOnly: false };
    const full = {
      ...source,
      text: "示例标题",
      related: [],
      blocks: [
        { kind: "heading", text: "示例标题", level: 2 },
        { kind: "image", id: null, alt: "示例配图" },
      ],
    };
    window.dispatchEvent(new CustomEvent("milierx:ai-action", { detail: "knowledge" }));
    await nextTick();
    expect(host.textContent).toContain("旧资料补齐配图");
    expect(host.textContent).toContain("图片只保存在本机");
    await fill("搜索业务知识", "示例");
    mock.invoke.mockResolvedValueOnce([source]);
    await click("搜索");
    await vi.waitFor(() => expect(host.textContent).toContain(hit.text));
    const inspect = async () => {
      mock.invoke.mockResolvedValueOnce(full);
      await click("查看全文");
      await dialog("示例配图");
      expect(document.querySelector('[aria-label="资料正文"] h2')?.textContent).toBe(full.text);
      expect(document.querySelector("[data-knowledge-image]")).toBeTruthy();
      await click("关闭阅读器");
      await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
    };
    await inspect();
    expect(space.sessions).toHaveLength(0);
    await click("引用到会话");
    await click("检索知识库");
    await ask("示例");
    await settled();
    await inspect();
    expect(mock.invoke.mock.calls.filter(([cmd]) => cmd === "ai_knowledge_read")).toEqual(Array(2).fill(["ai_knowledge_read", { workspace: "local", id: source.id, url: undefined }]));
    expect(JSON.stringify([...store.values()])).not.toContain("示例配图");
    expect(mock.run).not.toHaveBeenCalled();
  });

  it("拒绝发送资料后，后续模型上下文不包含本地检索、拒绝的提问或原文", async () => {
    await ask("私有检索");
    await settled();
    await chooseModel();
    await ask("暂不发送");
    await dialog(hit.text);
    expect(mock.run).not.toHaveBeenCalled();
    await click("取消本轮");
    await settled();
    expect(mock.run).not.toHaveBeenCalled();
    expect(space.sessions[0].data.messages.at(-1)).toMatchObject({ state: "stopped", local: true });
    await click("检索知识库");
    await ask("公开提问");
    await settled();
    expect(mock.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messages: [{ role: "user", text: "公开提问" }], sources: [] }));
    expect(space.sessions[0].data.messages.at(-1)).toMatchObject({ text: "已完成核对 [1]", state: "complete" });
  });

  it("手动引用资料时仅发送已选内容，资料和工具调用分别确认", async () => {
    const selected = newDoc("file", { name: "清单.txt", text: "设备 A123" });
    const other = newDoc("file", { name: "未选择.txt", text: "其他资料" });
    await space.save(selected, other);
    await chooseModel();
    window.dispatchEvent(new CustomEvent("milierx:ai-action", { detail: "library" }));
    await nextTick();
    await click("上传文件");
    const article = [...host.querySelectorAll("article")].find((a) => a.textContent.includes(selected.data.name))!;
    article.querySelector("button")!.click();
    await nextTick();
    mock.run.mockImplementationOnce(async (request) => {
      const allowed = await request.approve!(tool);
      request.onStep!({ kind: allowed ? "result" : "denied", text: allowed ? "工具已执行" : "工具未执行" });
      return allowed ? "查询成功" : "调用已取消";
    });
    await ask("核对设备");
    await dialog(selected.data.text);
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain(other.data.text);
    expect(mock.run).not.toHaveBeenCalled();
    await click("仅允许这一次");
    await dialog(tool.url);
    expect(document.querySelector("pre")?.textContent).toContain(tool.arguments.id);
    expect(mock.run.mock.calls[0][0].sources).toEqual([{ title: selected.data.name, text: selected.data.text }, hit]);
    await click("取消本轮");
    await settled();
    expect(space.sessions[0].data.messages.at(-1)?.steps?.at(-1)?.kind).toBe("denied");
    expect(host.querySelector('[role="log"]')?.textContent).toContain("调用已取消");
    await ask("再试一次");
    await dialog(hit.text);
    expect(mock.run).toHaveBeenCalledTimes(1);
    active.value = false;
    await settled();
    expect(mock.run).toHaveBeenCalledTimes(1);
    expect(space.sessions[0].data.messages.at(-1)?.state).toBe("stopped");
  });

  it("首笔写入失败保留输入，不调用模型，恢复后可再次发送", async () => {
    await chooseModel();
    await click("检索知识库");
    failWrite = true;
    await ask("保留草稿");
    await settled();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("磁盘已满");
    expect(host.querySelector("textarea")?.value).toBe("保留草稿");
    expect(mock.run).not.toHaveBeenCalled();
    expect(space.sessions).toHaveLength(0);
    failWrite = false;
    await click("发送消息");
    await settled();
    expect(mock.run).toHaveBeenCalledOnce();
    expect(space.sessions[0].data.messages).toHaveLength(2);
    expect(space.usage).toHaveLength(1);
  });

  it("停止生成会中止模型并保留本轮输出，未完成内容不会进入下一轮", async () => {
    await chooseModel();
    await click("检索知识库");
    mock.run.mockImplementationOnce(
      ({ signal, onText }) =>
        new Promise((_, reject) => {
          onText!("部分回复");
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
    await ask("第一轮");
    await vi.waitFor(() => expect(host.querySelector('[role="log"]')?.textContent).toContain("部分回复"));
    expect(button("新建 AI 会话").disabled).toBe(true);
    await click("停止生成");
    await settled();
    expect(mock.run.mock.calls[0][0].signal.aborted).toBe(true);
    expect(space.sessions[0].data.messages.at(-1)).toMatchObject({ state: "stopped", text: "部分回复" });
    expect(space.usage[0].data.status).toBe("已停止");
    await ask("第二轮");
    await settled();
    expect(mock.run.mock.calls[1][0].messages).toEqual([{ role: "user", text: "第二轮" }]);
  });

  it("模型已回答时重试保存使用已有结果，避免重复请求", async () => {
    await chooseModel();
    await click("检索知识库");
    mock.run.mockImplementationOnce(async () => {
      failWrite = true;
      return "已经收到的回答";
    });
    await ask("保存结果");
    await settled();
    expect(host.querySelector('[role="log"]')?.textContent).toContain("已经收到的回答");
    expect(button("新建 AI 会话").disabled).toBe(true);
    expect(space.sessions[0].data.messages.at(-1)?.state).toBe("working");
    failWrite = false;
    await click("重试保存");
    await vi.waitFor(() => expect(button("新建 AI 会话").disabled).toBe(false));
    expect(space.sessions[0].data.messages.at(-1)).toMatchObject({ state: "complete", text: "已经收到的回答" });
    expect(space.usage).toHaveLength(1);
    expect(space.usage[0].data.status).toBe("完成");
    expect(mock.run).toHaveBeenCalledOnce();
  });
});
