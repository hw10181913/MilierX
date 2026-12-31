// @vitest-environment happy-dom
import { expect, it, vi, afterEach } from "vitest";
import { zipSync, strToU8 } from "fflate";
import { createPageImages } from "../pageImages";
import { imageFiles } from "../pageImageFiles";
import type { Space } from "../space";

const blocks = Array.from({ length: 45 }, (_, i) => ({ kind: "image" as const, id: i.toString(16).padStart(64, "0"), filename: "图" + i + ".png", alt: "示例图片" }));
const data = "data:image/png;base64,YWJj";
function fixture() {
  const cache = new Set<string>();
  const space = {
    canRestoreImage: true,
    canImportImage: true,
    readImage: vi.fn(async (id: string) => (cache.has(id) ? data : null)),
    restoreImage: vi.fn(async (id: string) => {
      cache.add(id);
      return data;
    }),
    importImage: vi.fn(async (id: string, file: File) => {
      if (!file.size) throw new Error();
      cache.add(id);
      return data;
    }),
  };
  return { space, cache, page: createPageImages(space as unknown as Space, blocks) };
}
afterEach(() => {
  vi.useRealTimers();
});
it("bounds source requests, continues reading the cache, and cancels queued work on close", async () => {
  const { space, page, cache } = fixture();
  const finish: (() => void)[] = [];
  cache.add(blocks[44].id);
  space.restoreImage.mockImplementation(() => new Promise((resolve) => finish.push(() => resolve(data))));
  const all = blocks.map((b) => page.load(b.id));
  expect(await all[44]).toBe(data);
  expect(space.restoreImage).toHaveBeenCalledTimes(2);
  page.close();
  finish.forEach((fn) => fn());
  expect((await Promise.all(all)).slice(0, 44).every((item) => item === null)).toBe(true);
  expect(space.restoreImage).toHaveBeenCalledTimes(2);
});
it("probes one attachment only once after repeated source timeouts, and stops on close", async () => {
  vi.useFakeTimers();
  const { space, page } = fixture();
  space.restoreImage.mockRejectedValue("恢复原图超时，请稍后重试。");
  await Promise.all(blocks.map((b) => page.load(b.id)));
  const calls = space.restoreImage.mock.calls.length;
  expect(calls).toBeLessThanOrEqual(2);
  expect(page.state.stopped).toContain("超时");
  await vi.advanceTimersByTimeAsync(29000);
  expect(space.restoreImage).toHaveBeenCalledTimes(calls);
  await vi.advanceTimersByTimeAsync(120000);
  expect(space.restoreImage).toHaveBeenCalledTimes(calls + 1);
  page.retry();
  space.restoreImage.mockResolvedValueOnce(data);
  expect(await page.load(blocks[0].id)).toBe(data);
  expect(page.state.stopped).toBe("");
  page.close();
});
it("source permission denials never trigger an automatic retry", async () => {
  vi.useFakeTimers();
  const { space, page } = fixture();
  space.restoreImage.mockRejectedValue("无法验证 Confluence 身份，请检查账号、密码和访问权限。");
  await page.load(blocks[0].id);
  await page.resume();
  await vi.advanceTimersByTimeAsync(90000);
  expect(space.restoreImage).toHaveBeenCalledOnce();
  expect(page.state.stopped).toContain("权限");
  page.close();
});
it("uses a single successful reconnect probe and stops a pending probe when leaving the document", async () => {
  vi.useFakeTimers();
  const { space, page } = fixture();
  space.restoreImage.mockRejectedValueOnce("知识源暂不可达");
  await page.load(blocks[0].id);
  expect(page.state.stopped).toContain("暂不可达");
  await page.resume();
  expect(page.state.stopped).toBe("");
  expect(await page.load(blocks[0].id)).toBe(data);
  await vi.advanceTimersByTimeAsync(60000);
  expect(space.restoreImage).toHaveBeenCalledTimes(2);
  page.close();
  const next = fixture();
  next.space.restoreImage.mockRejectedValueOnce("超时");
  await next.page.load(blocks[0].id);
  next.page.close();
  await vi.advanceTimersByTimeAsync(60000);
  expect(next.space.restoreImage).toHaveBeenCalledOnce();
});
it("uses verified filenames in preference to captions, ignores ambiguous page targets and reports partial import errors", async () => {
  const { space } = fixture();
  const page = createPageImages(space as unknown as Space, [{ ...blocks[0], alt: "说明.png" }, { ...blocks[1], filename: "图0.PNG" }, { ...blocks[2], filename: undefined, alt: "旧图.png" }, blocks[3]]);
  space.importImage.mockRejectedValueOnce("大小不符");
  await page.importFiles(["图0.png", "说明.png", "旧图.png", "图3.png"].map((name) => new File(["abc"], name)));
  expect(space.importImage.mock.calls.map(([id]) => id)).toEqual([blocks[2].id, blocks[3].id]);
  expect(page.state.result).toContain("导入成功 1 张，失败 1 张，已缓存 0 张，跳过 2 张");
  page.close();
});
it("imports an original plus a nested export ZIP by filename, preserving existing cache and skipping unrelated files", async () => {
  const { space, page, cache } = fixture();
  cache.add(blocks[4].id);
  const archive = zipSync({
    "folder/图1.PNG": strToU8("one"),
    "folder/子目录/图2.png": strToU8("two"),
    "folder/图3.png": strToU8("three"),
    "big.txt": new Uint8Array(9 * 1024 * 1024),
    "index.html": strToU8("<script>example</script>"),
  });
  await page.importFiles([new File(["zero"], "图0.png"), new File([archive], "export.zip"), new File(["cached"], "图4.png")]);
  expect(page.state.result).toContain("导入成功 4 张，失败 0 张，已缓存 1 张，跳过 0 张");
  expect(space.importImage.mock.calls.map(([id]) => id)).toEqual(blocks.slice(0, 4).map((b) => b.id));
  expect(space.restoreImage).not.toHaveBeenCalled();
  expect(await page.load(blocks[1].id)).toBe(data);
  page.close();
});
it("refuses duplicate filenames and invalid paths and enforces decoded lengths", async () => {
  const names = new Map([["test.png", "id"]]);
  const signal = new AbortController().signal;
  const duplicates = zipSync({ "A/test.png": strToU8("one"), "B/TEST.png": strToU8("two") });
  expect(await imageFiles([new File([duplicates], "a.zip")], names, signal)).toEqual({ matches: [], skipped: 2 });
  const badPath = zipSync({ "../test.png": strToU8("bad") });
  await expect(imageFiles([new File([badPath], "bad.zip")], names, signal)).rejects.toThrow("路径");
  const wrong = zipSync({ "test.png": new Uint8Array(10000) });
  const entry = wrong.findIndex((val, i) => val === 0x50 && wrong[i + 1] === 0x4b && wrong[i + 2] === 1 && wrong[i + 3] === 2);
  new DataView(wrong.buffer).setUint32(entry + 24, 10, true);
  // fflate wraps a rejection raised by the streaming decoder as a corrupt archive.
  await expect(imageFiles([new File([wrong], "bad-size.zip")], names, signal)).rejects.toThrow(/大小异常|数据损坏/);
});
