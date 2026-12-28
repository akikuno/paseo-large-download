import { open } from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import { resolveFile } from "./files.ts";
import { DownloadError } from "./errors.ts";

// 1 MiB after base64 encoding. No file handles retained across requests.
const CHUNK = 768 * 1024;
export function identity(s: BigIntStats) {
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join("-");
}

export async function readChunk(root: string, path: string, offset: number, expected: string | null) {
  const file = await open(await resolveFile(root, path), "r");
  try {
    const info = await file.stat({ bigint: true });
    const version = identity(info);
    const size = Number(info.size);
    if (!info.isFile() || !Number.isSafeInteger(size) || !Number.isSafeInteger(offset) ||
        offset < 0 || offset > size || (expected === null ? offset !== 0 : version !== expected)) {
      throw new DownloadError("changed");
    }
    const buffer = Buffer.allocUnsafe(Math.min(CHUNK, size - offset));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
    if (bytesRead !== buffer.length || identity(await file.stat({ bigint: true })) !== version)
      throw new DownloadError("changed");
    return { version, size, data: buffer.toString("base64") };
  } finally {
    await file.close();
  }
}

// Reuse only a verified workspace/file revision, never a directory supplied by a client.
// Each chunk still resolves the target, checks containment, and checks the open file twice.
export function createReader(now = Date.now) {
  const roots = new Map<string, {root: string; until: number}>();
  return async (lookup: () => Promise<string>, workspace: string, path: string,
                offset: number, expected: string | null) => {
    const time = now();
    const key = (revision: string) => JSON.stringify([workspace, path, revision]);
    const cached = expected && offset > 0 ? roots.get(key(expected)) : undefined;
    const fresh = cached && cached.until > time;
    const root = fresh ? cached.root : await lookup();
    const part = await readChunk(root, path, offset, expected);
    if (!fresh && offset + CHUNK < part.size) {
      for (const [id, value] of roots) if (value.until <= time) roots.delete(id);
      if (roots.size >= 64) roots.delete(roots.keys().next().value!);
      roots.set(key(part.version), {root, until: time + 5000});
    }
    return part;
  };
}
