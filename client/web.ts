import { Platform } from "react-native";
import type { Sink } from "./transfer";

type Writer = {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
};
type Browser = {
  paseoDesktop?: unknown;
  location?: { protocol?: string };
  navigator?: { userAgent?: string };
  showSaveFilePicker?: (options: { suggestedName: string }) => Promise<{ createWritable(): Promise<Writer> }>;
  document?: {
    body: { appendChild(element: unknown): void };
    createElement(tag: "a"): { href: string; download: string; click(): void; remove(): void };
  };
};

// Electron exposes the browser picker even where its writable handle is unusable.
// Match Paseo's own desktop download flow and let the app save the completed blob.
export function usesBrowserDownload() {
  if (Platform.OS !== "web") return false;
  const host = globalThis as Browser;
  return host.location?.protocol === "paseo:" || !!host.paseoDesktop || /Electron\//i.test(host.navigator?.userAgent ?? "") ||
    typeof host.showSaveFilePicker !== "function";
}

export async function webSink(name: string, source?: string, deferred = false): Promise<Sink> {
  const browser = globalThis as Browser;
  if (Platform.OS !== "web" || !browser.document) throw Error("unsupported");
  if (!deferred && !usesBrowserDownload() && browser.showSaveFilePicker) {
    try {
      const file = await browser.showSaveFilePicker({ suggestedName: name });
      const stream = await file.createWritable();
      return {
        write: data => stream.write(data),
        finish: () => stream.close(),
        abort: () => stream.abort(),
      };
    } catch (e) {
      if ((e as Error).name !== "SecurityError" && (e as Error).name !== "NotSupportedError") throw e;
    }
  }
  // Browsers without a save picker can still download a binary object.
  const Binary = Blob as unknown as new (parts: (Uint8Array | Blob)[], options?: { type: string }) => Blob;
  const parts: Blob[] = [];
  let cache: Awaited<ReturnType<typeof openCache>> | undefined;
  let saved = 0, position = 0, total = 0;
  async function release(keep: boolean) {
    if (!cache) return;
    if (!keep) await cache.clear().catch(() => {});
    cache.close();
    cache = undefined;
  }
  return {
    async restore(version, size, block) {
      if (!source) return 0;
      try {
        // Keep the 0.3.0 checkpoint grid when a response spans two old blocks.
        const grid = block === 768 * 1024 ? block / 2 : block;
        cache = await openCache(JSON.stringify([source, version, size, grid]));
        const entries = await cache.load();
        let offset = 0;
        for (const entry of entries) {
          if (entry.offset !== offset || !entry.data.size || entry.data.size % grid ||
              offset + entry.data.size >= size) break;
          parts.push(entry.data);
          offset += entry.data.size;
        }
        saved = parts.length;
        position = offset;
        total = size;
        return offset;
      } catch {
        parts.length = 0;
        cache?.close();
        cache = undefined;
        return 0;
      }
    },
    async write(data) {
      parts.push(new Binary([data]));
      if (cache && (saved === 0 || parts.length - saved >= 4)) {
        const batch = new Binary(parts.slice(saved));
        if (position + batch.size >= total) return;
        try {
          await cache.put(position, batch);
          position += batch.size;
          saved = parts.length;
        } catch {
          // Storage may be disabled or full. The live transfer can still finish.
          await release(false);
        }
      }
    },
    async finish() {
      const link = browser.document!.createElement("a");
      link.download = name;
      link.href = URL.createObjectURL(new Binary(parts, { type: "application/octet-stream" }));
      parts.length = 0;
      const url = link.href;
      try {
        browser.document!.body.appendChild(link);
        link.click();
        await release(false);
      } finally {
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 120000);
      }
    },
    async abort(keep = false) { parts.length = 0; await release(keep); },
  };
}

