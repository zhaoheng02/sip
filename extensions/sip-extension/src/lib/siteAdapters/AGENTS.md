# extensions/sip-extension/src/lib/siteAdapters/
> L2 | Parent: ../AGENTS.md

index.ts: 按 URL 派发正文定位、剪藏和标题清理。区分主帖地址和选区。向 bilingualExporter 返回已选正文。
x.ts: 用状态链接的编号识别主帖。读取站点标记或带语言和方向的正文块。元数据须与当前帖子一致。提取连续自回复、配图与视频封面。
wechat.ts: 从文章正文恢复标题、引文、代码和图注。保留视频地址与封面。
zhihu.ts: 清理专栏和回答的互动控件。恢复外链、公式和原图。

[PROTOCOL]: Update this header on change, then check AGENTS.md
