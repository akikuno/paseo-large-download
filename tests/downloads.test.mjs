import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createReader, readChunk } from "../server/downloads.ts";
import { Transfer } from "../client/transfer.ts";
import { listFiles, resolveFile } from "../server/files.ts";

let root;
before(async () => { root = await mkdtemp(join(tmpdir(), "large-download-")); });
after(async () => { await rm(root, { recursive: true, force: true }); });

test("only files inside the workspace are allowed", async () => {
  const inner = join(root, "workspace");
  const outer = join(root, "secret");
  await mkdir(join(inner, "node_modules"), { recursive: true });
  await mkdir(outer);
  await writeFile(join(outer, "key"), "x");
  await writeFile(join(inner, "small.txt"), "x");
  await writeFile(join(inner, "Large.bin"), "xxxx");
  await writeFile(join(inner, "node_modules", "skip.bin"), "xxxxxx");
  await symlink(outer, join(inner, "out"), "junction");
  assert.ok(await resolveFile(inner, join(inner, "small.txt")));
  await assert.rejects(resolveFile(inner, "../secret/key"), { code: "outsideWorkspace" });
  await assert.rejects(resolveFile(inner, "out/key"), { code: "outsideWorkspace" });
  await assert.rejects(resolveFile(inner, "node_modules"), { code: "notAFile" });
  await assert.rejects(resolveFile(inner, "none"), { code: "fileMissing" });
  const all = await listFiles(inner, "", true);
  assert.deepEqual(all.files.map((f) => f.path), ["Large.bin", "small.txt"]);
  assert.equal((await listFiles(inner, "large", false)).total, 1);
});

import { randomBytes, createHash } from "node:crypto";

for (const size of [0, 1, 2, 3, 70 * 1024 * 1024 + 1]) {
  test("exact transfer with pause and RPC interruption, bytes " + size, async () => {
    const bytes = randomBytes(size);
    await writeFile(join(root, "transfer"), bytes);
    const hash = createHash("sha256");
    const job = new Transfer();
    let paused = false, dropped = false, closed = false;
    let last, written = 0;
    await job.run(async () => ({
      async write(part) {
        hash.update(part);
        written += part.length;
        if (!paused) job.pause();
      },
      async finish() { closed = true; },
      async abort() { closed = false; },
    }), async (offset, version) => {
      assert.ok(offset >= written);
      if (offset && !dropped) { dropped = true; throw Error("offline"); }
      return readChunk(root, "transfer", offset, version);
    }, ({phase}) => {
      last = phase;
      if (phase === "paused") paused = true;
      if (phase === "paused" || phase === "offline") queueMicrotask(() => job.resume());
    }, size);
    assert.equal(written, size);
    assert.equal(last, "done");
    assert.equal(closed, true);
    if (size > 1024 * 1024) assert.ok(paused && dropped);
    assert.equal(hash.digest("hex"), createHash("sha256").update(bytes).digest("hex"));
  });
}
test("rejects changed source and invalid offsets", async () => {
  const path = join(root, "version");
  await writeFile(path, "abcd");
  const {version} = await readChunk(root, path, 0, null);
  for (const offset of [-1, 0.5, 5]) await assert.rejects(readChunk(root, path, offset, version), { code: "changed" });
  await writeFile(path, "abcdef");
  await assert.rejects(readChunk(root, path, 1, version), { code: "changed" });
});
for (const mode of ["cancel", "disk full", "changed"]) {
  test("discards unfinished destination on " + mode, async () => {
    const job = new Transfer();
    const calls = [];
    await job.run(async () => ({
      async write() {
        if (mode === "cancel") job.cancel();
        else throw Error(mode);
      },
      async finish() { calls.push("finish"); },
      async abort() { calls.push("abort"); },
    }), async () => mode === "changed" ? {error: mode} : {data:"YQ==", size:1, version:"1"},
    () => {}, 1);
    assert.deepEqual(calls, ["abort"]);
  });
}

for (const failure of ["openFailed", "writeFailed", "dataFailed", "saveFailed"]) {
  test("reports the failing stage: " + failure, async () => {
    let last;
    const fail = stage => { if (stage === failure) throw Error("test"); };
    await new Transfer().run(async () => {
      fail("openFailed");
      return {
        async write() { fail("writeFailed"); },
        async finish() { fail("saveFailed"); },
        async abort() {},
      };
    }, async () => ({ data: failure === "dataFailed" ? "" : "YQ==", size: 1, version: "v" }),
    ({phase}) => { last = phase; }, 1);
    assert.equal(last, failure);
  });
}

