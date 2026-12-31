/**
 * [INPUT]: book-engine/build.mjs, book-engine/src/sip-book-engine.js, src/components/MediaWorkspace.tsx, GlobalMiniPlayer.tsx, BookReadAlongBar.tsx, AiAudioArtifactCard.tsx
 * [OUTPUT]: Regression tests locking tight inline TTS highlight wrapping, memoized YouTube embed URL/HTML (no reload on progress sync after speed change), and zero remaining cycle-rate buttons.
 * [POS]: Fast Node regression suite protecting all three fixes from regressions.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");

test("book-engine uses zero-DOM-mutation ::highlight(sip-tts) and visibility-gated follow", () => {
  const engineSrc = read("book-engine/src/sip-book-engine.js");
  const scrollerSrc = read("book-engine/src/continuous-scroller.js");
  const deepReaderSrc = read("src/components/DeepReader.tsx");
  const transportSrc = read("src/components/TtsTransportBar.tsx");
  assert.match(engineSrc, /::highlight\(sip-tts\)/);
  assert.match(engineSrc, /CSS\.highlights\.set\("sip-tts"/);
  assert.doesNotMatch(engineSrc, /wrapTtsRange\(/);
  assert.doesNotMatch(engineSrc, /unwrapTtsSpans\(/);
  assert.doesNotMatch(engineSrc, /\.sip-tts-inline\s*\{/);
  assert.doesNotMatch(engineSrc, /sip-smil-active\s*\{[^}]*padding:\s*2px 3px/);
  assert.doesNotMatch(engineSrc, /sip-smil-active\s*\{[^}]*margin:\s*0 -3px/);
  assert.match(engineSrc, /isRangeVisibleInPaginatedViewport\(/);
  assert.match(engineSrc, /continuousScroller\.ensureVisible\(/);
  assert.match(scrollerSrc, /async ensureVisible\(/);
  assert.doesNotMatch(deepReaderSrc, /activeIndex\(\) === i\(\) \? `\$\{SIP_ACCENT\.text\} font-medium`/);
  assert.doesNotMatch(transportSrc, /line-clamp-2 text-\[13px\] font-medium/);
  assert.match(engineSrc, /Math\.min\(3\.0,\s*Number\(msg\.rate\)/);
});

test("MediaWorkspace memoizes YouTube embed URL/HTML so progress updates never reload on speed change", () => {
  const src = read("src/components/MediaWorkspace.tsx");
  assert.match(src, /const embedInitialRate = signal\(1\);/);
  assert.match(src, /const embedUrl = computed\(\(\) => \{/);
  assert.match(src, /const embedHtml = computed\(\(\) => \{/);
  assert.match(src, /src=\{embedUrl\(\)\}/);
  assert.match(src, /html=\{embedHtml\(\)\}/);
  assert.doesNotMatch(src, /html=\{buildYoutubeEmbedHtml\(/);
  assert.doesNotMatch(src, /src=\{`\$\{buildYoutubeEmbedUrl\(/);
});

test("Desktop speed controls use RateMenu popover with zero click-cycling buttons remaining", () => {
  for (const file of [
    "src/components/GlobalMiniPlayer.tsx",
    "src/components/BookReadAlongBar.tsx",
    "src/components/AiAudioArtifactCard.tsx",
  ]) {
    const src = read(file);
    assert.doesNotMatch(src, /function cycleRate|const cycleEpisodeRate|onPress=\{cycleRate\}|onPress=\{cycleEpisodeRate\}/, `${file} should not cycle speed`);
    assert.match(src, /<RateMenu/, `${file} should render RateMenu`);
  }
});