// Store complete batches only. A page reload can interrupt an in-flight transaction.
// Scope each record to one workspace, path, source revision and chunk layout.
type Entry = { offset: number; data: Blob; at: number };
type DbRequest<T> = {
  result: T;
  onsuccess?: () => void;
  onerror?: () => void;
  onupgradeneeded?: () => void;
};
type Store = {
  createIndex(name: string, field: string): void;
  index(name: string): { getAllKeys(range: unknown): DbRequest<unknown[]> };
  getAll(range: unknown): DbRequest<Entry[]>;
  put(entry: Entry, key: unknown): unknown;
  delete(key: unknown): unknown;
};
type Database = {
  createObjectStore(name: string): Store;
  transaction(name: string, mode: string): {
    objectStore(name: string): Store;
    oncomplete?: () => void;
    onabort?: () => void;
  };
  close(): void;
};
async function openCache(key: string) {
  const { indexedDB, IDBKeyRange } = globalThis as unknown as {
    indexedDB: { open(name: string, version: number): DbRequest<Database> };
    IDBKeyRange: { bound(from: unknown, to: unknown): unknown; upperBound(max: number): unknown };
  };
  const range = IDBKeyRange.bound([key, 0], [key, Number.MAX_SAFE_INTEGER]);
  const db = await new Promise<Database>((resolve, reject) => {
    const req = indexedDB.open("paseo-large-download-v1", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("parts").createIndex("age", "at");
    req.onerror = () => reject(Error("Cannot open download cache"));
    req.onsuccess = () => resolve(req.result);
  });
  function transaction(action: (store: Store) => void) {
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction("parts", "readwrite");
      tx.onabort = () => reject(Error("Cache write failed"));
      tx.oncomplete = () => resolve();
      action(tx.objectStore("parts"));
    });
  }
  return {
    async load() {
      let result: Entry[] = [];
      await transaction(store => {
        const expired = store.index("age").getAllKeys(IDBKeyRange.upperBound(Date.now() - 86400000));
        expired.onsuccess = () => {
          for (const stale of expired.result) store.delete(stale);
          const records = store.getAll(range);
          records.onsuccess = () => { result = records.result; };
        };
      });
      return result;
    },
    put: (offset: number, data: Blob) => transaction(store => {
      store.put({ offset, data, at: Date.now() }, [key, offset]);
    }),
    clear: () => transaction(store => { store.delete(range); }),
    close: () => db.close(),
  };
}

type RowElement = {
  querySelectorAll(selector: string): {length: number};
  cloneNode(deep: boolean): RowElement;
  after(element: RowElement): void;
  remove(): void;
  setAttribute(key: string, value: string): void;
  title: string;
  style: {backgroundColor: string};
  addEventListener(name: string, listener: (event: MenuEvent & {key?: string}) => void): void;
  closest(selector: string): RowElement | null;
  querySelector(selector: string): RowElement | null;
  dispatchEvent(event: unknown): boolean;
  dataset: { testid?: string };
  textContent: string | null;
  isConnected: boolean;
};
type MenuEvent = {
  target: RowElement | null;
  isTrusted: boolean;
  preventDefault(): void;
  stopImmediatePropagation(): void;
};
type Explorer = {
  location?: {pathname: string};
  document: {
    querySelector(selector: string): RowElement | null;
    addEventListener(name: string, fn: (e: MenuEvent) => void, capture: boolean): void;
    removeEventListener(name: string, fn: (e: MenuEvent) => void, capture: boolean): void;
  };
  DataTransfer: new () => { getData(type: string): string };
  DragEvent: new (type: string, options: {dataTransfer: unknown}) => unknown;
  KeyboardEvent: new (type: string, options: {key: string; bubbles: boolean}) => unknown;
};

