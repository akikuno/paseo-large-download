import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const errorCodes = ["fileMissing", "outsideWorkspace", "notAFile", "changed", "zipFailed", "zipSpace", "zipExpired"] as const;
export type ErrorCode = (typeof errorCodes)[number];

export const readRpc = defineRpc({
  name: "download.read",
  input: z.object({
    workspaceId: z.string(), path: z.string(),
    archive: z.string().optional(),
    offset: z.number().int().nonnegative(), version: z.string().nullable(),
  }),
  output: z.union([
    z.object({ version: z.string(), size: z.number(), data: z.string() }),
    z.object({ error: z.enum(errorCodes) }),
  ]),
});

export const filesRpc = defineRpc({
  name: "files.list",
  input: z.object({ workspaceId: z.string(), query: z.string(), folders: z.boolean().optional(), refresh: z.boolean() }),
  output: z.object({
    files: z.array(z.object({ path: z.string(), size: z.number() })),
    total: z.number(),
    // The scan stopped early, so some files are not listed.
    truncated: z.boolean(),
  }),
});

export const sizeRpc = defineRpc({
  name: "download.size",
  input: z.object({ workspaceId: z.string(), path: z.string() }),
  output: z.object({ size: z.number() }),
});

export const archiveRpc = defineRpc({
  name: "folder.zip",
  input: z.object({
    workspaceId: z.string(), path: z.string(), id: z.string().optional(), cancel: z.boolean().optional(),
  }),
  output: z.object({
    id: z.string(), ready: z.boolean(), error: z.enum(errorCodes).optional(),
  }),
});
