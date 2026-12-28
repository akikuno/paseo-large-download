import type { PluginFilePanelProps } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { DownloadCard } from "./download-card";

export function FilePanel({ theme, layout, workspaceId, file }: PluginFilePanelProps) {
  // The handle keeps its identity when the file changes on disk, so ask for a render.
  const [, render] = useState(0);
  useEffect(() => file.watch(() => render((n) => n + 1)), [file]);
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{
        flexGrow: 1,
        justifyContent: "center",
        padding: layout.compact ? 16 : 24,
      }}
    >
      <DownloadCard
        key={file.path}
        theme={theme}
        workspaceId={workspaceId}
        path={file.path}
        name={file.name}
        size={file.size}
        version={file.modifiedAt}
      />
    </ScrollView>
  );
}
