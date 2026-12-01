import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, describeConfig } from './config.js';
import { createLogger } from './lib/logger.js';
import { FeishuError } from './feishu/http.js';
import { createModules } from './modules/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const capabilitiesFile = path.join(__dirname, 'capabilities.json');
const releaseFile = path.join(config.root, '.release-version');
const releaseVersion = fs.existsSync(releaseFile) ? fs.readFileSync(releaseFile, 'utf8').trim() : null;

const log = createLogger('relay');
const startedAt = Date.now();

const app = express();
app.disable('x-powered-by');
// 图片/文件走 base64 上传，20MB 文件约 27MB 的 JSON，所以要放宽
app.use(express.json({ limit: '30mb' }));

app.use((req, res, next) => {
  const t0 = process.hrtime.bigint();
  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    log.debug(`${req.method} ${req.path} ${res.statusCode} ${ms.toFixed(1)}ms`);
  });
  next();
});

const { auth, modules, events, eventsModule, stores } = createModules();

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    mode: config.mock ? 'mock' : 'live',
    version: releaseVersion,
    uptimeSec: Math.round((Date.now() - startedAt) / 1000),
    modules: modules.map((m) => m.name),
    // 存储驱动与库文件：换库/回退 JSON 时一眼能看出来当前用的是什么
    storage: { driver: config.storeDriver, db: config.storeDbPath, sessions: auth.store.kind },
    auth: auth.stats(),
  });
});

/** 端侧「全部功能」面板的能力清单。纯元数据，不带登录态也能读 */
app.get('/capabilities', (_req, res) => {
  try {
    res.json(JSON.parse(fs.readFileSync(capabilitiesFile, 'utf8')));
  } catch (err) {
    log.error('读取能力清单失败', err);
    res.status(500).json({ error: 'internal_error', message: '能力清单未生成，请运行 node scripts/gen-capabilities.mjs' });
  }
});

/** 端首次联调时用得着：一眼看到自己在跟什么环境说话 */
app.get('/', (req, res) => {
  res.json({
    service: 'feishu-spatial-relay',
    version: releaseVersion,
    ...describeConfig(),
    endpoints: modules.flatMap((m) => m.routes ?? [`${m.path}/*`]),
  });
});

for (const m of modules) {
  app.use(m.path, m.router);
  log.info(`挂载模块 ${m.name} -> ${m.path}`);
}

app.use((req, res) => {
  res.status(404).json({ error: 'not_found', path: req.originalUrl });
});

app.use((err, req, res, _next) => {
  if (err instanceof FeishuError) {
    // 缺权限时把 permission_violations 透出来，端侧能直接提示去补授权
    log.warn(`飞书接口错误 ${req.method} ${req.path}: ${err.message}`);

    /**
     * 99991679 = 用户授权里没有这个 scope。
     * 这不是「出错了」，是「该让用户重扫一次码了」，单独给一个状态码，
     * 端侧才能把「去重新登录」和「稍后重试」区分开。
     */
    if (err.code === 99991679) {
      return res.status(403).json({
        error: 'need_reauth',
        message: '当前登录态缺少所需权限，请重新登录授权',
        code: err.code,
        required: err.payload?.error?.permission_violations ?? [],
      });
    }

    return res.status(502).json({
      error: 'feishu_error',
      // 把飞书业务错误码一起拼进 message：端侧 RelayException 只解析 message，
      // 不带 code 的话用户只能看到「Invalid parameter」，看不出是 1063001 还是 99992402
      message: err.code ? `飞书 ${err.code}：${err.message}` : err.message,
      code: err.code,
      type: err.type,
      detail: err.payload,
    });
  }
  log.error(`未处理异常 ${req.method} ${req.path}`, err);
  res.status(500).json({ error: 'internal_error', message: err?.message ?? 'unknown' });
});

const server = app.listen(config.port, config.host, () => {
  const info = describeConfig();
  log.info(`中继已启动 http://${config.host}:${config.port}  mode=${info.mode}  version=${releaseVersion ?? '未标记'}`);
  // 尽力而为：连不上飞书长连接也不影响 webhook + 端侧 WS 扇出
  events.startLiveChannel();
});

// 端侧事件订阅走 HTTP upgrade，挂在 http server 上而不是 express 路由上
eventsModule.attach(server);

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    log.info(`收到 ${sig}，关闭中…`);
    events.stop().finally(() =>
      server.close(() => {
        for (const store of stores) store.close();
        process.exit(0);
      }),
    );
  });
}

export { app };
