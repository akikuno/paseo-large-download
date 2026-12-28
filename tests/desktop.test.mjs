import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const source = readFileSync(new URL("../client/web.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
});

function load(host) {
  const exports = {};
  runInNewContext(outputText, {
    exports,
    require(name) {
      assert.equal(name, "react-native");
      return { Platform: { OS: "web" } };
    },
    Blob, ...host,
  });
  return exports;
}

for (const [os, environment] of [
  ["Windows", { location: { protocol: "paseo:" }, navigator: { userAgent: "Windows NT 10.0" } }],
  ["macOS", { paseoDesktop: {}, navigator: { userAgent: "Macintosh; Intel Mac OS X" } }],
  ["Linux", { navigator: { userAgent: "X11; Linux x86_64 Paseo/0.22.4 Electron/44.2.0" } }],
]) {
  test(os + " desktop hands off the complete file without a pre-transfer picker", async () => {
    const events = [];
    let saved, cleanup;
    const link = { click() { events.push("click"); }, remove() { events.push("remove"); } };
    const api = load({
      ...environment,
      showSaveFilePicker() { assert.fail("desktop must skip picker"); },
      document: {
        createElement(tag) { assert.equal(tag, "a"); return link; },
        body: { appendChild(node) { assert.equal(node, link); events.push("append"); } },
      },
      URL: {
        createObjectURL(blob) { saved = blob; return "blob:test"; },
        revokeObjectURL(url) { assert.equal(url, "blob:test"); events.push("release"); },
      },
      setTimeout(fn) { cleanup = fn; },
    });
    const sink = await api.webSink("検証用_10月分.zip");
    await sink.write(Uint8Array.of(1, 2));
    await sink.write(Uint8Array.of(0, 255));
    assert.deepEqual(events, []);
    await sink.finish();
    assert.equal(link.download, "検証用_10月分.zip");
    assert.deepEqual([...new Uint8Array(await saved.arrayBuffer())], [1, 2, 0, 255]);
    assert.deepEqual(events, ["append", "click", "remove"]);
    cleanup();
    assert.equal(events.at(-1), "release");
  });
}

test("ordinary browsers retain direct writes", async () => {
  const events = [];
  const api = load({
    document: {},
    async showSaveFilePicker({ suggestedName }) {
      events.push(suggestedName);
      return { async createWritable() {
        return { write(data) { events.push(...data); }, close() { events.push("closed"); } };
      } };
    },
  });
  const sink = await api.webSink("test.zip");
  await sink.write(Uint8Array.of(10));
  await sink.finish();
  assert.deepEqual(events, ["test.zip", 10, "closed"]);
});

test("recycled rows with the same basename cannot start the previous file", async () => {
  const handlers = {}, started = [];
  let path = "first/same.zip";
  const api = load({
    document: {
      addEventListener(type, fn) { handlers[type] = fn; },
      removeEventListener(type) { delete handlers[type]; },
    },
    DataTransfer: class {
      getData() {
        return JSON.stringify({ version: 1, serverId: "host", workspaceId: "w",
          attachment: { kind: "workspace_file", path } });
      }
    },
    DragEvent: class {},
    KeyboardEvent: class {},
  });
  const row = {
    dataset: {testid: "file-explorer-row-1"}, isConnected: true,
    textContent: "same.zip", closest(){ return row; },
    querySelector(){ return row; }, dispatchEvent(){},
  };
  const event = { isTrusted: true, target: row, preventDefault(){}, stopImmediatePropagation(){} };
  const stop = api.bindExplorer("host", async () => 70 * 1024 * 1024, f => started.push(f.path));
  handlers.contextmenu(event);
  path = "other/same.zip";
  handlers.click(event);
  assert.deepEqual(started, []);
  handlers.contextmenu(event);
  handlers.click(event);
  assert.deepEqual(started, [path]);
  stop();
  assert.deepEqual(handlers, {});
});

test("folder menu rechecks the parent chain and rejects a recycled path", () => {
  const events = {}, actions = {}, started = [];
  let parent = "first";
  const action = {
    dataset: {}, isConnected: true, style: {},
    querySelector: selector => selector === '[dir="auto"]' ? {} : null,
    addEventListener(type, fn) { actions[type] = fn; },
    remove() {},
  };
  const template = { cloneNode: () => action, after() {}, dispatchEvent() {} };
  const api = load({
    document: {
      addEventListener(type, fn) { events[type] = fn; },
      removeEventListener(type) { delete events[type]; },
      querySelector: () => ({querySelector: () => template}),
    },
    location: {pathname: "/h/host/workspace/w"},
    setTimeout(fn) { fn(); },
    DataTransfer: class {}, DragEvent: class {}, KeyboardEvent: class {},
  });
  const rows = [0,1].map(i => ({
    dataset: {testid: "file-explorer-row-" + i}, isConnected: true,
    closest(s) {
      if (s.includes("tree-scroll")) return tree;
      if (s.includes("deck-entry")) return null;
      return this;
    },
    querySelectorAll: () => ({length:i}),
    querySelector(s) {
      if (s === '[draggable="true"]') return null;
      if (s.includes("-name")) return {textContent:i ? "same" : parent};
      return {};
    },
  }));
  const tree = {querySelector: s => rows.find(row => s.includes(row.dataset.testid))};
  const event = {isTrusted:true, target:rows[1], preventDefault(){}, stopImmediatePropagation(){}};
  const stop = api.bindExplorer("host", async () => null, f => started.push([f.path, f.name, f.folder]));
  events.contextmenu(event);
  parent = "other";
  actions.click(event);
  assert.deepEqual(started, []);
  events.contextmenu(event);
  actions.click(event);
  assert.deepEqual(started, [["other/same", "same.zip", true]]);
  stop();
});
