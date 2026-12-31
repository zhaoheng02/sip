# Sip 社区插件市场边缘服务（Cloudflare Worker + D1）

提供国内友好的 `registry.json` CDN 缓存代理、隐私友好的按日去重浏览量/安装量统计（`/stats.json`）、以及合规举报接口（`/api/report`）。

## 部署步骤

```bash
# 1. 创建 D1 数据库并初始化表结构
cf d1 create sip_plugin_metrics
cf d1 execute sip_plugin_metrics --file=schema.sql

# 2. 将输出的 database_id 填入 wrangler.toml，然后部署
cf deploy
```

> 若使用 Wrangler，也可直接执行 `npx wrangler deploy`。
