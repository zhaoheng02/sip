/**
 * [INPUT]: `AiFileArtifactData`, `sipApi.downloadMediaAsset`, `sipApi.revealPath`, `desktopFiles`.
 * [OUTPUT]: `AiFileArtifactCard` compact downloadable file card with extension badge, file size, 5-state download button, and Finder reveal.
 * [POS]: Shared AI Artifact file card mounted by `AiArtifactCard` for external MCP file attachments (PDF, ZIP, CSV, MIDI, GLB, etc.).
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { signal, Text, View } from "nsh";
import { sipApi } from "../api/client";
import { notify, notifyFileSaved } from "../store/appStore";
import { desktopFiles, localFilePath, toFileUrl } from "../utils/desktopFiles";
import { formatFileSize, type AiFileArtifactData } from "../utils/fileArtifacts";
import { Check, Download, FileText, FolderOpen, Ico } from "./Icons";
import { SipSpinner } from "./SipArt";
import { SipTooltip } from "./SipTooltip";

export interface AiFileArtifactCardProps {
  file: () => AiFileArtifactData;
}

export function AiFileArtifactCard(props: AiFileArtifactCardProps) {
  const dlState = signal<"idle" | "loading" | "done">("idle");
  const savedLocalPath = signal("");

  const downloadTarget = () => {
    const f = props.file();
    if (f.localPath?.trim()) return toFileUrl(f.localPath.trim());
    return f.fileUrl || f.remoteUrl || "";
  };

  const revealablePath = () => {
    const saved = savedLocalPath().trim();
    if (saved) return saved;
    const f = props.file();
    if (f.localPath?.trim()) return f.localPath.trim();
    if (/^file:\/\//i.test(f.fileUrl)) return localFilePath(f.fileUrl);
    return "";
  };

  const metaText = () => {
    const f = props.file();
    const parts = [formatFileSize(f.sizeBytes), f.provider].filter(Boolean);
    return parts.join(" · ");
  };

  async function handleDownload() {
    if (dlState() === "loading") return;
    const url = downloadTarget();
    if (!url) return;
    dlState.set("loading");
    try {
      const f = props.file();
      const res = await sipApi.downloadMediaAsset({
        url,
        kind: "file",
        title: f.name,
      });
      if (res.path) {
        savedLocalPath.set(res.path);
        dlState.set("done");
        notifyFileSaved(`已保存文件：${res.fileName || f.name}`, res.path);
        setTimeout(() => {
          if (dlState() === "done") dlState.set("idle");
        }, 2500);
        return;
      }
      if (res.started) {
        dlState.set("done");
        notify("已加入下载任务");
        setTimeout(() => {
          if (dlState() === "done") dlState.set("idle");
        }, 2000);
        return;
      }
      dlState.set("idle");
    } catch (err) {
      dlState.set("idle");
      notify(`下载失败：${String(err).replace(/^Error:\s*/, "")}`, "error");
    }
  }

  async function handleReveal() {
    const p = revealablePath();
    if (!p) return;
    try {
      await sipApi.revealPath(p);
    } catch (err) {
      notify(`打开目录失败：${String(err).replace(/^Error:\s*/, "")}`, "error");
    }
  }

  return (
    <View
      testID="ai-file-card"
      class="flex-row items-center justify-between gap-2.5 rounded-xl border border-border/80 bg-card px-3 py-2.5 my-1"
    >
      <View class="flex-row items-center gap-2.5 min-w-0 flex-1">
        <View class="w-9 h-9 rounded-lg bg-secondary border border-border/60 items-center justify-center shrink-0">
          <Ico icon={FileText} size={15} class="text-muted-foreground" />
        </View>
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class="text-[12px] font-semibold text-foreground line-clamp-1">
            {props.file().name}
          </Text>
          <View class="flex-row items-center gap-1.5">
            <If when={Boolean(props.file().ext)}>
              <Text class="text-[10px] font-medium text-muted-foreground">
                {props.file().ext}
              </Text>
            </If>
            <If when={Boolean(metaText())}>
              <Text class="text-[10.5px] text-muted-foreground line-clamp-1">
                {metaText()}
              </Text>
            </If>
          </View>
        </View>
      </View>

      <View class="flex-row items-center gap-1 shrink-0">
        <View
          role="button"
          testID="ai-file-download-btn"
          style={{ cursor: dlState() === "loading" ? "default" : "pointer" }}
          onPress={() => void handleDownload()}
          class="flex-row items-center gap-1 px-2.5 py-1 rounded-md bg-secondary/70 hover:bg-accent active:opacity-75"
        >
          <SipTooltip label="保存到下载文件夹" />
          <If
            when={dlState() === "loading"}
            else={
              <Ico
                icon={dlState() === "done" ? Check : Download}
                size={12}
                class={dlState() === "done" ? "text-emerald-600 dark:text-emerald-400" : "text-foreground"}
              />
            }
          >
            <SipSpinner size={11} />
          </If>
          <Text class="text-[11px] font-medium text-foreground">
            {dlState() === "loading" ? "下载中…" : dlState() === "done" ? "已保存" : "下载"}
          </Text>
        </View>
        <If when={Boolean(revealablePath())}>
          <View
            role="button"
            testID="ai-file-reveal-btn"
            style={{ cursor: "pointer" }}
            onPress={() => void handleReveal()}
            class="w-7 h-7 items-center justify-center rounded-md hover:bg-accent active:opacity-75"
          >
            <SipTooltip label={desktopFiles.reveal} />
            <Ico icon={FolderOpen} size={13} class="text-muted-foreground" />
          </View>
        </If>
      </View>
    </View>
  );
}
