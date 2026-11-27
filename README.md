# 飞书云端中继

供飞书空间版使用的独立中继服务。开发、测试和服务器部署都使用「测试企业-1」对应的同一套飞书自建应用凭证。

1. 在服务器安装 Node.js 22.5 或更新版本，运行 `npm ci`。
2. 将 `.env.example` 复制为项目根目录的 `.env`，按中文提示填写现有凭证。也可以通过服务器环境变量注入同名配置，环境变量优先。
3. 运行 `npm start`。默认监听端口为 `8787`。访问 `GET /health`，确认 `ok` 为 `true`、`mode` 为 `live`、`storage.driver` 为 `sqlite`。

SQLite 数据库默认位于 `data/relay.db`。部署时将整个 `data/` 目录放在持久化磁盘上，或通过 `DATA_DIR` 指定持久化目录。
