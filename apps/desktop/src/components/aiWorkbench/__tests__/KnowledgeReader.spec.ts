// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, reactive, shallowRef, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KnowledgeDocument, Space } from "@/lib/aiWorkbench/space";
import type { AgentSource } from "@/lib/aiWorkbench/agent";
import KnowledgeReader from "../KnowledgeReader.vue";

const original = { id: "1", kind: "page", title: "设备手册", text: "历史片段", url: "https://example.test/" };
const related = { id: "2", title: "附表", text: "表格摘要", kind: "attachment" };
const body = "A.1 和 aX1 与 a.1\n<img src=x> [外部链接](https://example.test/)";
const detail = { ...original, text: body, partial: false, titleOnly: false, related: [related] };
const readDocument = vi.fn<Space["readDocument"]>();
const readImage = vi.fn<Space["readImage"]>();
const attachment = "a".repeat(64);
const picture = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
const oldPng = { ...detail, id: attachment, kind: "attachment", title: "示例.PNG", text: "识别可能失真 A.1" };
const restoreImage = vi.fn<Space["restoreImage"]>();
const importImage = vi.fn<Space["importImage"]>();
const rich: KnowledgeDocument = {
  ...detail,
  text: "示例\n图前文字\n图后文字\n名称\t编号\n演示\tA-12\n外部链接\n<a href='#'>A-12</a>\n第一步\n第二步\n无序",
  blocks: [
    { kind: "heading", level: 2, text: "示例" },
    { kind: "paragraph", text: "图前文字" },
    { kind: "image", alt: "屏幕示例", id: attachment },
    { kind: "paragraph", text: "图后文字" },
    {
      kind: "table",
      rows: [
        ["名称", "编号"],
        ["演示", "A-12"],
      ],
    },
    { kind: "quote", text: "外部链接" },
    { kind: "code", text: "<a href='#'>A-12</a>" },
    { kind: "listItem", text: "第一步", ordered: true },
    { kind: "listItem", text: "第二步", ordered: true },
    { kind: "listItem", text: "无序" },
  ],
};
function lazyImages() {
  let show!: () => void;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(private readonly callback: (entries: { isIntersecting: boolean }[]) => void) {}
      observe(item: Element) {
        if (item.matches("[data-knowledge-image]")) show = () => this.callback([{ isIntersecting: true }]);
      }
      disconnect() {}
    },
  );
  return () => show();
}
const close = vi.fn();
const source = shallowRef<AgentSource>(original);
let app: App;
let host: HTMLElement;
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const article = () => dialog().querySelector("article");
const click = async (name: string) => {
  const button = Array.from(dialog().querySelectorAll("button")).find((b) => (b.getAttribute("aria-label") || b.textContent.trim()) === name);
  if (!button) throw new Error("找不到按钮 " + name);
  button.click();
  await nextTick();
};
async function mount(productOnly = false, online = false) {
  const space = reactive({ readDocument, readImage, restoreImage, importImage, kb: { productOnly, bound: true }, status: { mode: "local", conflicts: [] }, canImportImage: true, canRestoreImage: online, online }) as unknown as Space;
  app = createApp(defineComponent(() => () => h(KnowledgeReader, { source: source.value, space, onClose: close })));
  app.mount(host);
  await vi.waitFor(() => expect(dialog()).toBeTruthy());
  return space;
}
beforeEach(() => {
  vi.resetAllMocks();
  source.value = original;
  readDocument.mockResolvedValue(detail);
  readImage.mockResolvedValue(picture);
  restoreImage.mockResolvedValue(picture);
  importImage.mockResolvedValue(picture);
  host = document.createElement("div");
  document.body.append(host);
});
afterEach(() => {
  app.unmount();
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("知识库阅读器", () => {
  it("旧引用无法找到原文时保持识别文字折叠，不根据摘录恢复图片", async () => {
    source.value = oldPng;
    readDocument.mockResolvedValueOnce(null);
    await mount(false, true);
    expect(dialog().textContent).toContain("已删除或暂不可用");
    expect(article()?.querySelector<HTMLDetailsElement>("[data-image-ocr]")?.open).toBe(false);
    expect(readImage).not.toHaveBeenCalled();
    expect(restoreImage).not.toHaveBeenCalled();
    expect(importImage).not.toHaveBeenCalled();
  });
  it("旧 PNG 直接显示缓存图，默认折叠识别文字，查找时自动展开并允许复制", async () => {
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    readDocument.mockResolvedValue(oldPng);
    await mount(false, true);
    await vi.waitFor(() => expect(article()?.querySelector("img")?.src).toBe(picture));
    expect(restoreImage).not.toHaveBeenCalled();
    const ocr = article()!.querySelector<HTMLDetailsElement>("[data-image-ocr]")!;
    expect(ocr.open).toBe(false);
    const input = dialog().querySelector("input")!;
    input.value = "a.1";
    input.dispatchEvent(new Event("input"));
    await nextTick();
    expect(ocr.open).toBe(true);
    expect(ocr.querySelector("mark")?.textContent).toBe("A.1");
    await click("复制正文");
    expect(write).toHaveBeenCalledExactlyOnceWith(oldPng.text);
  });
  it("缓存缺失时自动补图，离线结束后重试，失败可手动恢复", async () => {
    readDocument.mockResolvedValue(oldPng);
    readImage.mockResolvedValue(null);
    restoreImage.mockRejectedValueOnce("知识源暂不可达");
    const space = await mount();
    await vi.waitFor(() => expect(article()?.textContent).toContain("恢复联网"));
    expect(restoreImage).not.toHaveBeenCalled();
    space.online = true;
    space.canRestoreImage = true;
    await vi.waitFor(() => expect(article()?.textContent).toContain("知识源暂不可达"));
    expect(restoreImage).toHaveBeenCalledExactlyOnceWith(attachment);
    await click("重新获取原图");
    await vi.waitFor(() => expect(article()?.querySelector("img")?.src).toBe(picture));
    expect(restoreImage).toHaveBeenCalledTimes(2);
  });
  it("离线选择文件时拒绝不同名、空文件和过大原图，允许同名大小写差异", async () => {
    readDocument.mockResolvedValue(oldPng);
    readImage.mockResolvedValue(null);
    await mount();
    const choose = async (file: File) => {
      const picker = article()!.querySelector<HTMLInputElement>("[data-image-file]")!;
      Object.defineProperty(picker, "files", { value: [file], configurable: true });
      picker.dispatchEvent(new Event("change"));
      await nextTick();
    };
    await vi.waitFor(() => expect(article()?.textContent).toContain("确认保存到本机"));
    await choose(new File(["ok"], "其他.png"));
    expect(article()?.textContent).toContain("文件名不一致");
    await choose(new File([], oldPng.title));
    expect(article()?.textContent).toContain("非空");
    await choose({ name: oldPng.title, size: 8 * 1024 * 1024 + 1 } as File);
    expect(importImage).not.toHaveBeenCalled();
    const file = new File(["ok"], "示例.png");
    await choose(file);
    await vi.waitFor(() => expect(article()?.querySelector("img")?.src).toBe(picture));
    expect(importImage).toHaveBeenCalledExactlyOnceWith(attachment, file);
    expect(restoreImage).not.toHaveBeenCalled();
  });
  it("不根据文件名或链接猜测附件标识", async () => {
    readDocument.mockResolvedValue({ ...oldPng, id: "incomplete" });
    await mount(false, true);
    expect(article()?.querySelector("[data-image-missing]")).toBeTruthy();
    expect(article()?.querySelector("[data-image-file]")).toBeNull();
    expect(readImage).not.toHaveBeenCalled();
    expect(restoreImage).not.toHaveBeenCalled();
  });
  it("原序展示图文和表格，查找跨过插图并正确定位到单元格与代码，复制不包含图片数据", async () => {
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    readDocument.mockResolvedValue(rich);
    await mount();
    const content = article()!;
    expect([...content.children].map((el) => el.tagName)).toEqual(["H2", "P", "FIGURE", "P", "DIV", "BLOCKQUOTE", "PRE", "OL", "UL"]);
    expect(content.querySelectorAll("ol li")).toHaveLength(2);
    expect(content.querySelector("p")?.textContent).toBe("图前文字");
    expect(content.querySelector("figure + p")?.textContent).toBe("图后文字");
    expect(content.querySelectorAll("a")).toHaveLength(0);
    const input = dialog().querySelector("input")!;
    input.value = "a-12";
    input.dispatchEvent(new Event("input"));
    await nextTick();
    expect(content.querySelector("td mark")?.textContent).toBe("A-12");
    await click("下一处");
    expect(content.querySelector("pre mark")?.textContent).toBe("A-12");
    await click("复制正文");
    expect(write).toHaveBeenCalledExactlyOnceWith(rich.text);
  });
  it("进入可视区域才读取本地图，打开预览、缩放和关闭时保留正文", async () => {
    const show = lazyImages();
    readDocument.mockResolvedValue(rich);
    await mount();
    expect(readImage).not.toHaveBeenCalled();
    show();
    await vi.waitFor(() => expect(article()?.querySelector("img")?.getAttribute("src")).toBe(picture));
    expect(readImage).toHaveBeenCalledExactlyOnceWith(attachment);
    await click("查看大图 · 屏幕示例");
    const preview = () => document.querySelector<HTMLElement>('[aria-label="图片预览"]');
    await vi.waitFor(() => expect(preview()).toBeTruthy());
    const zoom = async (label: string, width: string) => {
      preview()!
        .querySelector<HTMLButtonElement>('[aria-label="' + label + '"]')!
        .click();
      await nextTick();
      expect(preview()?.querySelector("img")?.style.width).toBe(width);
    };
    await zoom("放大图片", "125%");
    await zoom("缩小图片", "100%");
    await zoom("缩小图片", "75%");
    await zoom("适应窗口", "100%");
    preview()!.querySelector<HTMLButtonElement>('[aria-label="关闭图片预览"]')!.click();
    await vi.waitFor(() => expect(preview()).toBeNull());
    expect(article()?.querySelector("img")?.getAttribute("src")).toBe(picture);
    expect(close).not.toHaveBeenCalled();
    expect(readDocument).toHaveBeenCalledOnce();
  });
  it("切到另一条资料后不渲染旧图，即使图片较晚返回", async () => {
    const show = lazyImages();
    let finish!: (data: string) => void;
    readImage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    readDocument.mockResolvedValueOnce(rich);
    await mount();
    show();
    source.value = related;
    await vi.waitFor(() => expect(article()?.textContent).toBe(detail.text));
    finish(picture);
    await nextTick();
    await nextTick();
    expect(document.querySelector("img")).toBeNull();
  });
  it("无附件编号、读取失败、离线缺图时均保留正文，避免显示内部错误", async () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    readDocument.mockResolvedValueOnce({ ...rich, blocks: [...rich.blocks!, { kind: "image", alt: "图二", id: null }, { kind: "image", alt: "图三", id: attachment }] });
    readImage.mockRejectedValueOnce(new Error("内部错误详情")).mockResolvedValueOnce(null);
    await mount();
    await vi.waitFor(() => expect(article()!.querySelectorAll("[data-image-missing]")).toHaveLength(3));
    expect(dialog().querySelectorAll("[data-page-error]")).toHaveLength(1);
    expect(dialog().querySelector("[data-page-error]")?.textContent).toContain("索引核对");
    expect(readImage).toHaveBeenCalledOnce();
    expect(article()?.textContent).toContain("图后文字");
    expect(article()?.textContent).not.toContain("内部错误详情");
    expect(article()?.querySelector("img")).toBeNull();
  });
  it("多图页一次提示网络超时，保留缓存和正文，导入同名文件后直接重读缓存", async () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    const ids = Array.from({ length: 45 }, (_, i) => i.toString(16).padStart(64, "0"));
    readDocument.mockResolvedValueOnce({ ...rich, blocks: [{ kind: "paragraph", text: "正文优先" }, ...ids.map((id, i) => ({ kind: "image" as const, id, alt: "第 " + i + " 张", filename: "image" + i + ".png" }))] });
    const cache = new Set([ids[44]]);
    readImage.mockImplementation(async (id) => (cache.has(id) ? picture : null));
    restoreImage.mockRejectedValue("恢复原图超时，请稍后重试。");
    importImage.mockImplementation(async (id) => {
      cache.add(id);
      return picture;
    });
    await mount(false, true);
    await vi.waitFor(() => expect(article()?.querySelectorAll("img")).toHaveLength(1));
    expect(article()?.textContent).toContain("正文优先");
    expect(dialog().querySelectorAll("[data-page-error]")).toHaveLength(1);
    expect(dialog().querySelector("[data-page-error]")?.textContent).toContain("超时");
    expect(article()?.textContent).not.toContain("超时");
    expect(article()?.textContent).not.toContain("正在读取");
    expect(restoreImage.mock.calls.length).toBeLessThanOrEqual(2);
    const picker = dialog().querySelector<HTMLInputElement>("input[data-page-files]")!;
    Object.defineProperty(picker, "files", { value: [new File(["original"], "IMAGE0.PNG"), new File(["unrelated"], "x.png")] });
    picker.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(article()?.querySelectorAll("img")).toHaveLength(2));
    expect(importImage).toHaveBeenCalledExactlyOnceWith(ids[0], expect.objectContaining({ name: "IMAGE0.PNG" }));
    expect(dialog().querySelector("[data-page-result]")?.textContent).toContain("导入成功 1 张，失败 0 张，已缓存 0 张，跳过 1 张");
    expect(restoreImage.mock.calls.length).toBeLessThanOrEqual(2);
  });
  it("用户在源站响应前补入同名原图时，迟到的超时不会覆盖本地导入", async () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    readDocument.mockResolvedValueOnce({ ...rich, blocks: [{ kind: "image", id: attachment, filename: "示例.png", alt: "示例" }] });
    let cached = false;
    let timeout!: () => void;
    readImage.mockImplementation(async () => (cached ? picture : null));
    restoreImage.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          timeout = () => reject("恢复原图超时");
        }),
    );
    importImage.mockImplementationOnce(async () => {
      cached = true;
      return picture;
    });
    await mount(false, true);
    await vi.waitFor(() => expect(restoreImage).toHaveBeenCalledOnce());
    const picker = dialog().querySelector<HTMLInputElement>("input[data-page-files]")!;
    Object.defineProperty(picker, "files", { value: [new File(["original"], "示例.png")] });
    picker.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(dialog().querySelector("[data-page-result]")?.textContent).toContain("导入成功 1 张"));
    await vi.waitFor(() => expect(article()?.querySelector("img")?.getAttribute("src")).toBe(picture));
    timeout();
    await vi.waitFor(() => expect(dialog().querySelector("[data-page-images]")?.textContent).not.toContain("正在加载"));
    expect(article()?.querySelector("img")?.getAttribute("src")).toBe(picture);
    expect(dialog().querySelector("[data-page-error]")).toBeNull();
    expect(restoreImage).toHaveBeenCalledOnce();
  });
  it.each(["missing", "failed"])("产品资料范围内原文无法核对时不显示历史标题或片段 %s", async (reason) => {
    if (reason === "failed") readDocument.mockRejectedValueOnce(new Error("失效"));
    else readDocument.mockResolvedValueOnce(null);
    await mount(true);
    expect(dialog().textContent).toContain("当前知识范围");
    expect(dialog().textContent).not.toContain(original.title);
    expect(dialog().textContent).not.toContain(original.text);
    expect(article()).toBeNull();
    expect(dialog().querySelector<HTMLButtonElement>('[aria-label="复制正文"]')?.disabled).toBe(true);
  });
  it("仅渲染纯文本，按字面量查找、循环定位并复制完整正文", async () => {
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    await mount();
    expect(readDocument).toHaveBeenCalledExactlyOnceWith(original);
    expect(article()?.textContent).toBe(body);
    expect(dialog().querySelector("a,img")).toBeNull();
    const input = dialog().querySelector("input")!;
    input.value = "a.1";
    input.dispatchEvent(new Event("input"));
    await nextTick();
    expect(dialog().querySelector('[role="status"]')?.textContent).toBe("1/2");
    expect(dialog().querySelector("mark")?.textContent).toBe("A.1");
    await click("上一处");
    expect(dialog().querySelector("mark")?.textContent).toBe("a.1");
    await click("下一处");
    expect(dialog().querySelector("mark")?.textContent).toBe("A.1");
    await click("复制正文");
    expect(write).toHaveBeenCalledExactlyOnceWith(body);
    await click("关闭阅读器");
    expect(close).toHaveBeenCalledOnce();
  });
  it("滚动按可读区间更新进度，剪贴板不可用时提示手动复制", async () => {
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("rejected"));
    await mount();
    const area = article()!.parentElement!;
    Object.defineProperties(area, { scrollHeight: { value: 1000 }, clientHeight: { value: 200 } });
    area.scrollTop = 400;
    area.dispatchEvent(new Event("scroll"));
    await nextTick();
    expect(dialog().querySelector("progress")?.value).toBe(50);
    await click("复制正文");
    await vi.waitFor(() => expect(dialog().textContent).toContain("复制失败"));
    expect(article()?.textContent).toBe(body);
  });
  it("仅有标题和仅有元数据时显示不同提示，可打开相关资料再返回", async () => {
    const titleOnly = { ...detail, titleOnly: true, text: original.title };
    readDocument
      .mockResolvedValueOnce(titleOnly)
      .mockResolvedValueOnce({ ...detail, ...related, partial: true, related: [] })
      .mockResolvedValueOnce(titleOnly);
    await mount();
    expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("仅有标题");
    expect(article()).toBeNull();
    await click(related.title);
    await vi.waitFor(() => expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("仅有元数据"));
    expect(readDocument).toHaveBeenLastCalledWith(related);
    await click("返回上一条资料");
    await vi.waitFor(() => expect(dialog().textContent).toContain("仅有标题"));
    expect(readDocument).toHaveBeenLastCalledWith(original);
  });
  it("找不到原文时保留已保存的片段，读取异常可重试且不会泄露原始错误", async () => {
    readDocument.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("private details"));
    await mount();
    expect(dialog().textContent).toContain("已删除或暂不可用");
    expect(article()?.textContent).toBe(original.text);
    source.value = related;
    await vi.waitFor(() => expect(dialog().textContent).toContain("读取失败"));
    expect(dialog().textContent).not.toContain("private details");
    expect(article()?.textContent).toBe(related.text);
    await click("重试");
    await vi.waitFor(() => expect(article()?.textContent).toBe(body));
  });
  it("快速返回后迟到的附件内容不会覆盖当前资料", async () => {
    let finish!: (value: typeof detail) => void;
    readDocument.mockResolvedValueOnce(detail).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await mount();
    await click(related.title);
    expect(dialog().textContent).toContain("正在读取本地资料");
    await click("返回上一条资料");
    await vi.waitFor(() => expect(article()?.textContent).toBe(body));
    finish({ ...detail, ...related });
    await nextTick();
    await nextTick();
    expect(article()?.textContent).toBe(body);
  });
});
