/**
 * [INPUT]: 简报会话提供快照和时长选择。本地书架和文章索引、有效断点、阅读时长估计。
 * [OUTPUT]: 按可用时间筛选短文。从本机断点打开文章与书。在今日细品恢复最近阅读，按可用时间挑选短文。
 * [POS]: 不生成简报，不修改已读状态。打开时沿用书籍与文章导航。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { View, Text, computed, cleanup, effect } from "nsh";
import { sipApi } from "../api/client";
import { t } from "../utils/i18n";
import { openArticleFromCommand } from "../store/appStore";
import { openBookReader } from "../store/bookStore";
import { SipButton } from "./SipButton";

import type { BriefingSession } from "../store/briefingSession";
import type { ReadingShelfEntry as Entry } from "../types";
export function ReadingShelf(props: { shelf: BriefingSession["shelf"] }){
  const {data, budget} = props.shelf
  effect(()=>{
    if (props.shelf.loaded) return
    let cancelled=false
    const timer=setTimeout(()=>{
      void sipApi.readingShelf().then(list=>{
        if(!cancelled && Array.isArray(list?.recent)&&Array.isArray(list?.short)){
          props.shelf.loaded = true
          data.set(list)
          if (!list.recent.length && list.short.length) budget.set(5)
        }
      }).catch(()=>{})
    },100)
    cleanup(()=>{cancelled=true;clearTimeout(timer)})
  })
  const visible=computed(()=>budget() ? data().short.filter(i=>(i.minutes||0)<=budget())
    .sort((a,b)=>(b.minutes||0)-(a.minutes||0)).slice(0,3):data().recent)
  function open(item:Entry){
    if(item.book)void openBookReader(item.id)
    else void openArticleFromCommand(item.id,item.origin)
  }
  return <View testID="reading-shelf">
    {(data().recent.length||data().short.length)?<View class="gap-2 pb-3 border-b border-border">
      <View class="flex-row flex-wrap items-center gap-2">
        {data().recent.length?<SipButton testID="reading-resume" size="sm" variant={budget()?'ghost':'secondary'}
          label={t('readerV2.continueTitle')} onPress={()=>budget.set(0)}/>:null}
        {data().short.length?[5,15,30].map(n=><SipButton size="sm" variant={budget()===n?'secondary':'ghost'}
          testID={'reading-time-'+n} label={t('readerV2.budget',{n})} onPress={()=>budget.set(n)}/>):null}
      </View>
      {visible().map((item,i)=><View testID={'reading-open-'+i} role="button" onPress={()=>open(item)}
        class="flex-row items-center rounded-lg gap-3 p-2 hover:bg-accent" style={{cursor:"pointer"}}>
        <View class="flex-1 min-w-0 gap-1">
          <Text class="text-sm font-semibold text-foreground line-clamp-1">{item.title}</Text>
          {item.line?<Text class="text-xs text-muted-foreground line-clamp-1">{item.line}</Text>:null}
        </View>
        <Text class="text-xs text-muted-foreground">{item.minutes?t('readerV2.budget',{n:item.minutes}):Math.round((item.fraction||0)*100)+'%'}</Text>
      </View>)}
      {budget()&&!visible().length?<Text class="text-sm text-muted-foreground">{t('readerV2.empty')}</Text>:null}
    </View>:null}
  </View>
}
