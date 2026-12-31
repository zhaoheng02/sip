/**
 * [INPUT]: Raw JSON string inside ```sip-audio ... ``` fenced blocks emitted by external MCP tools or generators.
 * [OUTPUT]: `AiAudioTrack`, `AiAudioArtifactData`, `parseAudioArtifactBlock`, `serializeAudioArtifactBlock`.
 * [POS]: Shared frontend contract for inline chat audio/music artifact cards (single track or multi-version tracks like Suno V6 outputs).
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

export interface AiAudioTrack {
  id: string;
  title: string;
  audioUrl: string;
  localPath?: string;
  remoteUrl?: string;
  coverUrl?: string;
  mimeType?: string;
  durationSec?: number;
  ext?: string;
  lyrics?: string;
}

export interface AiAudioArtifactData {
  id: string;
  title: string;
  provider?: string;
  model?: string;
  tracks: AiAudioTrack[];
}

function asNonEmptyString(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  return s.length > 0 ? s : undefined;
}

function asPositiveNumber(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export function parseAudioArtifactBlock(raw: string): AiAudioArtifactData | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }
  const rawTracks = Array.isArray(obj.tracks) ? obj.tracks : [];
  const tracks: AiAudioTrack[] = [];
  for (let i = 0; i < rawTracks.length; i++) {
    const item = rawTracks[i];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const audioUrl = asNonEmptyString(rec.audioUrl) || asNonEmptyString(rec.localPath) || asNonEmptyString(rec.remoteUrl);
    if (!audioUrl) continue;
    tracks.push({
      id: asNonEmptyString(rec.id) || `track-${i}`,
      title: asNonEmptyString(rec.title) || `音轨 ${i + 1}`,
      audioUrl,
      localPath: asNonEmptyString(rec.localPath),
      remoteUrl: asNonEmptyString(rec.remoteUrl),
      coverUrl: asNonEmptyString(rec.coverUrl),
      mimeType: asNonEmptyString(rec.mimeType),
      durationSec: asPositiveNumber(rec.durationSec),
      ext: asNonEmptyString(rec.ext),
      lyrics: asNonEmptyString(rec.lyrics),
    });
  }
  if (tracks.length === 0) {
    // Support single-track shorthand object
    const audioUrl = asNonEmptyString(obj.audioUrl) || asNonEmptyString(obj.localPath) || asNonEmptyString(obj.remoteUrl);
    if (!audioUrl) return null;
    tracks.push({
      id: asNonEmptyString(obj.id) || "track-0",
      title: asNonEmptyString(obj.title) || "生成音频",
      audioUrl,
      localPath: asNonEmptyString(obj.localPath),
      remoteUrl: asNonEmptyString(obj.remoteUrl),
      coverUrl: asNonEmptyString(obj.coverUrl),
      mimeType: asNonEmptyString(obj.mimeType),
      durationSec: asPositiveNumber(obj.durationSec),
      ext: asNonEmptyString(obj.ext),
      lyrics: asNonEmptyString(obj.lyrics),
    });
  }
  return {
    id: asNonEmptyString(obj.id) || `audio-${Date.now()}`,
    title: asNonEmptyString(obj.title) || tracks[0].title,
    provider: asNonEmptyString(obj.provider),
    model: asNonEmptyString(obj.model),
    tracks,
  };
}

export function serializeAudioArtifactBlock(data: AiAudioArtifactData): string {
  return `\`\`\`sip-audio\n${JSON.stringify(data)}\n\`\`\``;
}
