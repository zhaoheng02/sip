/**
 * [INPUT]: Raw JSON string inside ```sip-file ... ``` fenced blocks emitted by external MCP tools.
 * [OUTPUT]: `AiFileArtifactData`, `parseFileArtifactBlock`, `formatFileSize`.
 * [POS]: Shared frontend contract for downloadable file attachment cards inside AI chat bubbles.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

export interface AiFileArtifactData {
  id: string;
  name: string;
  fileUrl: string;
  localPath?: string;
  remoteUrl?: string;
  mimeType?: string;
  ext?: string;
  sizeBytes?: number;
  provider?: string;
  model?: string;
}

function asNonEmptyString(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  return s.length > 0 ? s : undefined;
}

export function parseFileArtifactBlock(raw: string): AiFileArtifactData | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }
  const fileUrl = asNonEmptyString(obj.fileUrl) || asNonEmptyString(obj.localPath) || asNonEmptyString(obj.remoteUrl);
  if (!fileUrl) return null;
  const name = asNonEmptyString(obj.name) || asNonEmptyString(obj.title) || "附件文件";
  const extFromName = name.includes(".") ? name.split(".").pop()?.toLowerCase() : undefined;
  const sizeRaw = typeof obj.sizeBytes === "number" ? obj.sizeBytes : undefined;
  return {
    id: asNonEmptyString(obj.id) || `file-${Date.now()}`,
    name,
    fileUrl,
    localPath: asNonEmptyString(obj.localPath),
    remoteUrl: asNonEmptyString(obj.remoteUrl),
    mimeType: asNonEmptyString(obj.mimeType),
    ext: (asNonEmptyString(obj.ext) || extFromName || "file").replace(/^\./, "").toUpperCase(),
    sizeBytes: sizeRaw && Number.isFinite(sizeRaw) && sizeRaw > 0 ? sizeRaw : undefined,
    provider: asNonEmptyString(obj.provider),
    model: asNonEmptyString(obj.model),
  };
}

export function formatFileSize(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
