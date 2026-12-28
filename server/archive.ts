import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { lstat, mkdtemp, open, readdir, realpath, rm, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import yazl from "./vendor/yazl.cjs";
import { identity, readChunk } from "./downloads.ts";
import { DownloadError } from "./errors.ts";
import type { ErrorCode } from "../shared/rpc.ts";

function inside(root: string, path: string) {
  const rel = relative(root, path);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) throw new DownloadError("outsideWorkspace");
}

function segment(name: string) {
  if (!name || name === "." || name === ".." || /[\\/:\x00]/.test(name) || name.includes("\ufffd")) {
    throw new DownloadError("zipFailed");
  }
  return name;
}

// yazl serializes extended timestamps as unsigned seconds.
function zipTime(value: Date) {
  return value.getTime() >= 0 ? value : new Date(0);
}

const margin = 16 * 1024 * 1024;
async function checkSpace(dir: string, required: number) {
  const stats = await statfs(dir);
  if (stats.blocks > 0 && stats.bavail * stats.bsize < required + margin) {
    throw new DownloadError("zipSpace");
  }
}

export async function buildZip(root: string, path: string, destination: string, signal: AbortSignal) {
  root = await realpath(root);
  if (!path || isAbsolute(path) || path.split(/[\\/]/).some(s => !s || s === "." || s === "..")) {
    throw new DownloadError("outsideWorkspace");
  }
  const folder = resolve(root, path);
  inside(root, folder);
  const base = await realpath(folder);
  inside(root, base);
  if (!relative(root, base) || !(await lstat(folder)).isDirectory()) throw new DownloadError("zipFailed");
  const temp = await realpath(resolve(destination, ".."));
  const outputPath = relative(base, resolve(temp, basename(destination)));
  if (!isAbsolute(outputPath) && !outputPath.startsWith(".." + sep)) throw new DownloadError("zipFailed");
  const zip = new yazl.ZipFile();
  const hash = createHash("sha256");
  const output = zip.outputStream;
  zip.on("error", (err: Error) => output.destroy(err));
  output.on("data", (data: Buffer) => hash.update(data));
  // Emit all directories before asynchronous file streams. A long queue of
  // directories behind a stream would recurse through yazl’s synchronous pump.
  const directories: (() => void)[] = [];
  const entries: (() => void)[] = [];
  let required = 128;
  const control = new AbortController();
  const stop = () => control.abort();
  signal.addEventListener("abort", stop, {once: true});
  if (signal.aborted) stop();
  let done: Promise<void> | undefined;
  let count = 0;
  async function visit(dir: string, prefix: string) {
    if (control.signal.aborted) throw new DownloadError("zipFailed");
    inside(base, await realpath(dir));
    const before = await lstat(dir, {bigint: true});
    if (!before.isDirectory()) throw new DownloadError("changed");
    required += 256 + 2 * Buffer.byteLength(prefix);
    directories.push(() => zip.addEmptyDirectory(prefix, {mtime: zipTime(before.mtime)}));
    for (const entry of (await readdir(dir, {withFileTypes: true})).sort((a,b) => a.name < b.name ? -1 : 1)) {
      if (control.signal.aborted) throw new DownloadError("zipFailed");
      if (++count > 200000) throw new DownloadError("zipFailed");
      if (entry.isSymbolicLink()) continue;
      const file = join(dir, entry.name);
      const name = prefix + "/" + segment(entry.name);
      if (entry.isDirectory()) {
        await visit(file, name);
      } else if (entry.isFile()) {
        const info = await lstat(file, {bigint: true});
        if (!info.isFile()) throw new DownloadError("changed");
        async function* bytes() {
          if (control.signal.aborted) throw new DownloadError("zipFailed");
          const target = await realpath(file);
          inside(base, target);
          const handle = await open(target, "r");
          async function verify() {
            const s = await handle.stat({bigint: true});
            if (!s.isFile() || s.dev !== info.dev || s.ino !== info.ino || s.size !== info.size ||
                s.mtimeNs !== info.mtimeNs || s.ctimeNs !== info.ctimeNs) throw new DownloadError("changed");
          }
          try {
            await verify();
            const stream = handle.createReadStream({autoClose: false, signal: control.signal});
            for await (const chunk of stream) yield chunk;
            await verify();
          } finally {
            await handle.close();
          }
        }
        required += Number(info.size) + 256 + 2 * Buffer.byteLength(name);
        entries.push(() => zip.addReadStreamLazy(name, {size: Number(info.size), mtime: zipTime(info.mtime), compress: false}, cb => {
          const input = Readable.from(bytes(), {objectMode: false, signal: control.signal});
          input.on("error", err => zip.emit("error", err));
          cb(null, input);
        }));
      }
    }
    const after = await lstat(dir, {bigint: true});
    if (before.mtimeNs !== after.mtimeNs || before.ino !== after.ino) throw new DownloadError("changed");
  }
  try {
    await visit(base, segment(basename(folder)));
    await checkSpace(temp, required);
    if (control.signal.aborted) throw new DownloadError("zipFailed");
    // Another transfer may consume the same free space after the initial check.
    let budget = margin / 2;
    const guard = new Transform({
      transform(chunk, _encoding, next) {
        budget -= chunk.length;
        if (budget > 0) return next(null, chunk);
        budget = margin / 2;
        void checkSpace(temp, chunk.length).then(() => next(null, chunk), next);
      },
    });
    const writer = createWriteStream(destination, {flags: "wx", mode: 0o600});
    done = pipeline(output, guard, writer, {signal: control.signal});
    void done.catch(stop);
    for (const add of directories) add();
    directories.length = 0;
    for (const add of entries) add();
    entries.length = 0;
    zip.end();
    await done;
    return hash.digest("hex");
  } catch (error) {
    stop();
    await done?.catch(() => {});
    throw error;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

type Job = {
  workspace: string; path: string; dir: string; until: number; control: AbortController;
  diskVersion?: string; ready?: string; error?: ErrorCode; task?: Promise<void>;
};

export class Archives {
  private jobs = new Map<string, Job>();
  private timer = setInterval(() => {
    for (const [id, job] of this.jobs) if (job.until < Date.now()) void this.drop(id);
  }, 60000);
  private closed = false;
  constructor() { this.timer.unref(); }

  private async drop(id: string) {
    const job = this.jobs.get(id);
    if (!job) return;
    this.jobs.delete(id);
    job.control.abort();
    await job.task;
    await rm(job.dir, {recursive: true, force: true, maxRetries: 4}).catch(() => {});
  }

  async start(root: string, workspace: string, path: string) {
    if (this.closed || this.jobs.size >= 8) throw new DownloadError("zipFailed");
    const id = randomUUID();
    const dir = await mkdtemp(join(tmpdir(), "paseo-zip-"));
    const job: Job = {workspace, path, dir, until: Date.now() + 120000, control: new AbortController()};
    this.jobs.set(id, job);
    if (this.closed || this.jobs.size > 8) {
      await this.drop(id);
      throw new DownloadError("zipFailed");
    }
    job.task = buildZip(root, path, join(dir, "archive.zip"), job.control.signal)
      .then(async digest => {
        job.diskVersion = identity(await lstat(join(dir, "archive.zip"), {bigint: true}));
        job.ready = digest;
      })
      .catch(error => { job.error = error instanceof DownloadError ? error.code : "zipFailed"; });
    return id;
  }

  private get(id: string, workspace: string, path: string) {
    const job = this.jobs.get(id);
    if (!job || job.workspace !== workspace || job.path !== path) throw new DownloadError("zipExpired");
    job.until = Date.now() + (job.ready ? 1800000 : 120000);
    return job;
  }

  async status(id: string, workspace: string, path: string, cancel = false) {
    const job = this.get(id, workspace, path);
    if (cancel || job.error) await this.drop(id);
    return {id, ready: !!job.ready, error: job.error};
  }

  async read(id: string, workspace: string, path: string, offset: number, expected: string | null) {
    const job = this.get(id, workspace, path);
    if (!job.ready || !job.diskVersion || (offset !== 0 || expected !== null) && expected !== job.ready) throw new DownloadError("changed");
    const data = await readChunk(job.dir, "archive.zip", offset, job.diskVersion);
    return {...data, version: job.ready};
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    await Promise.all([...this.jobs.keys()].map(id => this.drop(id)));
  }
}
