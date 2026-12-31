const MiB = 1024 * 1024;
const maxFile = 8 * MiB;
const maxTotal = 64 * MiB;

export function imageName(name: string) {
  if (!name || /[\p{Cc}\\/:]/u.test(name) || !/\.(?:png|jpe?g|webp|gif)$/i.test(name)) return "";
  return name.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

export async function imageFiles(files: File[], targets: Map<string, string>, signal: AbortSignal) {
  if (files.length > 256 || files.reduce((n, f) => n + f.size, 0) > maxTotal) throw new Error("每批最多选择 256 个文件，合计不超过 64 MiB。");
  const selected = new Map<string, File | null>();
  let skipped = 0;
  let entries = 0;
  let total = 0;
  function add(key: string, file: File) {
    const id = targets.get(key);
    if (!id || file.size > maxFile || !file.size) {
      skipped++;
      return;
    }
    if (selected.has(id)) {
      skipped += selected.get(id) ? 2 : 1;
      selected.set(id, null);
    } else selected.set(id, file);
  }
  for (const file of files) {
    signal.throwIfAborted();
    if (!/\.zip$/i.test(file.name)) {
      total += file.size;
      if (total > maxTotal) throw new Error("配图总大小超过 64 MiB，请分批导入。");
      add(imageName(file.name), file);
      continue;
    }
    const { Unzip, UnzipInflate, unzipSync } = await import("fflate");
    const data = new Uint8Array(await file.arrayBuffer());
    signal.throwIfAborted();
    const expected = new Map<string, number>();
    // Check the directory without extracting anything. Only start decoders for
    // unique page targets and bound real output separately from declared sizes.
    unzipSync(data, {
      filter(info) {
        if (++entries > 2048) throw new Error("ZIP 条目过多，请拆分压缩包。");
        const path = info.name.replaceAll("\\", "/");
        if (/^\/|[\p{Cc}:]/u.test(path) || path.split("/").includes("..")) throw new Error("ZIP 包含不安全的路径，已取消导入。");
        const key = imageName(path.split("/").pop()!);
        if (!key) return false;
        if (!targets.get(key) || info.originalSize > maxFile || !info.originalSize) {
          skipped++;
          return false;
        }
        if (expected.has(info.name)) throw new Error("ZIP 中存在重名文件，请检查后再试。");
        expected.set(info.name, info.originalSize);
        return false;
      },
    });
    let seen = 0;
    const archive = new Unzip((member) => {
      if (++seen > 2048) throw new Error("ZIP 条目过多，请拆分压缩包。");
      const declared = expected.get(member.name);
      if (declared === undefined) return;
      const name = member.name.split(/[\\/]/).pop()!;
      const parts: ArrayBuffer[] = [];
      let size = 0;
      member.ondata = (error, chunk, final) => {
        if (error) throw new Error("ZIP 数据损坏或压缩格式不支持。");
        size += chunk.byteLength;
        total += chunk.byteLength;
        if (size > declared || size > maxFile || total > maxTotal) throw new Error("ZIP 图片大小异常或解压后超过 64 MiB。");
        parts.push(new Uint8Array(chunk).buffer);
        if (final) {
          if (size !== declared) throw new Error("ZIP 图片长度不一致，已取消导入。");
          expected.delete(member.name);
          add(imageName(name), new File(parts, name));
        }
      };
      member.start();
    });
    archive.register(UnzipInflate);
    for (let i = 0; i < data.length; i += 4096) {
      if (i && i % MiB === 0) await new Promise((resolve) => setTimeout(resolve, 0));
      signal.throwIfAborted();
      archive.push(data.subarray(i, i + 4096), i + 4096 >= data.length);
    }
    if (expected.size) throw new Error("ZIP 图片记录不完整，已取消导入。");
  }
  return { matches: [...selected].flatMap(([id, file]) => (file ? [{ id, file }] : [])), skipped };
}