test("bounded parallel reads commit in order and retry a failed speculative read", async () => {
  const job = new Transfer();
  const writes = [], completed = [];
  let active = 0, peak = 0, retries = 0, offline = 0;
  await job.run(async () => ({
    async write(part) { writes.push(...part); },
    async finish() {},
    async abort() {},
  }), async (offset, version) => {
    active++;
    peak = Math.max(active, peak);
    await new Promise(resolve => setTimeout(resolve, offset === 1 ? 20 : 1));
    active--;
    if (offset === 3 && !retries++) throw Error("lost");
    completed.push(offset);
    return {version: "same", size: 12, data: Buffer.from([offset]).toString("base64")};
  }, ({phase}) => {
    if (phase === "offline") {
      offline++;
      queueMicrotask(() => job.resume());
    }
  }, 12);
  assert.equal(offline, 1);
  assert.equal(peak, 4);
  assert.ok(completed.indexOf(2) < completed.indexOf(1));
  assert.deepEqual(writes, Array.from({length:12}, (_, i) => i));
});

test("a restored prefix is skipped after verifying the first block", async () => {
  const offsets = [], writes = [];
  await new Transfer().run(async () => ({
    async restore(version, size, block) {
      assert.deepEqual([version, size, block], ["verified", 5, 1]);
      return 3;
    },
    async write(data) { writes.push(...data); },
    async abort() { writes.push(-1); },
    async finish() { writes.push(5); },
  }), async offset => {
    offsets.push(offset);
    return {version:"verified", size:5, data:Buffer.from([offset]).toString("base64")};
  }, () => {}, 5);
  assert.deepEqual(offsets, [0,3,4]);
  assert.deepEqual(writes, [3,4,5]);
});

for (const action of ["detach", "cancel"]) {
  test(action + " retains only unintentional interruptions", async () => {
    const job = new Transfer();
    let retained;
    await job.run(async () => ({
      async write() { job[action](); },
      async abort(keep) { retained = keep; },
      async finish() { throw Error("should not finish"); },
    }), async () => ({version:"v", size:4, data:"YQ=="}), () => {}, 4);
    assert.equal(retained, action === "detach");
  });
}

test("workspace cache is scoped to the workspace, path and revision and expires", async () => {
  const name = "cache-test.bin";
  await writeFile(join(root, name), Buffer.alloc(4 * 1024 * 1024));
  let time = 0, calls = 0;
  const read = createReader(() => time);
  const lookup = async () => { calls++; return root; };
  const {version} = await read(lookup,"one",name,0,null);
  await read(lookup,"one",name,1,version);
  assert.equal(calls,1);
  const denied = async () => { throw Error("denied"); };
  await assert.rejects(read(denied,"two",name,1,version),/denied/);
  await assert.rejects(read(denied,"one","different",1,version),/denied/);
  await assert.rejects(read(denied,"one",name,1,"wrong"),/denied/);
  await assert.rejects(read(denied,"one",name,0,null),/denied/);
  time = 5001;
  await assert.rejects(read(denied,"one",name,1,version),/denied/);
  await read(lookup,"one",name,1,version);
  assert.equal(calls,2);
  await writeFile(join(root,name),"updated");
  await assert.rejects(read(lookup,"one",name,2,version),{code:"changed"});
});

test("384 KiB checkpoint continues correctly inside a 768 KiB response", async () => {
  const old = 384 * 1024;
  const bytes = randomBytes(old * 8 + 1);
  const parts = [bytes.subarray(0,old*5)];
  const offsets = [];
  let last;
  await new Transfer().run(async () => ({
    async restore() { return old*5; },
    async write(data) { parts.push(data); },
    async abort() {},
    async finish() {},
  }), async offset => {
    offsets.push(offset);
    return {version:"same",size:bytes.length,data:bytes.subarray(offset,offset+old*2).toString("base64")};
  }, ({phase})=>{last=phase;},bytes.length);
  assert.equal(last,"done");
  assert.deepEqual(offsets,[0,old*5,old*7]);
  assert.deepEqual(Buffer.concat(parts),bytes);
});

test("resume synchronously from offline status does not miss the wakeup", {timeout: 2000}, async () => {
  const job = new Transfer();
  let fail = true;
  const phases = [];
  await job.run(async () => ({
    async write() {}, async finish() {}, async abort() {},
  }), async () => {
    if (fail) { fail=false; throw Error("offline"); }
    return {version:"v",size:1,data:"YQ=="};
  }, ({phase}) => {
    phases.push(phase);
    if (phase==="offline") job.resume();
  },1);
  assert.equal(phases.at(-1),"done");
});
