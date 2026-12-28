import { type PluginWorkspacePanelProps, useRpc, useTranslation } from "@getpaseo/plugin/client";
import { FlatList, Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { filesRpc } from "../shared/rpc";
import { Button, DownloadCard, Transfers } from "./download-card";
import { formatSize } from "./format";
import { messages } from "./messages";

export function FilesPanel({ theme, layout, workspaceId }: PluginWorkspacePanelProps) {
  const { t } = useTranslation(messages);
  const list = useRpc(filesRpc);
  const [folders, setFolders] = useState(false);
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<{ path: string; size: number } | null>(null);
  const refresh = useRef(false);
  const { colors, fontSize } = theme;
  const padding = layout.compact ? 16 : 20;

  useEffect(() => {
    const timer = setTimeout(() => setQuery(text.trim()), 250);
    return () => clearTimeout(timer);
  }, [text]);

  const files = useQuery({
    queryKey: ["files", workspaceId, query, folders],
    queryFn: () => {
      const input = { workspaceId, query, folders, refresh: refresh.current };
      refresh.current = false;
      return list(input);
    },
    placeholderData: (prev, old) => old?.queryKey[3] === folders && old.queryKey[1] === workspaceId ? prev : undefined,
  });
  const muted = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 13 };

  if (selected) {
    return (
      <ScrollView
        style={{ flex: 1, backgroundColor: colors.surface0 }}
        contentContainerStyle={{ flexGrow: 1, padding, gap: 24 }}
      >
        <View style={{ alignSelf: "flex-start" }}>
          <Button
            theme={theme}
            icon="ArrowLeft"
            label={t("back")}
            onPress={() => setSelected(null)}
          />
        </View>
        <DownloadCard
          key={selected.path}
          theme={theme}
          workspaceId={workspaceId}
          path={selected.path}
          folder={folders}
          name={(selected.path.split("/").pop() ?? selected.path) + (folders ? ".zip" : "")}
          size={selected.size}
        />
      </ScrollView>
    );
  }

  const data = files.data;
  return (
    <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
      <View style={{ flexDirection: "row", gap: 8, paddingHorizontal: padding, paddingTop: padding }}>
        <Button theme={theme} label={t("files")} primary={!folders} onPress={() => setFolders(false)} />
        <Button theme={theme} label={t("folders")} primary={folders} onPress={() => setFolders(true)} />
      </View>
      <View style={{ flexDirection: "row", gap: 8, padding }}>
        <TextInput
          accessibilityLabel={t("search")}
          placeholder={t("search")}
          placeholderTextColor={colors.foregroundMuted}
          value={text}
          onChangeText={setText}
          autoCapitalize="none"
          autoCorrect={false}
          style={{
            flex: 1,
            minWidth: 0,
            minHeight: 44,
            paddingHorizontal: 12,
            borderRadius: 10,
            color: colors.foreground,
            backgroundColor: colors.surface2,
            fontSize: fontSize?.base ?? 14,
          }}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("refresh")}
          disabled={files.isFetching}
          onPress={() => {
            refresh.current = true;
            void files.refetch();
          }}
          style={{ width: 44, minHeight: 44, alignItems: "center", justifyContent: "center" }}
        >
          {files.isFetching ? (
            <ActivityIndicator color={colors.foregroundMuted} />
          ) : (
            <Icon name="RefreshCw" size={18} color={colors.foregroundMuted} />
          )}
        </Pressable>
      </View>
      <ScrollView style={{maxHeight: "42%", flexGrow: 0}} contentContainerStyle={{paddingHorizontal: padding}}>
        <Transfers theme={theme} workspaceId={workspaceId} />
      </ScrollView>
      <FlatList
        style={{ flex: 1 }}
        data={data?.files ?? []}
        keyExtractor={(file) => file.path}
        keyboardShouldPersistTaps="handled"
        ListEmptyComponent={
          <Text style={{ ...muted, padding }}>
            {t(files.isError ? "failed" : data ? "empty" : "loading")}
          </Text>
        }
        ListFooterComponent={
          data ? (
            <View style={{ padding, gap: 6 }}>
              {data.total > data.files.length ? (
                <Text style={muted}>
                  {t("more", { shown: data.files.length, total: data.total })}
                </Text>
              ) : null}
              {data.truncated ? <Text style={muted}>{t("truncated")}</Text> : null}
            </View>
          ) : null
        }
        renderItem={({ item }) => {
          const slash = item.path.lastIndexOf("/");
          return (
            <Pressable
              accessibilityRole="button"
              onPress={() => setSelected(item)}
              style={{
                minHeight: 52,
                flexDirection: "row",
                alignItems: "center",
                gap: 12,
                paddingHorizontal: padding,
                paddingVertical: 8,
              }}
            >
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text
                  numberOfLines={1}
                  style={{ color: colors.foreground, fontSize: fontSize?.base ?? 14 }}
                >
                  {item.path.slice(slash + 1)}
                </Text>
                {slash > 0 ? (
                  <Text numberOfLines={1} style={muted}>
                    {item.path.slice(0, slash)}
                  </Text>
                ) : null}
              </View>
              <Text style={muted}>{folders ? "ZIP" : formatSize(item.size)}</Text>
            </Pressable>
          );
        }}
      />
    </View>
  );
}
