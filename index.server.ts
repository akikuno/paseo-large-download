import { stat } from "node:fs/promises";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createReader } from "./server/downloads.ts";
import { DownloadError } from "./server/errors.ts";
import { listFiles, resolveFile, workspaceRoot } from "./server/files.ts";
import { filesRpc, readRpc, sizeRpc } from "./shared/rpc.ts";

export default function contribute(server: PluginServerContext) {
  const read = createReader();
  server.handle(sizeRpc, async ({workspaceId, path}, {paseo}) => {
    const file = await resolveFile(await workspaceRoot(paseo, workspaceId), path);
    return { size: (await stat(file)).size };
  });
  server.handle(readRpc, async ({ workspaceId, path, offset, version }, { paseo }) => {
    try {
      return await read(() => workspaceRoot(paseo, workspaceId), workspaceId, path, offset, version);
    } catch (error) {
      if (error instanceof DownloadError) return { error: error.code };
      throw error;
    }
  });
  server.handle(filesRpc, async ({ workspaceId, query, refresh }, { paseo }) =>
    listFiles(await workspaceRoot(paseo, workspaceId), query, refresh),
  );
  return () => {};
}
