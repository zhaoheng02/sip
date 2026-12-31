/**
 * [INPUT]: 当前文章、原文、选区、滚动比例和原生阅读位置接口。
 * [OUTPUT]: 按文章隔离延时保存与异步定位。选区保存须核实写入回执。限频写入断点。仅在同文开头恢复一次。旧请求不覆盖主动跳读。
 * [POS]: 文章视图持有控制器。精确选区优先，普通滚动按阅读比例估计。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { cleanup } from "nsh";
import { sipApi } from "../api/client";
import { rememberPlace,findPlace,type ReadingPlace } from "../utils/readingLocator";

export function articlePlace(opts:{
  active:()=>string; reveal:(start:number,end:number)=>void; pinned:()=>void; missed:()=>void; failed:()=>void;
}) {
  let id="", serial=0, last=0, restoringUntil=0, warned=false;
  let queued:{url:string;save:ReadingPlace}|undefined;
  let timer:ReturnType<typeof setTimeout>|undefined;
  function flush(pin=false){
    clearTimeout(timer);
    timer=undefined;
    const job=queued;
    queued=undefined;
    const owner=id;
    if(job)void sipApi.readerPoint(job).then(result=>{
      if(pin && owner===opts.active()){
        if(result?.local && result.point.stamp===job.save.stamp)opts.pinned();
        else opts.failed();
      }
    }).catch(()=>{if(!warned){warned=true;opts.failed()}});
  }
  cleanup(()=>{serial++;flush()});
  function begin(next:string) {
    if(id===next)return;
    flush();id=next;serial++;last=0;restoringUntil=0;
  }
  async function restore(key:string,url:string,raw:()=>string){
    if(!/^https?:\/\//.test(url))return;
    const turn=++serial;
    try{
      const saved=await sipApi.readerPoint({url});
      if(!saved?.point || turn!==serial || opts.active()!==key)return;
      const hit=findPlace(raw(),saved.point);
      if(!hit){if(!saved.local)opts.missed();return}
      if(saved.point.fraction>0){
        restoringUntil=Date.now()+850;
        opts.reveal(hit.start,hit.end);
      }
    }catch{if(!warned){warned=true;opts.failed()}}
  }
  function record(key:string,url:string,raw:string,fraction:number,offset?:number) {
    if(!key || id!==key || !/^https?:\/\//.test(url)||raw.length<12)return;
    const stamp=Date.now();
    if(offset===undefined && stamp<restoringUntil)return;
    if(!last && fraction===0 && offset===undefined)return;
    serial++;
    const at=offset??Math.floor((raw.length-1)*fraction);
    const save=rememberPlace(raw,at,fraction);
    save.stamp=Math.max(stamp,last+1);
    last=save.stamp;
    queued={url,save};
    clearTimeout(timer);
    if(offset!==undefined) flush(true);
    else timer=setTimeout(flush,420);
  }
  return {begin,restore,record,interrupt:()=>{serial++},drag:()=>{serial++;restoringUntil=0},flush}
}
