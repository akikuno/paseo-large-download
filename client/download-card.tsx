import {
  type PluginWorkspacePanelProps,
  useWorkspace,
  useTranslation,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { createContext, useContext, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import type { Downloads } from "./queue";
import { formatSize, percent } from "./format";
import { messages } from "./messages";

import { usesBrowserDownload } from "./web";

export const DownloadContext = createContext<Downloads | null>(null);

function useDownloads() {
  const queue = useContext(DownloadContext)!;
  const rows = useSyncExternalStore(queue.subscribe, queue.snapshot);
  return { queue, rows };
}

type Themed = Pick<PluginWorkspacePanelProps, "theme">;

export function Button({
  theme,
  label,
  icon,
  primary,
  disabled,
  onPress,
}: Themed & {
  label: string;
  icon?: string;
  primary?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  const color = primary ? theme.colors.surface0 : theme.colors.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={{
        minHeight: 44,
        flexDirection: "row",
        gap: 8,
        paddingHorizontal: 18,
        alignItems: "center",
        justifyContent: "center",
        borderRadius: 10,
        backgroundColor: primary ? theme.colors.foreground : theme.colors.surface2,
        opacity: disabled ? 0.4 : 1,
      }}
    >
      {icon ? <Icon name={icon} size={18} color={color} /> : null}
      <Text style={{ color, fontSize: theme.fontSize?.base ?? 14, fontWeight: "600" }}>{label}</Text>
    </Pressable>
  );
}

export function DownloadCard({
  theme,
  workspaceId,
  path,
  name,
  size,
  folder = false,
}: Themed & {
  workspaceId: string;
  path: string;
  name: string;
  size: number;
  version?: string;
  folder?: boolean;
}) {
  const { t } = useTranslation(messages);
  const { colors, fontSize } = theme;
  const { queue, rows } = useDownloads();
  const directory = useWorkspace(workspaceId, w => w.directory);
  const relative = relativePath(directory, path);
  const current = rows.find(r => r.workspaceId === workspaceId && r.path === relative);
  const link = current?.progress ?? { phase: "idle", sent: 0, size };
  const start = () => queue.start({ workspaceId, path: relative, name, size, folder });
  const phase = link.phase;
  const zipping = folder && phase === "downloading" && !link.size;
  const waiting = phase === "paused" || phase === "offline";
  const busy = phase === "queued" || waiting || phase === "downloading" || phase === "saving" || phase === "preparing";
  const done = phase === "done";
  const started = busy || done;
  const progress = link.size || done ? percent(link.sent, link.size) : 0;
  const muted = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 13 };

  return (
    <View style={{ width: "100%", maxWidth: 460, gap: 16, alignSelf: "center" }}>
      <View style={{ alignItems: "center", gap: 8 }}>
        <Icon name={folder ? "Folder" : "FileDown"} size={36} color={colors.foregroundMuted} />
        <Text
          selectable
          style={{
            color: colors.foreground,
            fontSize: fontSize?.lg ?? 17,
            fontWeight: "600",
            textAlign: "center",
          }}
        >
          {name}
        </Text>
        <Text style={muted}>{folder && !link.size ? "ZIP" : formatSize(started ? link.size : size)}</Text>
      </View>

      {started ? (
        <View style={{ gap: 8 }}>
          <View
            accessibilityRole="progressbar"
            accessibilityValue={{ min: 0, max: 100, now: progress }}
            style={{
              height: 8,
              borderRadius: 4,
              overflow: "hidden",
              backgroundColor: colors.surface2,
            }}
          >
            <View
              style={{
                height: 8,
                width: `${progress}%`,
                backgroundColor: colors.foreground,
              }}
            />
          </View>
          <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
            <Text style={muted}>
              {formatSize(link.sent)} / {formatSize(link.size)}
            </Text>
            <Text style={muted}>{progress}%</Text>
          </View>
          <Text accessibilityLiveRegion="polite" style={muted}>
            {t(zipping ? "zipping" : done && usesBrowserDownload() ? "handedOff" : phase)}
          </Text>
        </View>
      ) : null}
      {!started && phase !== "idle" ? <Text style={muted}>{t(phase)}</Text> : null}
      {busy ? (
        <>
          {waiting || (phase === "downloading" && !zipping) ? (
            <Button theme={theme} primary icon={waiting ? "Play" : "Pause"}
              label={t(waiting ? "resume" : "pause")}
              onPress={() => waiting ? current?.job?.resume() : current?.job?.pause()} />
          ) : null}
          {phase !== "saving" ? (
            <Button theme={theme} icon="X" label={t("cancel")} onPress={() => current && queue.remove(current)} />
          ) : null}
        </>
      ) : (
        <Button theme={theme} primary icon="Download"
          label={t(done ? "again" : phase === "idle" ? (folder ? "folderZip" : "download") : "retry")} onPress={start} />
      )}
      <Transfers theme={theme} workspaceId={workspaceId} except={relative} />
      <Text style={{ ...muted, textAlign: "center" }}>{t(folder ? "zipHint" : usesBrowserDownload() ? "desktopHint" : "hint")}</Text>
    </View>
  );
}

function relativePath(directory: string | null, path: string) {
  if (!directory) return path;
  const normalize = (s: string) => directory.includes("\\") ? s.split("\\").join("/") : s;
  const root = normalize(directory).replace(/\/$/, "") + "/";
  const full = normalize(path);
  return full.startsWith(root) ? full.slice(root.length) : path;
}

export function Transfers({theme, workspaceId, except}: Themed & { workspaceId: string; except?: string }) {
  const { t } = useTranslation(messages);
  const { queue, rows } = useDownloads();
  const items = rows.filter(r => r.workspaceId === workspaceId && r.path !== except);
  if (!items.length) return null;
  const {colors} = theme;
  return <View style={{gap: 8, paddingVertical: 6}}>
    {items.map(row => {
      const {phase, sent, size} = row.progress;
      const waiting = phase === "paused" || phase === "offline";
      const zipping = row.folder && phase === "downloading" && !size;
      const active = !!row.job || phase === "queued";
      return <View key={row.path} style={{gap: 5, padding: 10, backgroundColor: colors.surface2, borderRadius: 10}}>
        <Text numberOfLines={1} ellipsizeMode="middle" style={{color: colors.foreground, fontWeight: "600"}}>{row.path}{row.folder ? " → ZIP" : ""}</Text>
        <View style={{height: 4, backgroundColor: colors.surface0, borderRadius: 2}}>
          <View style={{height: 4, backgroundColor: colors.foreground, width: (size ? percent(sent,size) : 0) + "%" as `${number}%`}} />
        </View>
        <View style={{flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 4}}>
          <Text style={{flexGrow: 1, color: colors.foregroundMuted, fontSize: 12}}>
            {phase !== "idle" ? t(zipping ? "zipping" : phase) : ""}{size ? " · " + formatSize(sent) + " / " + formatSize(size) : ""}
          </Text>
          {waiting || (phase === "downloading" && !zipping) ?
            <Button theme={theme} label={t(waiting ? "resume" : "pause")}
              onPress={() => waiting ? row.job?.resume() : row.job?.pause()} /> : null}
          {!active && phase !== "done" ? <Button theme={theme} label={t("retry")} onPress={() => queue.start(row)} /> : null}
          {phase !== "saving" ? <Button theme={theme} label={t(active ? "cancel" : "dismiss")} onPress={() => queue.remove(row)} /> : null}
        </View>
      </View>;
    })}
  </View>;
}