// Paseo 0.22.4 has no menu extension point. Match its specific Explorer menu
// and ask the row's drag source for the host-scoped path. Never guess by name.
export function bindExplorer(
  hostId: string,
  inspect: (workspace: string, path: string) => Promise<number | null>,
  start: (file: import("./queue").Target) => void,
) {
  const host = globalThis as unknown as Explorer;
  if (Platform.OS !== "web" || !host.document || !host.DataTransfer || !host.DragEvent) return () => {};
  let selected: {id: string; row: RowElement; file: import("./queue").Target} | undefined;
  function target(root: RowElement) {
    const source = root.querySelector('[draggable="true"]');
    if (!source) return;
    const dataTransfer = new host.DataTransfer();
    source.dispatchEvent(new host.DragEvent("dragstart", { dataTransfer }));
    const payload = JSON.parse(dataTransfer.getData("application/x-paseo-workspace-file+json"));
    const {serverId, workspaceId, attachment} = payload;
    if (payload.version !== 1 || serverId !== hostId || typeof workspaceId !== "string" ||
        attachment?.kind !== "workspace_file" || typeof attachment.path !== "string") return;
    return {workspaceId: workspaceId as string, path: attachment.path as string};
  }
  let generation = 0;
  let added: RowElement | undefined;
  // Folders have no drag payload. Require a complete visible ancestor chain.
  function folderTarget(row: RowElement, id: string) {
    const route = host.location?.pathname.match(/^\/h\/([^/]+)\/workspace\/([^/]+)/);
    const tree = row.closest('[data-testid="file-explorer-tree-scroll"]');
    if (!tree || !route || decodeURIComponent(route[1]) !== hostId || !row.isConnected) return;
    const deck = row.closest('[data-testid^="workspace-deck-entry-"]');
    if (deck && deck.dataset.testid !== "workspace-deck-entry-" + hostId + ":" + decodeURIComponent(route[2])) return;
    const parts: string[] = [];
    let depth = row.querySelectorAll('[data-testid="tree-indent-guide"]').length;
    for (let i = Number(id.split("-").pop()); i >= 0; i--) {
      const key = "file-explorer-row-" + i;
      const item = tree.querySelector('[data-testid="' + key + '"]');
      if (!item || (!parts.length && item !== row)) return;
      const level = item.querySelectorAll('[data-testid="tree-indent-guide"]').length;
      if (level > depth) continue;
      if (level !== depth || !item.querySelector('[draggable="false"]') ||
          !item.querySelector(".lucide-chevron-down, .lucide-chevron-right")) return;
      const name = item.querySelector('[data-testid="' + key + '-name"]')?.textContent;
      if (!name || /[\\/]/.test(name) || name === "." || name === "..") return;
      parts.unshift(name);
      if (depth === 0) return {workspaceId: decodeURIComponent(route[2]), path: parts.join("/"),
        name: parts[parts.length - 1] + ".zip", size: 0, folder: true};
      depth--;
    }
  }
  function folderMenu(row: RowElement, id: string, request: number) {
    const file = folderTarget(row, id);
    if (!file) return;
    function attach(tries: number) {
      if (request !== generation || !row.isConnected || !file) return;
      const menu = host.document.querySelector('[data-testid="' + id + '-context-menu"]');
      const source = menu?.querySelector('[data-testid="' + id + '-copy-relative-path"]');
      if (!source) {
        if (tries) setTimeout(() => attach(tries - 1), 40);
        return;
      }
      const action = source.cloneNode(true);
      const label = action.querySelector('[dir="auto"]');
      if (!label) return;
      action.dataset.testid = id + "-zip-download";
      action.title = file.path;
      label.textContent = source.textContent?.includes("コピー") ? "ZIPでダウンロード" : "Download as ZIP";
      const icon = action.querySelector("svg");
      if (icon) {
        const path = icon.querySelector("path");
        if (path) {
          icon.querySelector("rect")?.remove();
          path.setAttribute("d", "M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5");
        } else icon.remove();
      }
      action.addEventListener("mouseenter", () => { action.style.backgroundColor = "rgba(128,128,128,0.2)"; });
      action.addEventListener("mouseleave", () => { action.style.backgroundColor = ""; });
      function run(e: MenuEvent & {key?: string}) {
        if (!e.isTrusted || (e.key && e.key !== "Enter" && e.key !== " ")) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (request !== generation || !action.isConnected) return;
        const current = folderTarget(row, id);
        if (!current || current.path !== file?.path || current.workspaceId !== file.workspaceId) return;
        generation++;
        source?.dispatchEvent(new host.KeyboardEvent("keydown", {key: "Escape", bubbles: true}));
        start(current);
      }
      action.addEventListener("click", run);
      action.addEventListener("keydown", run);
      source.after(action);
      added = action;
    }
    setTimeout(() => attach(15), 30);
  }
  function context(event: MenuEvent) {
    selected = undefined;
    added?.remove();
    added = undefined;
    const request = ++generation;
    if (!event.isTrusted) return;
    const row = event.target?.closest?.('[data-testid^="file-explorer-row-"],[data-testid^="file-filter-row-"]');
    const id = row?.dataset.testid?.replace(/-name$/, "");
    if (!id || !/^file-(explorer|filter)-row-\d+$/.test(id)) return;
    const root = row?.closest('[data-testid="' + id + '"]');
    if (!root) return;
    try {
      const hit = target(root);
      if (!hit) {
        if (id.startsWith("file-explorer-row-")) folderMenu(root, id, request);
        return;
      }
      const {workspaceId, path} = hit;
      const name = path.split("/").pop();
      if (!name || root.querySelector('[data-testid="' + id + '-name"]')?.textContent !== name) return;
      // On a slow link, the menu may be clicked before stat returns.
      selected = {id, row: root, file: {workspaceId, path, name, size: 0}};
      void inspect(workspaceId, path).then(size => {
        if (generation !== request || !selected) return;
        if (size === null || size <= 64 * 1024 * 1024) selected = undefined;
        else selected.file.size = size;
      }).catch(() => { if (generation === request) selected = undefined; });
    } catch { /* Leave unrecognized rows to the built-in command. */ }
  }
  function click(event: MenuEvent) {
    const item = selected;
    if (!event.isTrusted || !item) return;
    const menu = event.target?.closest?.('[data-testid="' + item.id + '-download"]');
    if (!menu || !item.row.isConnected || !menu.closest('[data-testid="' + item.id + '-context-menu"]')) return;
    // A virtualized Explorer can recycle the same row index before the click.
    if (item.row.querySelector('[data-testid="' + item.id + '-name"]')?.textContent !== item.file.name) return;
    selected = undefined;
    try {
      const current = target(item.row);
      if (current?.workspaceId !== item.file.workspaceId || current.path !== item.file.path) return;
      start(item.file);
    } catch { return; }
    event.preventDefault();
    event.stopImmediatePropagation();
    menu.dispatchEvent(new host.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  }
  host.document.addEventListener("contextmenu", context, true);
  host.document.addEventListener("click", click, true);
  return () => {
    generation++;
    selected = undefined;
    added?.remove();
    host.document.removeEventListener("contextmenu", context, true);
    host.document.removeEventListener("click", click, true);
  };
}
