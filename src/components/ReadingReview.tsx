/**
 * [INPUT]: 当前文章、原文位置、划线、最近问题与本地关联资料。
 * [OUTPUT]: 回看上文、划线、问题与关联文章。从原句朗读或整理摘录。阅读回顾、原段回跳、复制笔记、从这里朗读和手动伴读。
 * [POS]: 只在用户展开时计算上文。网络问答由 ArticleReader 发起。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { View, Text, Scroll, computed, Clipboard } from "nsh";
import { t } from "../utils/i18n";
import { nearby, minutes } from "../utils/readingLocator";
import type { HighlightItem, AmbientConnection } from "../types";
import { SipButton } from "./SipButton";

export function ReadingReview(p:{
  title:string; link:string; body:string; offset:number; highlights:HighlightItem[];
  question:string; related:AmbientConnection[]; onClose:()=>void; onAsk:(q:string)=>void;
  onJump:(item:HighlightItem)=>void; onRelated:(x:AmbientConnection)=>void; onRead:()=>void; copied:()=>void;
}){
  const context=computed(()=>nearby(p.body,p.offset)||p.body.slice(0,300))
  const passage=computed(()=>p.body.slice(p.offset,p.offset+420))
  const remaining=computed(()=>minutes(p.body.slice(p.offset)))
  const notes=()=>['# '+p.title,p.link,context(),'…',passage(),
    ...p.highlights.map(h=>['> '+h.quoteOrig,h.quoteZh,h.note].filter(Boolean).join('\n')),p.question
  ].filter(Boolean).join('\n\n')
  return <View class="absolute inset-0 bg-background p-4" style={{zIndex:7}} testID="reading-recap">
    <View class="flex-row items-center justify-between pb-3">
      <Text class="text-base font-semibold text-foreground">{t('readerV2.review')}</Text>
      <SipButton size="sm" testID="recap-close" label={t('readerV2.back')} onPress={p.onClose}/>
    </View>
    <Scroll class="flex-1" smoothWheel>
      <View class="w-full self-center gap-4 pb-8" style={{maxWidth:680}}>
        <Text class="text-xs text-muted-foreground">{p.title} · {t("readerV2.remaining",{n:remaining()})}</Text>
        <Text class="text-sm leading-6 text-muted-foreground">{context()}</Text>
        <Text class="text-base leading-7 text-foreground">{passage()}</Text>
        <View class="flex-row flex-wrap gap-2">
          <SipButton size="sm" variant="primary" label={t("readerV2.read")} onPress={p.onRead}/>
          <SipButton size="sm" label={t("readerV2.recap")} onPress={()=>p.onAsk(t('readerV2.recapPrompt')+'\n'+p.body.slice(0,p.offset||300).slice(-5000))}/>
          <SipButton size="sm" label={t("readerV2.explain")} onPress={()=>p.onAsk(t("readerV2.explainPrompt")+'\n'+passage())}/>
          <SipButton size="sm" testID="recap-copy" label={t('readerV2.copy')} onPress={()=>{void Clipboard.write({text:notes()}).then(p.copied)}}/>
        </View>
        {p.question?<View class="gap-1">
          <Text class="text-xs text-muted-foreground">{t("readerV2.last")}</Text>
          <Text class="text-sm leading-6 text-foreground">{p.question}</Text>
        </View>:null}
        {p.highlights.slice(-12).map(h=><View class="gap-1 pl-3 border-l border-border" role="button" onPress={()=>p.onJump(h)}>
          <Text class="text-sm leading-6 text-foreground">{h.quoteOrig}</Text>
          <Text class="text-sm text-muted-foreground">{h.note||h.quoteZh}</Text>
        </View>)}
        {p.related.slice(0,3).map(x=><View role="button" class="gap-1 border-t border-border pt-3" onPress={()=>p.onRelated(x)}>
          <Text class="text-xs text-muted-foreground">{x.sourceTitle}</Text>
          <Text class="text-sm leading-6 text-foreground">{x.quoteOrig||x.note}</Text>
        </View>)}
      </View>
    </Scroll>
  </View>
}
