/**
 * [INPUT]: icons.json、icon-styles.json、icon-search.json、五张 WebP 图集与两张封面、目录编号和插件类别。动效沿用 Sip 的按压反馈。
 * [OUTPUT]: PluginIconPicker 分组检索并选择清单图标。PluginPortrait 绘制图集或类别图标。PluginFeature 展示精选与创作入口。Observatory 提供论文封面。
 * [POS]: 市场、安装列表、权限弹窗与论文首页共享插画。图片不承载权限、来源或安装状态。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import styles from "../../plugins-marketplace/icon-styles.json";
import { Dice5 } from "nsh-icon-lucide";
import { SipButton } from "./SipButton";
import { SipDialog } from "./SipDialog";
import { Canvas, computed, Image, Scroll, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import aliases from "../../plugins-marketplace/icon-search.json";
import names from "../../plugins-marketplace/icons.json";
import { Bookmark, GraduationCap, FileText, Highlighter, PenLine, Globe, Compass, Search, Headphones,
  Clapperboard, ImageIcon, Mic, Cloud, FolderSync, Send, Code2, Cpu, MessageSquare, Check, X } from "./Icons";
import portraits from "../../assets/plugin-portraits.webp";
import reading from "../../assets/plugin-reading.webp";
import media from "../../assets/plugin-media.webp";
import tools from "../../assets/plugin-tools.webp";
import life from "../../assets/plugin-life.webp";
import observatory from "../../assets/plugin-observatory.jpg";
import studio from "../../assets/plugin-studio.jpg";
import { t } from "../utils/i18n";
import { resolveFontFamily } from "../utils/fonts";
import { sipButtonTransition, sipPressStyle } from "../utils/motion";
import { ArrowUpRight, BookMarked, BookOpen, Feather, Ico, Inbox, Languages, RefreshCw, Rss, Settings, Zap } from "./Icons";
import { SipTooltip } from "./SipTooltip";

export const PAPER_CATALOG = "arxiv-paper-catalog";
const defaults = new Map<string, string>([
  ["obsidian-exporter", "sip:crystal"], [PAPER_CATALOG, "sip:observatory"], ["openlist-opds-catalog", "sip:cloud"],
  ["notion-exporter", "sip:book"], ["webhook-pusher", "sip:plane"], ["komga-kavita-comic", "sip:comic"],
  ["cubox-importer", "sip:archive"], ["hf-daily-papers-feed", "sip:sunrise"], ["open-manga-atlas", "sip:column"],
  ["raindrop-bookmarks-importer", "sip:bookmark"],
]);
const backgrounds = new Map(Object.entries(styles));
const paintings = names.filter(n => n.startsWith("sip:"));
// 图集按清单中的顺序取格。精选只重排预览，不改变清单编号。
const sheets = [reading, media, tools, life];
const groups = ["featured", "reading", "media", "tools", "life", "lucide"] as const;
type Group = typeof groups[number];
const featured = paintings.slice(0, 9).concat([
  "headphones", "bot", "bookmark", "rss", "mic", "feather", "globe", "camera", "search",
  "graduation-cap", "folder", "notebook", "languages", "music", "newspaper", "podcast", "clapperboard", "mail",
  "brain", "zap", "code-xml", "cat", "calendar", "rocket", "palette", "target", "coffee",
].map(n => "sip:" + n));
const keywords = new Map(Object.entries(aliases));
const lines = names.filter(n => n.startsWith("lucide:"));
const glyphs = new Map([
  ["book-open", BookOpen], ["book-marked", BookMarked], ["bookmark", Bookmark], ["graduation-cap", GraduationCap],
  ["file-text", FileText], ["highlighter", Highlighter], ["pen-line", PenLine], ["languages", Languages],
  ["rss", Rss], ["globe", Globe], ["compass", Compass], ["search", Search],
  ["headphones", Headphones], ["clapperboard", Clapperboard], ["image", ImageIcon], ["mic", Mic],
  ["cloud", Cloud], ["folder-sync", FolderSync], ["inbox", Inbox], ["send", Send],
  ["code-xml", Code2], ["zap", Zap], ["cpu", Cpu], ["message-square", MessageSquare],
]);
function pluginGlyph(name?: string) {
  return name?.startsWith("lucide:") ? glyphs.get(name.slice(7)) : undefined;
}
const symbols = new Map([
  ["catalog", BookOpen], ["comic", BookMarked], ["feed", Rss], ["import", Inbox],
  ["translate", Languages], ["assistant", Feather], ["automation", Zap], ["sync", RefreshCw],
]);

export function PluginPortrait(p: { id: string; category: string; size?: number; icon?: string }) {
  const key = () => p.icon || defaults.get(p.id) || "";
  const tile = () => paintings.indexOf(key());
  const symbol = () => key().split("@")[0];
  const theme = () => backgrounds.get(key().split("@")[1]) ?? styles.cobalt;
  const size = p.size ?? 46;
  return (
    <View class="overflow-hidden shrink-0 items-center justify-center bg-muted relative"
      style={{ width: size, height: size, borderRadius: size * 0.24, borderCurve: "continuous" }}>
      <If when={tile() >= 0} else={
        <View class="relative items-center justify-center" style={{ width: size, height: size }}>
          <Canvas class="absolute inset-0" style={{ width: size, height: size }} draw={(c, bounds) => {
            const w = bounds.width;
            const [a, b, pattern] = theme();
            const g = c.createLinearGradient(0, 0, w * 0.55, w);
            g.addColorStop(0, a);
            g.addColorStop(1, b);
            c.fillStyle = g;
            c.fillRect(0, 0, w, w);
            c.fillStyle = "rgba(255,255,255,0.13)";
            c.beginPath();
            if (pattern === "fold") {
              c.moveTo(0, 0);
              c.lineTo(w, 0);
              c.lineTo(0, w * 0.85);
            } else if (pattern === "sun") {
              c.arc(w * 0.84, w * 0.1, w * 0.43, 0, Math.PI * 2);
            } else {
              c.arc(w * 0.2, w * 1.42, w * 0.76, 0, Math.PI * 2);
            }
            c.fill();
          }} />
          <Ico icon={pluginGlyph(symbol()) ?? symbols.get(p.category) ?? ArrowUpRight} size={size * 0.57} strokeWidth={size < 32 ? 2.3 : 1.9} class="text-white" />
        </View>
      }>
        <Canvas style={{ width: size, height: size }} draw={(cx, bounds) => {
          const i = Math.max(0, tile());
          const sheet = i < 9 ? portraits : sheets[Math.floor((i - 9) / 36)];
          const cell = i < 9 ? i : (i - 9) % 36;
          const columns = i < 9 ? 3 : 6;
          // 每格 128 像素。避开接缝和工具图集末行向上偏移的边缘。
          const x = (cell % columns) * 128;
          const row = Math.floor(cell / columns);
          const y = row * 128 - (sheet === tools && row === 5 ? 6 : 0);
          const inset = sheet === tools && row === 4 ? 9 : 2;
          cx.drawImage(sheet, x + inset, y + inset, 128 - inset * 2, 128 - inset * 2,
            0, 0, bounds.width, bounds.height);
        }} />
      </If>
    </View>
  );
}

function nextPluginStyles(previous: string[], random = Math.random) {
  const pool = Object.keys(styles).filter(k => !previous.includes(k));
  const take: string[] = [];
  while (take.length < 6 && pool.length) {
    take.push(pool.splice(Math.floor(random() * pool.length), 1)[0]);
  }
  return take;
}

export function PluginIconPicker(p: { value: () => string; change: (name: string) => void; installed?: boolean; fallback?: string }) {
  const open = signal(false);
  const draft = signal("");
  const choices = signal(Object.keys(styles).slice(0, 6));
  const group = signal<Group>("featured");
  const query = signal("");
  const filtering = () => query().trim() !== "";
  const visible = computed(() => {
    if (filtering()) {
      const term = query().trim().toLowerCase();
      return names.filter(n => {
        const key = n.replace("lucide:", "sip:");
        return (n + " " + (keywords.get(key) || "")).toLowerCase().includes(term);
      });
    }
    if (group() === "lucide") return lines;
    if (group() === "featured") return featured;
    const start = 9 + (groups.indexOf(group()) - 1) * 36;
    return paintings.slice(start, start + 36);
  });
  function rollArtwork() {
    const pool = visible().filter(n => n !== draft() && n.startsWith("sip:"));
    if (pool.length) draft.set(pool[Math.floor(Math.random() * pool.length)]);
  }
  const symbol = () => draft().split("@")[0];
  const line = () => pluginGlyph(symbol()) ? symbol() :
    pluginGlyph(symbol().replace("sip:", "lucide:")) ? symbol().replace("sip:", "lucide:") : ({
    "sip:crystal": "lucide:pen-line", "sip:cloud": "lucide:cloud", "sip:observatory": "lucide:graduation-cap",
    "sip:plane": "lucide:send", "sip:comic": "lucide:message-square", "sip:archive": "lucide:inbox",
    "sip:sunrise": "lucide:image", "sip:column": "lucide:book-marked",
  } as Record<string, string>)[symbol()] ?? "lucide:book-open";
  const current = () => p.value() || p.fallback || "sip:book";
  const reset = () => t(p.installed ? "plugins.defaultIcon" : "plugins.autoIcon");
  function show() {
    draft.set(current());
    query.set("");
    const index = paintings.indexOf(current());
    group.set(current().startsWith("lucide:") ? "lucide" : index < 9 || featured.includes(current())
      ? "featured" : groups[1 + Math.floor((index - 9) / 36)]);
    const theme = current().split("@")[1] || "cobalt";
    choices.set([theme, ...Object.keys(styles).filter(k => k !== theme).slice(0, 5)]);
    open.set(true);
  }
  function choose(name: string) {
    if (name.startsWith("lucide:") && !name.includes("@")) {
      draft.set(name + "@" + (draft().split("@")[1] || choices()[0]));
    } else draft.set(name);
  }
  const option = (name: () => string) => {
    const selected = () => symbol() === name();
    return (
      <View role="button" accessibilityLabel={name()} accessibilityState={{ selected: selected() }}
        testID={"plugin-icon-" + name()} onPress={() => choose(name())} tooltip={<SipTooltip label={name()} />}
        class={`p-1 rounded-xl border-2 active:opacity-70 ${selected() ? "border-foreground" : "border-transparent hover:bg-accent"}`}
        style={{ cursor: "pointer", ...sipButtonTransition() }}>
        <PluginPortrait id="" icon={name()} category="" size={44} />
      </View>
    );
  };
  return (
    <View class="gap-2">
      <View class="flex-row items-center flex-wrap gap-3">
        <If when={!!p.value() || !!p.fallback}>
          <PluginPortrait id="" category="" icon={current()} size={38} />
        </If>
        <View class="flex-1 min-w-[135px] gap-0.5">
          <Text class="text-[13px] font-medium text-foreground">{t("plugins.pickIcon")}</Text>
          <Text testID="plugin-icon-name" class="text-[12px] text-muted-foreground">{p.value() || p.fallback || reset()}</Text>
        </View>
        <If when={!!p.value()}>
          <SipButton size="sm" variant="ghost" label={reset} onPress={() => p.change("")} />
        </If>
        <SipButton testID="plugin-design" variant="secondary" size="sm" icon={PenLine} label={t("plugins.designIcon")} onPress={show} />
      </View>
      <If when={open()}>
        <SipDialog title={t("plugins.designIcon")} testID="plugin-designer" closeTestID="plugin-designer-cancel"
          width={612} height={620} onClose={() => open.set(false)}
          footerLeft={<Text class="text-[12px] text-muted-foreground">{draft()}</Text>}
          footerRight={<SipButton testID="plugin-icon-apply" variant="primary" icon={Check}
            label={t("plugins.applyIcon")} onPress={() => { p.change(draft()); open.set(false); }} />}>
          <Scroll class="flex-1 min-h-0">
            <View class="gap-3">
              <View class="flex-row gap-2">
                {["#F2F1F0", "#1C1D24"].map(bg => (
                  <View style={{ backgroundColor: bg, height: 94 }} class="flex-1 flex-row gap-5 rounded-xl items-center justify-center">
                    {[64, 32, 18].map(size => <PluginPortrait id="" category="" icon={draft()} size={size} />)}
                  </View>
                ))}
              </View>
              <View class="flex-row items-center justify-between gap-2 flex-wrap">
                <View class="flex-row items-center gap-2">
                  <Text class="text-[13px] font-semibold text-foreground">
                    {group() === "lucide" && !filtering() ? "Lucide · " + lines.length : t("plugins.originalIcons") + " · " + paintings.length}
                  </Text>
                  <If when={group() !== "lucide" && !filtering()}>
                    <SipButton testID="plugin-art-dice" icon={Dice5} variant="secondary" size="xs"
                      label={t("plugins.rollIcon")} onPress={rollArtwork} />
                  </If>
                </View>
                <View class="flex-row items-center gap-2 px-2.5 h-[32px] rounded-lg bg-muted" style={{ width: 248 }}>
                  <Ico icon={Search} size={14} class="text-muted-foreground" />
                  <Input testID="plugin-icon-search" placeholder={t("plugins.iconSearch")} value={query()}
                    onChange={e => query.set(e.value)} class="flex-1 min-w-0 text-[12.5px] text-foreground bg-transparent" />
                  <If when={query() !== ""}>
                    <View role="button" accessibilityLabel={t("plugins.catalog.clearSearch")} onPress={() => query.set("")}
                      class="p-1 hover:bg-accent rounded" style={{ cursor: "pointer" }}>
                      <Ico icon={X} size={13} class="text-muted-foreground" />
                    </View>
                  </If>
                </View>
              </View>
              <View class="flex-row items-center flex-wrap gap-1">
                {groups.map(g => (
                  <View testID={"plugin-group-" + g} role="button" accessibilityState={{ selected: !filtering() && group() === g }}
                    onPress={() => { query.set(""); group.set(g); }} style={{ cursor: "pointer" }}
                    class={`rounded-full px-3 py-1.5 ${!filtering() && group() === g ? "bg-foreground" : "hover:bg-muted"}`}>
                    <Text class={`text-[12.5px] font-medium ${!filtering() && group() === g ? "text-background" : "text-muted-foreground"}`}>
                      {g === "lucide" ? "Lucide" : t(`plugins.iconGroup.${g}` as const)}
                    </Text>
                  </View>
                ))}
              </View>
              <View class="flex-row flex-wrap gap-1">
                <Each of={visible()}>{name => option(name)}</Each>
              </View>
              <If when={visible().length === 0}>
                <Text class="text-center py-6 text-[13px] text-muted-foreground">{t("plugins.noIcons")}</Text>
              </If>
              <If when={(!filtering() && group() === "lucide") || (filtering() && symbol().startsWith("lucide:"))}>
                <Text class="text-[12px] text-muted-foreground">{t("plugins.chooseGlyph")}</Text>
                <View class="flex-row items-center flex-wrap gap-2">
                  <SipButton testID="plugin-icon-dice" variant="secondary" icon={Dice5} label={t("plugins.changeStyle")}
                    onPress={() => {
                      const next = nextPluginStyles(choices());
                      choices.set(next);
                      draft.set(line() + "@" + next[0]);
                    }} />
                  <Each of={choices()}>
                    {(theme) => (
                      <View role="button" testID={"plugin-theme-" + theme()} accessibilityLabel={theme()}
                        accessibilityState={{ selected: draft().endsWith("@" + theme()) }}
                        tooltip={<SipTooltip label={theme()} />} style={{ cursor: "pointer" }}
                        class={`p-1 border-2 rounded-xl active:opacity-70 ${draft().endsWith("@" + theme()) ? "border-foreground" : "border-transparent hover:bg-accent"}`}
                        onPress={() => choose(line() + "@" + theme())}>
                        <PluginPortrait id="" category="" icon={line() + "@" + theme()} size={42} />
                      </View>
                    )}
                  </Each>
                </View>
              </If>
            </View>
          </Scroll>
        </SipDialog>
      </If>
    </View>
  );
}

export function defaultPluginIcon(id: string, icon?: string) {
  return icon || defaults.get(id);
}

export function Observatory() {
  return <Image src={observatory} fadeDuration={0} class="absolute inset-0"
    style={{ width: "100%", height: "100%", objectFit: "cover", objectPosition: "right" }} />;
}

export function PluginFeature(p: {
  width: () => number;
  title: () => string;
  subtitle: () => string;
  action: () => string;
  disabled: () => boolean;
  showSettings: () => boolean;
  onDetail: () => void;
  onAction: () => void;
  onSettings: () => void;
  onBuild: () => void;
}) {
  const stacked = () => p.width() < 790;
  const narrow = () => p.width() < 520;
  const type = resolveFontFamily("Noto Serif SC");
  return (
    <View testID="market-feature" class={stacked() ? "gap-3" : "flex-row gap-4"}>
      <View class="relative rounded-2xl overflow-hidden justify-center"
        style={{ height: narrow() ? 170 : 206, flexGrow: 2, flexBasis: stacked() ? undefined : 0, backgroundColor: "#071537" }}>
        <Observatory />
        <If when={p.width() < 940}>
          <View class="absolute inset-0" style={{ backgroundColor: narrow() ? "#06143488" : "#06143430" }} />
        </If>
        <View class="gap-2 items-start" style={{ paddingLeft: narrow() ? 18 : 26, width: narrow() ? "87%" : "60%" }}>
          <View role="button" accessibilityLabel={p.title()} onPress={p.onDetail}
            style={{ cursor: "pointer" }} class="gap-2 hover:opacity-90 active:opacity-75">
            <Text class="text-[11px] font-semibold tracking-wider" style={{ color: "#FFB568" }}>
              {t("plugins.spotlightKicker")}
            </Text>
            <Text class="font-bold text-white line-clamp-2" style={{ fontFamily: type, fontSize: narrow() ? 21 : p.width() < 940 ? 23 : 26 }}>
              {p.title()}
            </Text>
            <Text class="text-[12.5px] leading-[19px] line-clamp-2" style={{ color: "#E3E9FF" }}>{p.subtitle()}</Text>
          </View>
          <View class="flex-row items-center gap-2 mt-2">
            <View role="button" testID="market-feature-action" accessibilityLabel={p.action()}
              onPress={() => { if (!p.disabled()) p.onAction(); }}
              style={{ cursor: p.disabled() ? "default" : "pointer", ...sipButtonTransition() }}
              class={`flex-row items-center gap-1.5 rounded-full bg-white px-4 py-2 ${p.disabled() ? "opacity-65" : "hover:opacity-90 active:opacity-75"}`}>
              <Text class="text-[12.5px] font-semibold text-black">{p.action()}</Text>
              <Ico icon={ArrowUpRight} class="text-black" size={13} />
            </View>
            <If when={p.showSettings()}>
              <View role="button" accessibilityLabel={t("plugins.configure")} onPress={p.onSettings}
                tooltip={<SipTooltip label={t("plugins.configure")} />} style={{ cursor: "pointer" }}
                class="rounded-full p-2 bg-black/45 hover:bg-black/65 active:opacity-75">
                <Ico icon={Settings} class="text-white" size={15} />
              </View>
            </If>
          </View>
        </View>
      </View>
      <View testID="market-studio" role="button" accessibilityLabel={t("plugins.aiStudioCta")}
        onPress={p.onBuild} activeStyle={sipPressStyle(false, 0.99)}
        class="relative rounded-2xl overflow-hidden items-start justify-center gap-2 hover:opacity-95"
        style={{ height: stacked() ? 100 : 206, flexGrow: 1, flexBasis: stacked() ? undefined : 0,
          paddingLeft: stacked() ? 18 : 22, backgroundColor: "#FFB679", cursor: "pointer", ...sipButtonTransition() }}>
        <Image src={studio} class="absolute bottom-0 right-0" fadeDuration={0}
          style={{ width: stacked() ? 180 : "100%", height: "100%", objectFit: "cover", objectPosition: "right" }} />
        <If when={stacked()}>
          <Canvas class="absolute bottom-0" style={{ right: 120, width: 61, height: 100 }} draw={(c, bounds) => {
            const g = c.createLinearGradient(0, 0, bounds.width, 0);
            g.addColorStop(0, "#FFB679");
            g.addColorStop(0.08, "#FFB679");
            g.addColorStop(1, "rgba(255,182,121,0)");
            c.fillStyle = g;
            c.fillRect(0, 0, bounds.width, bounds.height);
          }} />
        </If>
        <View class="gap-2 items-start" style={{ width: stacked() ? "57%" : "56%" }}>
          <If when={!stacked()}>
            <Text class="text-[11px] font-semibold tracking-wider" style={{ color: "#71320F" }}>{t("plugins.aiStudioKicker")}</Text>
          </If>
          <Text class="font-bold line-clamp-2" style={{ fontFamily: type, fontSize: stacked() ? 17 : 21, color: "#29180D" }}>
            {t("plugins.studioHeadline")}
          </Text>
          <View class="flex-row items-center gap-1.5 rounded-full px-3 py-1.5 mt-1" style={{ backgroundColor: "#291B16" }}>
            <Text class="text-[12px] font-medium text-white">{t("plugins.aiStudioCta")}</Text>
            <Ico icon={ArrowUpRight} class="text-white" size={13} />
          </View>
        </View>
      </View>
    </View>
  );
}
