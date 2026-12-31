# Notion 导出器（sip-plugin/v2 官方参考插件）

将 Sip 中的文章、单条/批量划线和书籍笔记一键写入指定 Notion 数据库。

## 配置步骤

1. 打开 [Notion Integrations](https://www.notion.so/my-integrations) 创建内部集成，复制 `secret_` 开头的 Token。
2. 打开目标 Notion 数据库，点击右上角 `...` -> **连接（Connections）**，添加刚刚创建的集成。
3. 复制数据库 URL 中的 32 位数据库 ID，填入插件设置。
4. 点击「测试连接」，提示连接成功后即可在文章、金句、电子书的导出菜单中使用。

## 权限说明

- 仅允许访问 `api.notion.com`。
- 无本地文件读写权限。
- Token 仅加密保存在本机 `plugin_secrets.json`，不向脚本日志打印。
