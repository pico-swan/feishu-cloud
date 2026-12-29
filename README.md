# 飞书云端中继

供飞书空间版使用的独立中继服务。自建应用使用 `FEISHU_APP_TYPE=custom`，商店应用使用 `FEISHU_APP_TYPE=store`。通过部署环境配置对应的 App ID 和 App Secret。

商店应用的用户扫码登录继续使用设备授权。应用身份查询当前企业时，中继从飞书的 HTTP 回调接收 `app_ticket`，再使用当前登录用户的 `tenant_key` 获取该企业的租户令牌。请在飞书后台填写可访问的 `/events/webhook` 回调地址，并在中继设置 `FEISHU_VERIFICATION_TOKEN`。如果后台启用了回调加密，也需要设置 `FEISHU_ENCRYPT_KEY`。

新版客户端的扫码、网页版与安卓版可使用 OAuth 授权码。扫码先访问中继的 `/auth/oauth/authorize` 短链接，由中继跳转到与网页版相同的飞书授权页。将公开的 `/auth/oauth/callback` HTTPS 地址加到飞书开放平台的重定向 URL 白名单，并设置相同的 `FEISHU_OAUTH_REDIRECT_URI`。这两个路由的代理访问日志应省略查询参数，避免记录授权状态和授权码。完成授权后用户返回空间版，由客户端读取本次登录结果。

商店模式支持以机器人身份查看群聊消息和发送纯文本。请在飞书后台启用机器人能力，并为应用身份开通 `im:chat:readonly`、`im:message.group_msg` 和 `im:message:send_as_bot`。登录用户需要用户身份的 `im:chat:readonly`。将这些配置加入测试版本或随正式版本发布，然后把机器人加入目标群。中继会在每次读取或发送时检查登录用户和机器人是否都在群内。

逐项核对权限时以[飞书服务端 API 列表](https://open.feishu.cn/document/server-docs/api-call-guide/server-api-list)及对应接口文档为准。

自用版的豆包工作使用用户授权调用豆包 Agent OpenAPI。为同一个自建应用开通创建会话、提交会话事件和批量获取消息权限，配置豆包开放平台 IP 白名单，并更新用户授权。中继通过 `DOUBAO_APP_ID` 和 `DOUBAO_APP_SECRET` 启用该功能，豆包应用 ID 需与签发当前登录授权的 `FEISHU_APP_ID` 一致。通过空间版发送的对话会同步到该用户的豆包工作。详见[豆包 OpenAPI 调用流程](https://open.doubao.com/document/doubao-developer-guide/openapi-call-flow)。

1. 在服务器安装 Node.js 22.5 或更新版本，运行 `npm ci`。
2. 将 `.env.example` 复制为项目根目录的 `.env`，按中文提示填写现有凭证。也可以通过服务器环境变量注入同名配置，环境变量优先。
3. 运行 `npm start`。默认监听端口为 `8787`。访问 `GET /health`，确认 `ok` 为 `true`、`mode` 为 `live`、`storage.driver` 为 `sqlite`。

SQLite 数据库默认位于 `data/relay.db`。部署时将整个 `data/` 目录放在持久化磁盘上，或通过 `DATA_DIR` 指定持久化目录。

数据分别保存在 `sessions_live`（登录会话）、`docs_pins`（文档置顶）、`im_read`（会话已读进度）和 `im_scheduled`（定时消息）。从旧版升级时，中继会在启动时自动迁移 `kv` 表里的记录。

## Linux 开机启动

服务文件按以下部署方式配置。源码在 `/usr/local/nginx/feishu`，Node.js 22 在 `/usr/bin/node`，SQLite 数据在 `/var/lib/feishu-cloud`。用 `command -v node` 确认实际路径。若不同，请修改服务文件的 `ExecStart`。已有线上数据库时，启用服务前应保留现有 SQLite 数据目录，并相应调整 `DATA_DIR` 和服务用户的目录权限。

在服务器将仓库部署到 `/usr/local/nginx/feishu`，执行 `npm ci --omit=dev`，按上文配置 `.env`。Nginx 与服务在同一台机器时，可在 `.env` 中设置 `HOST=127.0.0.1`，保留 `PORT=8787`。

```sh
cd /usr/local/nginx/feishu
getent passwd feishu-relay >/dev/null || sudo useradd --system --user-group --no-create-home --shell /usr/sbin/nologin feishu-relay
sudo chown root:feishu-relay .env
sudo chmod 640 .env
sudo install -m 0644 deploy/feishu-cloud.service /etc/systemd/system/feishu-cloud.service
sudo systemctl daemon-reload
sudo systemctl enable --now feishu-cloud
sudo systemctl is-enabled feishu-cloud
sudo systemctl status feishu-cloud --no-pager
curl -fsS http://127.0.0.1:8787/health
curl -fsS https://meta-gate.cn/feishu/health
```

如果同端口已有手动启动的进程，先停止该进程，再由 systemd 启动中继。启动失败时用 `sudo journalctl -u feishu-cloud -n 100 --no-pager` 查看日志。

## 更新发布号

上传新版本后，在服务器项目目录执行以下命令。发布号采用北京时间 `YYYYMMDD-HHmm` 格式，通过健康接口的 `version` 字段查看。日常重启沿用上一次发布号。

```sh
cd /usr/local/nginx/feishu
npm run stamp:release
sudo systemctl restart feishu-cloud
curl -fsS https://meta-gate.cn/feishu/health
```

如果本机健康检查通过，但公网仍返回 502，检查 Nginx 的上游地址是否指向中继。公网使用 `/feishu/` 前缀时，Nginx 的 `proxy_pass http://127.0.0.1:8787/;` 末尾斜杠用于去掉该前缀。

如果 `/feishu/events/ws` 返回 426，在现有 HTTPS `server` 块中添加以下路由。已有同名路由时更新原配置。关闭这条路由的访问日志可避免记录查询参数里的会话令牌。

```nginx
location = /feishu/events/ws {
    proxy_pass http://127.0.0.1:8787/events/ws;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    access_log off;
}
```

使用与当前 Nginx 实例相同的配置运行 `nginx -t`，校验通过后重新加载。带 WebSocket 升级请求且未携带会话令牌时，中继应返回 401。有有效会话时，客户端应收到 101 并建立连接。
