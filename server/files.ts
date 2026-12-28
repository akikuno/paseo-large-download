import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { DownloadError } from "./errors.ts";

const SKIPPED = new Set([".git", "node_modules"]);
const MAX_ENTRIES = 200_000;
const SCAN_MS = 15_000;
const CACHE_MS = 60_000;
const SHOWN = 100;

export async function workspaceRoot(paseo: PluginHandlerContext["paseo"], workspaceId: string) {
  let cursor: string | undefined;
  for (let page = 0; page < 100; page += 1) {
    const result = await paseo.workspaces.list({
      filter: { query: workspaceId },
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });
    const workspace = result.entries.find((entry) => entry.id === workspaceId);
    const directory = workspace?.workspaceDirectory || workspace?.projectRootPath;
    if (directory) return realpath(directory);
    const next = result.pageInfo?.nextCursor ?? undefined;
    if (!result.pageInfo?.hasMore || !next || next === cursor) break;
    cursor = next;
  }
  throw new Error("Workspace not found");
}

export async function resolveFile(root: string, path: string) {
  let target: string;
  try {
    // realpath follows links, so a link that leaves the workspace is refused below.
    target = await realpath(resolve(root, path));
  } catch {
    throw new DownloadError("fileMissing");
  }
  const inside = relative(await realpath(root), target);
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    throw new DownloadError("outsideWorkspace");
  }
  if (!(await stat(target)).isFile()) throw new DownloadError("notAFile");
  return target;
}

interface Scan {
  files: { path: string; size: number }[];
  folders: { path: string; size: number }[];
  truncated: boolean;
}

export async function scan(root: string): Promise<Scan> {
  const files: Scan["files"] = [];
  const directories: Scan["folders"] = [];
  const pending = [root];
  const deadline = Date.now() + SCAN_MS;
  let seen = 0;
  while (pending.length > 0) {
    if (seen > MAX_ENTRIES || Date.now() > deadline) return { files: sort(files), folders: sort(directories), truncated: true };
    const folders = pending.splice(0, 16);
    await Promise.all(
      folders.map(async (folder) => {
        const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
        seen += entries.length;
        await Promise.all(
          entries.map(async (entry) => {
            const path = join(folder, entry.name);
            if (entry.isDirectory()) {
              if (!SKIPPED.has(entry.name)) {
                pending.push(path);
                directories.push({path: relative(root, path).split(sep).join("/"), size: 0});
              }
            } else if (entry.isFile()) {
              const info = await lstat(path).catch(() => null);
              if (info) files.push({ path: relative(root, path).split(sep).join("/"), size: info.size });
            }
          }),
        );
      }),
    );
  }
  return { files: sort(files), folders: sort(directories), truncated: false };
}

function sort(files: Scan["files"]) {
  return files.sort((a, b) => b.size - a.size || a.path.localeCompare(b.path));
}

const scans = new Map<string, { at: number; result: Promise<Scan> }>();

export async function listFiles(root: string, query: string, refresh: boolean, folders = false) {
  for (const [key, value] of scans) if (Date.now() - value.at > CACHE_MS) scans.delete(key);
  let cached = scans.get(root);
  if (!cached || refresh) {
    cached = { at: Date.now(), result: scan(root) };
    scans.set(root, cached);
  }
  const result = await cached.result;
  const {truncated} = result;
  const files = folders ? result.folders : result.files;
  const terms = query.normalize("NFKC").toLowerCase().split(/\s+/).filter(Boolean);
  const matches = files.filter(({ path }) => {
    const text = path.normalize("NFKC").toLowerCase();
    return terms.every((term) => text.includes(term));
  });
  return { files: matches.slice(0, SHOWN), total: matches.length, truncated };
}
