import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { Downloads } from "../client/queue.ts";

function file(path, workspaceId = "w") {
  return {path, workspaceId, name:path.split("/").pop(), size:1};
}
function fixture() {
  const releases = new Map(), results = [], aborted = [];
  const queue = new Downloads(async row => ({
    async write(bytes) { results.push([row.path, bytes[0]]); },
    async finish() {},
    async abort() { aborted.push(row.path); },
  }), row => async () => new Promise(resolve => {
    releases.set(row.path, value => resolve({size:1, version:"v", data:Buffer.from([value]).toString("base64")}));
  }));
  return {queue, releases, results, aborted};
}

test("two slots, correct duplicate handling, same filename in different folders, UI unmount", async () => {
  const {queue, releases, results} = fixture();
  const unsubscribe = queue.subscribe(() => {});
  for (const path of ["a/x.zip","b/x.zip","c.zip","a/x.zip"]) queue.start(file(path));
  unsubscribe();
  await tick();
  assert.deepEqual(queue.snapshot().map(r=>r.progress.phase), ["downloading","downloading","queued"]);
  releases.get("b/x.zip")(2);
  await tick();
  assert.equal(queue.snapshot()[2].progress.phase, "downloading");
  releases.get("c.zip")(3);
  releases.get("a/x.zip")(1);
  await tick();
  assert.deepEqual(results,[["b/x.zip",2],["c.zip",3],["a/x.zip",1]]);
  assert.ok(queue.snapshot().every(r=>r.progress.phase==="done"));
});

test("cancelling one active and one queued file leaves the other transfer intact", async () => {
  const {queue, releases, results, aborted} = fixture();
  for (const path of ["a","b","c"]) queue.start(file(path));
  await tick();
  queue.remove(queue.snapshot()[2]);
  queue.remove(queue.snapshot()[0]);
  releases.get("a")(1);
  releases.get("b")(2);
  await tick();
  assert.deepEqual(aborted,["a"]);
  assert.deepEqual(results,[["b",2]]);
  assert.deepEqual(queue.snapshot().map(r=>r.path),["b"]);
  assert.equal(releases.has("c"),false);
});

test("cancel frees the slot without waiting for a stuck read",async () => {
  const {queue, releases, results, aborted} = fixture();
  for (const path of ["a","b","c"]) queue.start(file(path));
  await tick();
  queue.remove(queue.snapshot()[0]);
  await tick();
  assert.ok(releases.has("c"));
  releases.get("a")(1);
  releases.get("b")(2);
  releases.get("c")(3);
  await tick();
  assert.deepEqual(aborted,["a"]);
  assert.deepEqual(results,[["b",2],["c",3]]);
});
