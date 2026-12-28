import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, symlink, rm, utimes, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { Transfer } from "../client/transfer.ts";
import { Archives, buildZip } from "../server/archive.ts";
import { listFiles } from "../server/files.ts";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "ld-test-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  await mkdir(join(root, "原稿", "図", "空"), {recursive: true});
  await writeFile(join(root, "原稿", "図", "1.txt"), "abc");
  await writeFile(join(root, "原稿", ".hidden"), "");
  await mkdir(join(root, "private"));
  await writeFile(join(root, "private", "excluded"), "secret");
  return root;
}

test("folder ZIP retains the root, nested UTF-8 names and empty directories, skips junctions", async t => {
  const root = await fixture(t);
  await symlink(join(root, "private"), join(root, "原稿", "link"), "junction");
  const output = join(root, "test.zip");
  const version = await buildZip(root, "原稿", output, new AbortController().signal);
  const zip = await readFile(output);
  assert.equal(version, createHash("sha256").update(zip).digest("hex"));
  const names = [];
  const end = zip.length - 22;
  let pos = zip.readUInt32LE(end + 16);
  while (pos < end) {
    assert.equal(zip.readUInt32LE(pos), 0x02014b50);
    const len = zip.readUInt16LE(pos + 28);
    names.push(zip.toString("utf8", pos + 46, pos + 46 + len));
    pos += 46 + len + zip.readUInt16LE(pos + 30) + zip.readUInt16LE(pos + 32);
  }
  assert.deepEqual(names.sort(), ["原稿/", "原稿/.hidden", "原稿/図/", "原稿/図/1.txt", "原稿/図/空/"]);
  const result = await listFiles(root, "図", false, true);
  assert.deepEqual(result.files.map(item => item.path), ["原稿/図", "原稿/図/空"]);
});

test("rejects traversal, ordinary files, output within source and cancellation", async t => {
  const root = await fixture(t);
  for (const path of ["", ".", "../", root, "原稿/.hidden"]) {
    await assert.rejects(buildZip(root, path, join(root, "bad.zip"), new AbortController().signal));
  }
  await assert.rejects(buildZip(root, "原稿", join(root, "原稿", "bad.zip"), new AbortController().signal));
  await assert.rejects(buildZip(root, "原稿", join(root, "canceled.zip"), AbortSignal.abort()));
});

test("temporary ZIP reads are tied to workspace, path, content and lifetime", async t => {
  const root = await fixture(t);
  const jobs = new Archives();
  try {
    const id = await jobs.start(root, "ws", "原稿");
    await assert.rejects(jobs.status(id, "other", "原稿"), {code:"zipExpired"});
    await assert.rejects(jobs.status(id, "ws", "private"), {code:"zipExpired"});
    for (let i = 0; i < 200; i++) {
      const state = await jobs.status(id, "ws", "原稿");
      assert.equal(state.error, undefined);
      if (state.ready) break;
      await wait(10);
    }
    const data = await jobs.read(id, "ws", "原稿", 0, null);
    assert.equal(createHash("sha256").update(Buffer.from(data.data, "base64")).digest("hex"), data.version);
    await assert.rejects(jobs.read(id, "ws", "原稿", 0, "wrong"), {code:"changed"});
    await jobs.status(id, "ws", "原稿", true);
    await assert.rejects(jobs.read(id, "ws", "原稿", 0, null), {code:"zipExpired"});
  } finally { await jobs.close(); }
});

test("pre-1970 timestamps on files and directories do not break ZIP finalization", async t => {
  const root = await fixture(t);
  const old = new Date("1969-01-01T00:00:00Z");
  for (const path of ["原稿/図/1.txt", "原稿/図"]) await utimes(join(root, path), old, old);
  // Windows can wrap negative timestamps before they reach Node.
  const original = fs.lstat;
  const mock = t.mock.method(fs, "lstat", async (...args) => {
    const info = await original(...args);
    Object.defineProperty(info, "mtime", { value: old });
    return info;
  });
  syncBuiltinESMExports();
  const out = join(root, "old.zip");
  try {
    await buildZip(root, "原稿", out, new AbortController().signal);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok((await stat(out)).size > 0);
});

test("an expired ZIP retains checkpoints for content-verified retry", async () => {
  let kept, phase;
  await new Transfer().run(async () => ({ abort: async keep => { kept = keep; } }),
    async () => ({error:"zipExpired"}), p => { phase = p.phase; }, 0);
  assert.equal(kept, true);
  assert.equal(phase, "zipExpired");
});

test("insufficient temporary storage is rejected before creating the ZIP", async t => {
  const root = await fixture(t);
  const out = join(root, "no-space.zip");
  const mock = t.mock.method(fs, "statfs", async () => ({blocks: 100, bavail: 1, bsize: 4096}));
  syncBuiltinESMExports();
  try {
    await assert.rejects(buildZip(root, "原稿", out, new AbortController().signal), {code:"zipSpace"});
    await assert.rejects(stat(out), {code:"ENOENT"});
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});
