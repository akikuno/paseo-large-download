import type { Sink } from "./transfer";

// The plugin loader cannot import Expo packages. Probe the host's bundled modules.
type Modules = {
  FileSystem?: {
    cacheDirectory: string;
    FileSystemFile: new (uri: string) => {
      create(options: { intermediates: boolean }): void;
      open(mode: "w"): { writeBytes(data: Uint8Array): void; close(): void };
      delete(): void;
    };
  };
  ExpoSharing?: { shareAsync(uri: string, options: { dialogTitle: string; mimeType: string }): Promise<void> };
};

export async function nativeSink(name: string): Promise<Sink> {
  const modules = (globalThis as { expo?: { modules?: Modules } }).expo?.modules;
  const fs = modules?.FileSystem;
  const share = modules?.ExpoSharing;
  if (!fs?.FileSystemFile || !fs.cacheDirectory || !share?.shareAsync) throw Error("unsupported");
  const folder = "large-download-" + Date.now() + "-" + Math.random().toString(36).slice(2);
  const uri = fs.cacheDirectory.replace(/\/?$/, "/") + folder + "/" + encodeURIComponent(name);
  const file = new fs.FileSystemFile(uri);
  file.create({ intermediates: true });
  let handle;
  try { handle = file.open("w"); } catch (error) { file.delete(); throw error; }
  const stream = handle;
  let closed = false;
  return {
    async write(data) { stream.writeBytes(data); },
    async finish() {
      stream.close();
      closed = true;
      // Android receivers may still be reading after the share sheet returns.
      await share.shareAsync(uri, { dialogTitle: name, mimeType: "application/octet-stream" });
    },
    async abort() {
      try { if (!closed) stream.close(); } finally { file.delete(); }
    },
  };
}
