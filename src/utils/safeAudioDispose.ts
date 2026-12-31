/**
 * [INPUT]: depends on AudioPlayer type from "nsh"
 * [OUTPUT]: exports safeDisposeAudioPlayer — pauses immediately and defers native AVPlayer disposal off the CoreMedia / FigAudioQueue callback stack
 * [POS]: macOS 13 MediaToolbox crash-prevention guard shared across all AudioPlayer consumers (prevents FigAudioQueueInvalidate EXC_BAD_ACCESS SIGSEGV when disposing inside on("end") / on("error") callbacks)
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { AudioPlayer } from "nsh";

const retiringPlayers = new Set<AudioPlayer>();

export function safeDisposeAudioPlayer(player: AudioPlayer | null | undefined): void {
  if (!player || retiringPlayers.has(player)) return;
  retiringPlayers.add(player);
  try {
    player.pause();
  } catch {
    // ignore pause errors
  }
  const timer = setTimeout(() => {
    retiringPlayers.delete(player);
    try {
      player.dispose();
    } catch {
      // ignore dispose errors
    }
  }, 650);
  (timer as unknown as { unref?: () => void })?.unref?.();
}
