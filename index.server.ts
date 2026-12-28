import { Archives } from "./server/archive.ts";
import { stat } from "node:fs/promises";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createReader } from "./server/downloads.ts";
import { DownloadError } from "./server/errors.ts";
import { listFiles, resolveFile, workspaceRoot } from "./server/files.ts";
import { archiveRpc, filesRpc, readRpc, sizeRpc } from "./shared/rpc.ts";

export default function contribute(server: PluginServerContext) {
  const read = createReader();
  const archives = new Archives();
  server.handle(archiveRpc, async ({workspaceId, path, id, cancel}, {paseo}) => {
    try {
      if (id) return await archives.status(id, workspaceId, path, cancel);
      if (cancel) throw new DownloadError("zipExpired");
      return {id: await archives.start(await workspaceRoot(paseo, workspaceId), workspaceId, path), ready: false};
    } catch (error) {
      return {id: "", ready: false, error: error instanceof DownloadError ? error.code : "zipFailed" as const};
    }
  });
  server.handle(sizeRpc, async ({workspaceId, path}, {paseo}) => {
    const file = await resolveFile(await workspaceRoot(paseo, workspaceId), path);
    return { size: (await stat(file)).size };
  });
  server.handle(readRpc, async ({ workspaceId, path, offset, version, archive }, { paseo }) => {
    try {
      if (archive) return await archives.read(archive, workspaceId, path, offset, version);
      return await read(() => workspaceRoot(paseo, workspaceId), workspaceId, path, offset, version);
    } catch (error) {
      if (error instanceof DownloadError) return { error: error.code };
      throw error;
    }
  });
  server.handle(filesRpc, async ({ workspaceId, query, refresh, folders }, { paseo }) =>
    listFiles(await workspaceRoot(paseo, workspaceId), query, refresh, folders),
  );
  return () => { void archives.close(); };
}
