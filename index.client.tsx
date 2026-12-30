import { Platform } from "react-native";
import { DownloadCard, DownloadContext } from "./client/download-card";
import type { PluginTheme } from "@getpaseo/plugin";
import { Downloads } from "./client/queue";
import { nativeSink } from "./client/native";
import { bindExplorer, webSink } from "./client/web";
import { archiveRpc, readRpc, sizeRpc } from "./shared/rpc";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { FilePanel } from "./client/file-panel";
import { FilesPanel } from "./client/files-panel";
import { messages } from "./client/messages";

// Binary formats only. Claiming a text format would make Paseo ask how to open it.
const extensions = [
  ..."zip gz tgz bz2 tbz2 xz txz zst 7z rar tar lz4".split(" "),
  ..."bam bai cram crai bcf bw bigwig bb bigbed 2bit sra".split(" "),
  ..."h5 hdf5 h5ad h5mu loom rds rda rdata npy npz pkl parquet feather arrow".split(" "),
  ..."safetensors ckpt pt pth onnx gguf db sqlite sqlite3".split(" "),
  ..."czi nd2 lif oib oif ims".split(" "),
  ..."iso dmg exe msi apk img".split(" "),
];

export default function contribute(client: PluginClientContext) {
  const queue = new Downloads(
    ({name, workspaceId, path}, deferred) => {
      const safe = name.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").replace(/^\.+$/, "_") || "download";
      return Platform.OS === "web" ? webSink(safe, JSON.stringify([workspaceId, path]), deferred) : nativeSink(safe);
    },
    ({workspaceId, path, folder}) => {
      if (!folder) return (offset, version) => client.rpc(readRpc, {workspaceId, path, offset, version});
      const source = {workspaceId, path};
      let id: string | undefined;
      let ready = false, closed = false;
      const release = () => {
        if (id) void client.rpc(archiveRpc, {...source, id, cancel: true}).catch(() => {});
      };
      return Object.assign(async (offset: number, version: string | null) => {
        while (!ready && !closed) {
          const state = await client.rpc(archiveRpc, {...source, id});
          if (state.error) return {error: state.error};
          id = state.id;
          if (closed) { release(); break; }
          ready = state.ready;
          if (!ready) await new Promise(resolve => setTimeout(resolve, 350));
        }
        if (closed) return {error: "zipExpired" as const};
        return client.rpc(readRpc, {...source, archive: id, offset, version});
      }, {dispose() { closed = true; release(); }});
    },
    Platform.OS === "web" ? 2 : 1,
  );
  client.addFilePanel({
    id: "file",
    title: messages.message("title"),
    icon: "Download",
    files: { extensions },
    Component: props => <DownloadContext.Provider value={queue}><FilePanel {...props} /></DownloadContext.Provider>,
  });
  client.addWorkspacePanel({
    id: "files",
    title: messages.message("title"),
    icon: "Download",
    locations: ["workspace", "explorer"],
    Component: props => <DownloadContext.Provider value={queue}><FilesPanel {...props} /></DownloadContext.Provider>,
  });
  client.addCommandCenterItem({
    id: "open-files",
    title: messages.message("title"),
    icon: "Download",
    keywords: ["download", "large", "file", "save", "ダウンロード", "保存", "大容量"],
    context: "workspace",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open({ panelId: "files" });
    },
  });
  let stopped = false;
  let unbind = () => {};
  let unregister = () => {};
  // Resolve this installation's host once, before listening on the shared window.
  void client.paseo.hosts.list().then(({self}) => {
    if (stopped) return;
    // Share the existing queue and its workspace checks with embedded file panels.
    const key = Symbol.for("paseo-large-download.embed");
    const registry = globalThis as unknown as Record<symbol, Set<unknown>>;
    const entries = registry[key] ??= new Set();
    const entry = {
      hostId: self.serverId,
      // Lets an embedding plugin start a transfer and follow it without showing the card.
      queue,
      size: async (workspaceId: string, path: string) => (await client.rpc(sizeRpc, {workspaceId, path})).size,
      Card: (props: {theme: PluginTheme; workspaceId: string; path: string; name: string; size: number}) =>
        <DownloadContext.Provider value={queue}><DownloadCard {...props} /></DownloadContext.Provider>,
    };
    entries.add(entry);
    unregister = () => { entries.delete(entry); };
    if (Platform.OS !== "web") return;
    unbind = bindExplorer(
      self.serverId,
      async (workspaceId, path) => {
        const { size } = await client.rpc(sizeRpc, { workspaceId, path });
        return size;
      },
      file => {
        client.workspaceLayout(file.workspaceId).open({ panelId: "files" });
        queue.start(file);
      },
    );
  }).catch(() => { /* Manual panels remain available on older hosts. */ });
  return () => { stopped = true; unregister(); unbind(); queue.dispose(); };
}
