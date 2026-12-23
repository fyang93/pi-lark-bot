import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, open, readdir, rename, rm, stat, utimes } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { privateDir } from "./storage.ts";

export const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
const MAX_CACHE_BYTES = 1024 * 1024 * 1024;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export interface CachedAttachment { path: string; name: string; size: number }

type Source = AsyncIterable<Uint8Array | string> & { destroy?(): void };
type Download = (signal: AbortSignal) => Promise<Source>;

/** Persistent, content-addressed cache for immutable Lark message resources. */
export class AttachmentCache {
  private readonly pending = new Map<string, Promise<CachedAttachment>>();
  constructor(private root: string, private maxFileBytes = MAX_ATTACHMENT_BYTES,
    private maxCacheBytes = MAX_CACHE_BYTES, private retentionMs = RETENTION_MS) {}

  get(key: string, originalName: string, download: Download, signal?: AbortSignal): Promise<CachedAttachment> {
    const digest = createHash("sha256").update(key).digest("hex");
    const existing = this.pending.get(digest);
    if (existing) return existing;
    const task = this.load(digest, safeFilename(originalName), download, signal);
    this.pending.set(digest, task);
    void task.then(() => this.pending.delete(digest), () => this.pending.delete(digest));
    return task;
  }

  private async load(digest: string, name: string, download: Download, signal?: AbortSignal): Promise<CachedAttachment> {
    await privateDir(this.root);
    const dir = join(this.root, digest);
    const path = join(dir, name);
    try {
      const dirInfo = await lstat(dir);
      if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) throw new Error("Refusing unsafe attachment cache entry");
      try {
        const info = await lstat(path);
        if (info.isFile() && !info.isSymbolicLink() && info.size <= this.maxFileBytes) {
          await utimes(path, new Date(), new Date());
          return { path, name, size: info.size };
        }
        await rm(dir, { recursive: true, force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        await rm(dir, { recursive: true, force: true });
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }

    await privateDir(dir);
    const temp = join(dir, `.${randomUUID()}.tmp`);
    const handle = await open(temp, "wx", 0o600);
    let size = 0;
    try {
      await consume(download, signal, async (value) => {
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
        size += chunk.byteLength;
        if (size > this.maxFileBytes) throw new Error(`Referenced file exceeds ${this.maxFileBytes} bytes`);
        await handle.writeFile(chunk);
      });
      await handle.sync();
    } catch (error) {
      await handle.close();
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
    await handle.close();
    try {
      await rename(temp, path);
      await chmod(path, 0o600);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
    await this.prune(path);
    return { path, name, size };
  }

  private async prune(keep: string): Promise<void> {
    const files: Array<{ path: string; dir: string; size: number; mtimeMs: number }> = [];
    for (const entry of await readdir(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const dir = join(this.root, entry.name);
      for (const child of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        if (!child.isFile() || child.isSymbolicLink()) continue;
        const path = join(dir, child.name);
        if (path !== keep && this.pending.has(entry.name)) continue;
        const info = await stat(path);
        files.push({ path, dir, size: info.size, mtimeMs: info.mtimeMs });
      }
    }
    const cutoff = Date.now() - this.retentionMs;
    let total = files.reduce((sum, file) => sum + file.size, 0);
    for (const file of files.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
      if (file.path === keep || file.mtimeMs >= cutoff && total <= this.maxCacheBytes) continue;
      await rm(file.dir, { recursive: true, force: true });
      total -= file.size;
    }
  }
}

// Destroying a stream can itself wait on a stuck iterator. Bound the wait as
// well, and never let late headers or chunks write into a closed cache file.
async function consume(download: Download, signal: AbortSignal | undefined,
  write: (value: Uint8Array | string) => Promise<void>): Promise<void> {
  signal?.throwIfAborted();
  const idle = new AbortController();
  const stop = signal ? AbortSignal.any([signal, idle.signal]) : idle.signal;
  const timer = setTimeout(() => idle.abort(new Error("Attachment download stalled")), 30_000);
  let source: Source | undefined;
  const cancelled = new Promise<never>((_, reject) => {
    stop.addEventListener("abort", () => reject(stop.reason), { once: true });
  });
  const copy = async () => {
    source = await download(stop);
    if (stop.aborted) { source.destroy?.(); return; }
    timer.refresh();
    for await (const value of source) {
      stop.throwIfAborted();
      timer.refresh();
      await write(value);
    }
  };
  try { await Promise.race([copy(), cancelled]); }
  finally {
    clearTimeout(timer);
    if (stop.aborted) source?.destroy?.();
  }
}

export function safeFilename(value: string): string {
  const clean = basename(value.replace(/\\/g, "/"))
    .replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (!clean || clean === "." || clean === "..") return "attachment.bin";
  if (clean.length <= 160 && Buffer.byteLength(clean) <= 255) return clean;
  const extension = extname(clean);
  const suffix = Buffer.byteLength(extension) <= 64 ? extension : "";
  let stem = "", bytes = Buffer.byteLength(suffix);
  for (const char of clean.slice(0, clean.length - suffix.length)) {
    bytes += Buffer.byteLength(char);
    if (bytes > 255 || stem.length + char.length + suffix.length > 160) break;
    stem += char;
  }
  return stem + suffix;
}
