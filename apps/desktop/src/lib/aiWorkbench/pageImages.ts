import { reactive } from "vue";
import { imageKey, localImage } from "./library";
import type { KnowledgeBlock, Space } from "./space";
import { imageFiles, imageName } from "./pageImageFiles";

type ImageBlock = Extract<KnowledgeBlock, { kind: "image" }>;
export type PageImages = ReturnType<typeof createPageImages>;

// A page uses a single knowledge source. Keep the local lane independent so an
// unavailable source cannot block later cached figures. Only visible figures enqueue.
export function createPageImages(space: Space, blocks: ImageBlock[]) {
  const targets = new Map<string, string>();
  const ids = new Set<string>();
  for (const block of blocks) {
    if (!imageKey(block.id)) continue;
    ids.add(block.id);
    const key = imageName(block.filename || block.alt);
    if (key) targets.set(key, targets.has(key) && targets.get(key) !== block.id ? "" : block.id);
  }
  const state = reactive({
    count: ids.size,
    canMatch: [...targets.values()].some(Boolean),
    missing: new Set<string>(),
    revision: 0,
    stopped: "",
    rejected: false,
    importing: false,
    result: "",
    fetching: 0,
  });
  const stop = new AbortController();
  const requests = new Map<string, { pending: Promise<string | null>; complete: (image: string | null) => void }>();
  const valid = () => !stop.signal.aborted;
  let round = 0;
  let probe: ReturnType<typeof setTimeout> | undefined;
  let reconnect = false;
  let probed = false;
  function cancelProbe() {
    clearTimeout(probe);
    reconnect = false;
    window.removeEventListener("focus", resume);
  }
  function pause(error: unknown) {
    const message = String(error);
    if (/不一致|已失效|不完整|不可见|已变更|范围内|格式|校验|附件不符/.test(message)) {
      state.rejected = true;
      return;
    }
    const timeout = /超时|timeout/i.test(message);
    if (!timeout && !/不可达|网络|连接/.test(message)) {
      cancelProbe();
      state.stopped = "暂时无法获取本页配图，请检查知识源及账号权限。";
      return;
    }
    if (state.stopped && !reconnect) return;
    state.stopped = timeout ? "知识源连接超时，已暂停获取本页配图。" : "知识源暂不可达，已暂停获取本页配图。";
    if (reconnect) return;
    reconnect = true;
    // Switching VPNs does not necessarily change navigator.onLine. Probe one
    // attachment once after a cooldown, never on an access or validation error.
    if (!probed)
      probe = setTimeout(() => {
        if (document.visibilityState === "hidden") window.addEventListener("focus", resume, { once: true });
        else void resume();
      }, 30_000);
  }
  function lane(limit: number) {
    const queue: (() => void)[] = [];
    let active = 0;
    return async (task: () => Promise<string | null>) => {
      if (active >= limit) await new Promise<void>((resolve) => queue.push(resolve));
      else active++;
      try {
        return valid() ? await task() : null;
      } finally {
        const next = queue.shift();
        if (next) next();
        else active--;
      }
    };
  }
  const local = lane(1);
  const remote = lane(2);
  async function resume() {
    const id = state.missing.values().next().value;
    if (!valid() || !id || !reconnect || state.importing || state.fetching || !space.canRestoreImage) return;
    const attempt = round;
    probed = true;
    clearTimeout(probe);
    state.fetching++;
    try {
      const result = await space.restoreImage(id);
      if (valid() && attempt === round && localImage(result)) retry();
    } catch (error) {
      if (valid() && attempt === round) pause(error);
    } finally {
      state.fetching--;
    }
  }
  async function obtain(id: string) {
    const attempt = round;
    let cached: string | null;
    try {
      cached = await local(() => space.readImage(id));
    } catch {
      state.rejected = true;
      state.missing.add(id);
      return null;
    }
    if (!valid()) return null;
    if (localImage(cached)) {
      state.missing.delete(id);
      return cached;
    }
    state.missing.add(id);
    return remote(async () => {
      if (attempt !== round || state.stopped || state.importing || !space.canRestoreImage) return null;
      state.fetching++;
      try {
        const data = await space.restoreImage(id);
        if (!valid() || !localImage(data)) return null;
        state.missing.delete(id);
        return data;
      } catch (error) {
        if (!valid() || attempt !== round) return null;
        pause(error);
        return null;
      } finally {
        state.fetching--;
      }
    });
  }
  function load(id: string) {
    if (!valid() || !ids.has(id)) return Promise.resolve(null);
    const existing = requests.get(id);
    if (existing) return existing.pending;
    // Local imports must reach the picture immediately, even if a slow source
    // still has an outstanding request for the same attachment.
    let complete!: (image: string | null) => void;
    const localOverride = new Promise<string | null>((resolve) => {
      complete = resolve;
    });
    const pending = Promise.race([obtain(id), localOverride]).finally(() => requests.delete(id));
    requests.set(id, { pending, complete });
    return pending;
  }
  function retry() {
    if (!valid() || state.importing) return;
    cancelProbe();
    round++;
    state.stopped = "";
    state.rejected = false;
    state.revision++;
  }
  async function importFiles(files: File[]) {
    if (!valid() || !files.length || !space.canImportImage || state.importing) return;
    state.importing = true;
    state.result = "正在匹配本页配图…";
    round++;
    try {
      const { matches, skipped } = await imageFiles(files, targets, stop.signal);
      let saved = 0;
      let failed = 0;
      let cached = 0;
      for (const { id, file } of matches) {
        if (!valid()) return;
        state.result = "正在导入 " + (saved + cached + failed + 1) + " / " + matches.length;
        try {
          let image = await local(() => space.readImage(id));
          if (localImage(image)) {
            cached++;
          } else {
            if (!valid()) return;
            await local(() => space.importImage(id, file));
            if (!valid()) return;
            image = await local(() => space.readImage(id));
            if (!localImage(image)) throw new Error();
            saved++;
          }
          if (!valid()) return;
          requests.get(id)?.complete(image);
          state.missing.delete(id);
        } catch {
          failed++;
        }
      }
      if (!valid()) return;
      state.result = "导入成功 " + saved + " 张，失败 " + failed + " 张，已缓存 " + cached + " 张，跳过 " + skipped + " 张。";
      if (!matches.length) state.result += "请确认文件名与本页附件一一对应。";
      if (failed) state.result += "请核对原图大小、格式及所属页面。";
      if (saved || cached) state.revision++;
    } catch (error) {
      state.result = error instanceof Error && /[\u3400-\u9fff]/.test(error.message) ? error.message : "无法读取选中的文件，请检查 ZIP 或选择原图。";
    } finally {
      state.importing = false;
    }
  }
  return {
    state,
    load,
    retry,
    resume,
    importFiles,
    close: () => {
      cancelProbe();
      stop.abort();
      for (const request of requests.values()) request.complete(null);
    },
  };
}
