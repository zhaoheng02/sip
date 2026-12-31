/**
 * [INPUT]: 用户选择并成功导入后才调用关联回调。collectWorks 的作品、版本和本机书号。sipApi 按原始来源下载。
 * [OUTPUT]: BookEditionResults 提供默认下载、版本展开、指定文件下载和本机续读。
 * [POS]: 发现页共享。下载时锁定所选文件。失败保留版本列表，不擅自替换用户选中的译本。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Image, signal, Text, View } from "nsh";
import { sipApi } from "../api/client";
import { notify } from "../store/appStore";
import { openBookReader, reloadBooks } from "../store/bookStore";
import { t } from "../utils/i18n";
import type { Edition, Work } from "../utils/bookEditions";
import { BookOpen, Download, Ico } from "./Icons";
import { SipButton } from "./SipButton";

function caption(e: Edition) {
  const lang = /^(en|english)$/i.test(e.language) ? t("bookSearch.english") :
    /^(zh|chinese)$/i.test(e.language) ? t("bookSearch.chinese") : e.language;
  return [e.source, e.fine && e.source !== "Standard Ebooks" ? "Standard Ebooks" : "",
    lang, e.format.toUpperCase(), e.detail].filter(Boolean).join(" · ");
}

export function BookEditionResults(p: {
  link?: (id:string)=>Promise<void>;
  rows: () => Work[];
  imported: (key: string, id: string) => void;
}) {
  const active = signal(""), expanded = signal("");
  async function choose(row: Work, e: Edition) {
    if (active()) return;
    if (e.local) return p.link?p.link(e.local).catch(e=>notify(String(e),"error")):openBookReader(e.local);
    active.set(e.key);
    try {
      const b = e.external;
      const res = b ? b.sourceKind === "plugin" ? await sipApi.downloadBookPlugin(b.sourceId,b.id) :
        await sipApi.downloadOpdsBook({ id:b.sourceId, downloadUrl:b.downloadUrl, title:b.title, format:b.format }) :
        await sipApi.gutenbergDownload(e.gut!.id,e.title,e.author);
      p.imported(e.key,res.book.id);
      await reloadBooks();
      if(p.link)return await p.link(res.book.id)
      notify(t("gutenbergShelf.added",{title:res.book.title}));
    } catch (error) {
      if (row.choices.length > 1) expanded.set(row.key);
      notify(t("gutenbergShelf.failed",{error:String(error)}),"error");
    } finally { active.set(""); }
  }
  const handle = (e: Edition) => e.gut ? "gutenberg-" + e.gut.id : e.external?.sourceKind || "book";
  function action(row: () => Work, file: () => Edition, primary: boolean) {
    return <SipButton variant={primary ? "primary" : "secondary"} size={primary ? "sm" : "xs"}
      testID={(primary ? "edition-main-" : "edition-choice-") + handle(file())}
      label={() => p.link?(file().local?t("shelfPlan.link"):t("shelfPlan.confirm")):file().local ? t("publicBooks.read") : t("publicBooks.download")}
      icon={file().local ? BookOpen : Download} loading={() => active() === file().key}
      disabled={() => !!active() && active() !== file().key} onPress={() => void choose(row(),file())} />;
  }
  return <View class="rounded-2xl border border-border overflow-hidden bg-card">
    <Each of={p.rows()}>{row => {
      const best = () => row().choices[0];
      const open = () => expanded() === row().key;
      return <View class="px-4 py-3 gap-2 border-b border-border">
        <View class="flex-row items-center gap-3 flex-wrap">
          <View class="rounded overflow-hidden bg-muted items-center justify-center" style={{width:42,height:60}}>
            <If when={!!best().cover} else={<Ico icon={BookOpen} size={20} class="text-muted-foreground" />}>
              <Image src={best().cover} style={{width:42,height:60}} />
            </If>
          </View>
          <View class="flex-1 min-w-[135px] gap-1">
            <Text class="line-clamp-2 text-[14px] font-semibold text-foreground">
              {[row().alias,best().title].filter(Boolean).join(" · ")}
            </Text>
            <Text class="text-[12px] text-muted-foreground">{best().author}</Text>
            <Text class="text-[11.5px] text-muted-foreground">{caption(best())}</Text>
            <If when={!!row().intro}>
              <Text class="line-clamp-2 text-[12px] text-muted-foreground">{row().intro}</Text>
            </If>
          </View>
          <View class="flex-row gap-2 items-center">
            <If when={row().choices.length > 1}>
              <SipButton variant="ghost" size="xs" testID={"edition-versions-" + handle(best())}
                label={() => open() ? t("publicBooks.close") : t("publicBooks.versions",{n:row().choices.length})}
                onPress={() => expanded.set(open() ? "" : row().key)} />
            </If>
            {action(row,best,true)}
          </View>
        </View>
        <If when={open()}>
          <Each of={row().choices}>{file => <View class="flex-row gap-2 items-center pl-3 py-1">
            <Text class="flex-1 text-[12px] text-foreground">
              {[file().title !== best().title ? file().title : "",caption(file())].filter(Boolean).join(" · ")}
            </Text>
            {action(row,file,false)}
          </View>}</Each>
        </If>
      </View>;
    }}</Each>
  </View>;
}
