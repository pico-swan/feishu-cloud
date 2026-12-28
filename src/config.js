import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

// 项目根目录的 .env 仅补充配置，服务器注入的同名变量优先。
const envFile = path.join(root, '.env');
if (fs.existsSync(envFile)) {
  process.loadEnvFile(envFile);
}

function credential(name) {
  const value = process.env[name]?.trim() ?? '';
  return value.startsWith('请填写') ? '' : value;
}

const appId = credential('FEISHU_APP_ID');
const appSecret = credential('FEISHU_APP_SECRET');
const appType = process.env.FEISHU_APP_TYPE?.trim() || 'custom';
if (appType !== 'custom' && appType !== 'store') {
  throw new Error('FEISHU_APP_TYPE 必须为 custom 或 store');
}
if (!appId || !appSecret) {
  throw new Error('请配置全息工作 的 FEISHU_APP_ID 和 FEISHU_APP_SECRET');
}
const doubaoAppId = credential('DOUBAO_APP_ID');
const doubaoAppSecret = credential('DOUBAO_APP_SECRET');
// 当前商店应用的用户身份权限目录不提供这四项。
const unavailableStoreScopes = new Set([
  'drive:file:favorite',
  'im:message.group_msg:get_as_user',
  'im:message.p2p_msg:get_as_user',
  'im:message.send_as_user',
]);

export const config = {
  root,
  port: Number(process.env.PORT ?? 8787),
  host: process.env.HOST ?? '0.0.0.0',

  // 云端部署统一使用全息工作应用的真实飞书接口。
  mock: false,
  mockModules: new Set(),

  appId,
  appSecret,
  appType,
  oauthRedirectUri: credential('FEISHU_OAUTH_REDIRECT_URI'),

  accountsBase: process.env.FEISHU_ACCOUNTS_BASE ?? 'https://accounts.feishu.cn',
  openBase: process.env.FEISHU_OPEN_BASE ?? 'https://open.feishu.cn',

  /**
   * 云端第二块 SDK：豆包 OpenAPI。
   *
   * 豆包和飞书是并列的两块：飞书的接口在 open.feishu.cn，豆包的在 open.doubao.com，
   * 但豆包认的凭证就是飞书 store 应用授权拿到的 user_access_token，
   * 所以这里只需要额外的应用凭证（用于判断是否已接入 + 后台权限归属），
   * token 本身仍然由 AuthService 统一管。
   */
  doubaoAppId,
  doubaoAppSecret,
  doubaoBase: process.env.DOUBAO_OPEN_BASE ?? 'https://open.doubao.com',
  doubaoMock: !doubaoAppId || !doubaoAppSecret,

  /**
   * offline_access 是拿到 refresh_token 的前提，漏了它用户每 2 小时就要重扫一次码。
   *
   * 这里按能力地图把所有子系统要用的 scope 都列上。注意飞书对开发者后台「权限管理」
   * 里没开通的 scope 是静默丢弃的：想要哪个能力，必须先在后台开通并重新扫码授权，
   * 光改这个默认值没用。具体缺少哪个 scope，接口会返回 99991679 + permission_violations，
   * 中继统一转成 403 need_reauth，端侧据此提示重新登录。
   */
  scopes: [...new Set([
      'offline_access',
      'contact:user.base:readonly',
      'contact:contact.base:readonly',
      'im:chat:readonly',
      'im:chat.announcement:read',
      'im:chat.announcement:write_only',
      'im:message',
      'im:message:readonly',
      'im:message.group_msg:get_as_user',
      'im:message.p2p_msg:get_as_user',
      'im:resource',
      'calendar:calendar',
      'calendar:calendar:readonly',
      'vc:room',
      'task:task:read',
      'task:task:write',
      'task:tasklist:read',
      'task:tasklist:write',
      'approval:approval',
      'approval:approval:readonly',
      'drive:drive',
      'drive:drive:readonly',
      'drive:drive:version',
      'drive:file:favorite',
      'docx:document',
      'docx:document:readonly',
      'docx:document.block:convert',
      'sheets:spreadsheet',
      'sheets:spreadsheet:readonly',
      'bitable:app',
      'bitable:app:readonly',
      'base:form:update',
      'wiki:wiki',
      'wiki:wiki:readonly',
      'search:docs:read',
      ...(process.env.FEISHU_SCOPES ?? '').split(/[\s,]+/).filter(Boolean),
  ])].filter((scope) => appType !== 'store' || !unavailableStoreScopes.has(scope)),

  /** 飞书事件订阅的校验配置。没配就跳过校验，webhook / WS 扇出仍可用。 */
  encryptKey: credential('FEISHU_ENCRYPT_KEY'),
  verificationToken: credential('FEISHU_VERIFICATION_TOKEN'),

  dataDir: process.env.DATA_DIR ?? path.join(root, 'data'),

  /**
   * 持久化驱动：sqlite（默认）| json。
   *
   * 默认走 SQLite（node:sqlite 内置，零依赖）：sessionToken 单条 upsert 落库，
   * 不再靠「定时全量重写一个 JSON 文件」，多进程共用一个库也不会互相覆盖。
   * 老的 *.json 会在首次启动时一次性导入并改名为 .json.migrated（留档不删）。
   * Node < 22.5 没有 node:sqlite，会自动回退 JSON 并在日志里说明。
   */
  storeDriver: (process.env.STORE_DRIVER ?? 'sqlite').toLowerCase() === 'json' ? 'json' : 'sqlite',
  /** SQLite 的库文件；默认 data/relay.db（WAL 模式，同目录会多出 -wal/-shm） */
  storeDbPath: process.env.STORE_DB ?? path.join(process.env.DATA_DIR ?? path.join(root, 'data'), 'relay.db'),

  /**
   * 飞书日程接口只认 unix 秒、不带时区，所以「今天」的边界必须在服务端算。
   * 默认 +08:00（480 分钟），改这里就能整体切时区，端侧不用跟着改。
   */
  tzOffsetMinutes: Number(process.env.TZ_OFFSET_MIN ?? 480),

  /** 端侧会话（我们自己的 sessionToken）有效期 */
  sessionTtlMs: Number(process.env.SESSION_TTL_MS ?? 30 * 24 * 3600 * 1000),
  /** user_access_token 提前多久刷新 */
  refreshAheadMs: Number(process.env.REFRESH_AHEAD_MS ?? 5 * 60 * 1000),
  /** mock 模式下模拟用户确认的延时 */
  mockApproveDelayMs: Number(process.env.MOCK_APPROVE_DELAY_MS ?? 8000),
};

export function describeConfig() {
  return {
    mode: config.mock ? 'mock' : 'live',
    appType: config.appType,
    port: config.port,
    appId: config.appId ? `${config.appId.slice(0, 8)}…` : '(未配置)',
    scopes: config.scopes,
    accountsBase: config.accountsBase,
    openBase: config.openBase,
    storage: { driver: config.storeDriver, db: config.storeDbPath },
    events: {
      webhookVerified: Boolean(config.verificationToken),
      encrypted: Boolean(config.encryptKey),
    },
    doubao: {
      configured: Boolean(config.doubaoAppId && config.doubaoAppSecret),
      base: config.doubaoBase,
    },
  };
}
