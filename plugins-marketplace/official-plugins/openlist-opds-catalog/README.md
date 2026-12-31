# OpenList / OPDS 书库浏览器（sip-plugin/v2 官方参考插件）

支持两种自建/公开书库接入方式：

1. **OpenList / AList 网盘聚合**：填写你的实例地址（如 `http://127.0.0.1:5244`）及可选 Token，在 Sip 内直接浏览网盘目录、搜索并一键导入电子书到书架。
2. **OPDS 1.2 标准书库**：兼容 Calibre 内容服务器、Calibre-Web、Kavita、Komga、Project Gutenberg、Standard Ebooks。

## 权限说明

- `localNetwork: true`：用于连接你自己的 NAS / 局域网书库。
- `domains: ["*"]`：因为自建服务域名因人而异，安装前请确认仅连接你信任的地址。
- 无本地文件读写权限，下载的书籍由 Sip 宿主隔离保存并校验后导入书架。
