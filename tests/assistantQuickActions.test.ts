import { expect, test } from "nsh/test";
import {
  ASSISTANT_EXPLORE_ACTIONS,
  buildLetterToMePrompt,
  hasConfiguredImageGen,
  resolveExploreActionPrompt,
} from "../src/utils/assistantQuickActions";

test("buildLetterToMePrompt adapts opening copy to the date and respects image-gen flag", () => {
  const dec = buildLetterToMePrompt({ now: new Date(2026, 11, 29), hasImageGen: true });
  expect(dec).toContain("2026年12月29日");
  expect(dec).toContain("属于 2026 年的信");
  expect(dec).toContain("sip_generate_image");

  const jan = buildLetterToMePrompt({ now: new Date(2027, 0, 5), hasImageGen: false });
  expect(jan).toContain("2027年1月5日");
  expect(jan).toContain("新年伊始");
  expect(jan).toContain("不要调用生图工具");
  expect(jan).not.toContain("sip_generate_image");

  const mid = buildLetterToMePrompt({ now: new Date(2027, 5, 18), hasImageGen: false });
  expect(mid).toContain("2027年6月18日");
  expect(mid).toContain("此时此刻的我");
  expect(mid).not.toContain("sip_generate_image");
});

test("resolveExploreActionPrompt gates image generation and encourages native sip-ui components", () => {
  const daily = ASSISTANT_EXPLORE_ACTIONS.find((a) => a.id === "daily-surprise")!;
  const dailyNoImg = resolveExploreActionPrompt(daily, { hasImageGen: false });
  expect(dailyNoImg).toContain("sip-ui digest");
  expect(dailyNoImg).toContain("不要调用生图工具");
  expect(dailyNoImg).not.toContain("sip_generate_image");

  const dailyWithImg = resolveExploreActionPrompt(daily, { hasImageGen: true });
  expect(dailyWithImg).toContain("sip-ui digest");
  expect(dailyWithImg).toContain("sip_generate_image");

  const slice = ASSISTANT_EXPLORE_ACTIONS.find((a) => a.id === "mind-slice")!;
  const sliceNoImg = resolveExploreActionPrompt(slice, { hasImageGen: false });
  expect(sliceNoImg).toContain("sip-ui digest");
  expect(sliceNoImg).toContain("不要调用生图工具");
  expect(sliceNoImg).not.toContain("sip_generate_image");

  const sliceWithImg = resolveExploreActionPrompt(slice, { hasImageGen: true });
  expect(sliceWithImg).toContain("sip_generate_image");

  const letter = ASSISTANT_EXPLORE_ACTIONS.find((a) => a.id === "letter-to-me")!;
  expect(
    resolveExploreActionPrompt(letter, { now: new Date(2026, 11, 29), hasImageGen: false })
  ).toContain("2026年12月29日");

  const quiz = ASSISTANT_EXPLORE_ACTIONS.find((a) => a.id === "pop-quiz")!;
  expect(resolveExploreActionPrompt(quiz, { hasImageGen: true })).toBe(quiz.prompt);
});

test("hasConfiguredImageGen mirrors backend image provider readiness", () => {
  expect(hasConfiguredImageGen(null, [])).toBe(false);
  expect(hasConfiguredImageGen({ subcast: {}, providers: [] }, [])).toBe(false);
  expect(
    hasConfiguredImageGen(
      { subcast: {}, providers: [{ id: "doubao", hasKey: true } as any] },
      []
    )
  ).toBe(true);
  expect(
    hasConfiguredImageGen({ subcast: {}, providers: [] }, [{ id: "cli-codex" }])
  ).toBe(true);
  expect(
    hasConfiguredImageGen({ subcast: { imageProvider: "image-custom" }, providers: [] }, [])
  ).toBe(false);
  expect(
    hasConfiguredImageGen(
      { subcast: { imageProvider: "image-custom", imageCustomBaseUrl: "https://api.example.com" }, providers: [] },
      []
    )
  ).toBe(true);
  expect(
    hasConfiguredImageGen(
      { subcast: { imageCustomBaseUrl: "https://api.example.com" }, providers: [], hasImageCustomKey: true },
      []
    )
  ).toBe(true);
});
