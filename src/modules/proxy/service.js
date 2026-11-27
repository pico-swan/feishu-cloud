import { createLogger } from '../../lib/logger.js';
import { feishuRequest } from '../../feishu/http.js';

const log = createLogger('proxy');

/**
 * 受控通用代理（能力地图「剩余 API」兜底）。
 *
 * 安全边界：
 *  - method 仅 GET/POST/PATCH/PUT/DELETE
 *  - path 必须以 /open-apis/<允许前缀> 开头，且前缀后是 '/' 或结尾（防 /immer 冒充 /im）
 *  - 拒绝 '..' 路径穿越、拒绝 '://' / '//' 绝对或协议相对 URL、拒绝反斜杠与控制字符
 *  - 多重 URL 解码后再校验一次（防 %2e%2e 等编码绕过）
 *  - 用配置的 openBase 拼装后，再解析 URL 断言协议为 http(s) 且 hostname 与 openBase 同源，
 *    彻底杜绝外部域名
 *  - 只透传飞书响应，绝不下发 app_secret；鉴权只用当前 session 的 user_access_token
 */

const ALLOWED_METHODS = new Set(['GET', 'POST', 'PATCH', 'PUT', 'DELETE']);
const ALLOWED_PREFIXES = [
  '/open-apis/im',
  '/open-apis/calendar',
  '/open-apis/task',
  '/open-apis/approval',
  '/open-apis/docx',
  '/open-apis/drive',
  '/open-apis/sheets',
  '/open-apis/bitable',
  '/open-apis/wiki',
  '/open-apis/contact',
  '/open-apis/suite',
  '/open-apis/search', // /search/v2/doc_wiki/search 全文检索，供端侧 /proxy/call 兜底调用
  '/open-apis/vc',
];

function assertSafePath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) {
    throw new Error('path 必须是非空字符串，形如 /open-apis/im/v1/chats');
  }
  // 逐层解码检查，防 %2e%2e / %252e 等编码绕过
  const variants = [rawPath];
  let cur = rawPath;
  for (let i = 0; i < 3; i++) {
    try {
      const next = decodeURIComponent(cur);
      if (next === cur) break;
      variants.push(next);
      cur = next;
    } catch {
      // 非法百分号编码直接拒绝
      throw new Error('path 含非法的 URL 编码');
    }
  }

  for (const p of variants) {
    if (!p.startsWith('/open-apis/')) {
      throw new Error('path 必须以 /open-apis/ 开头');
    }
    if (p.includes('..')) {
      throw new Error('path 不允许包含 ..（路径穿越）');
    }
    if (p.includes('://') || p.startsWith('//')) {
      throw new Error('path 不允许包含外部 URL 或协议相对地址');
    }
    if (p.includes('\\') || /[\r\n\u0000-\u001f]/.test(p)) {
      throw new Error('path 含非法字符');
    }
    if (p.includes('?') || p.includes('#')) {
      throw new Error('path 不允许内嵌 query 或 fragment，请分别用 query / body 字段');
    }
  }

  const hit = ALLOWED_PREFIXES.some((prefix) => rawPath === prefix || rawPath.startsWith(`${prefix}/`));
  if (!hit) {
    throw new Error(`path 前缀不在白名单内，允许：${ALLOWED_PREFIXES.join(', ')}`);
  }
  return rawPath;
}

export class ProxyService {
  constructor({ auth, cfg }) {
    this.auth = auth;
    this.cfg = cfg;
  }

  get isMock() {
    return this.cfg.mock || this.cfg.mockModules?.has('proxy');
  }

  /** POST /proxy/call —— 受控透传剩余飞书 API */
  async call(session, input = {}) {
    const method = String(input.method ?? 'GET').toUpperCase();
    if (!ALLOWED_METHODS.has(method)) {
      throw new Error(`method 仅允许 GET/POST/PATCH/PUT/DELETE，收到：${method}`);
    }
    const path = assertSafePath(input.path);
    const query = input.query && typeof input.query === 'object' && !Array.isArray(input.query)
      ? input.query
      : {};
    const hasBody = input.body !== undefined && input.body !== null;

    // 拼装后再做一次同源断言，兜住 openBase 配置异常或路径拼接被滥用
    const target = new URL(`${this.cfg.openBase}${path}`);
    const base = new URL(this.cfg.openBase);
    if (!['http:', 'https:'].includes(target.protocol) || target.host !== base.host) {
      throw new Error('目标地址不在允许的飞书域名内');
    }

    if (this.isMock) {
      log.debug(`mock 代理 ${method} ${path}`);
      return {
        ok: true,
        code: 0,
        data: { mock: true, echo: { method, path, query, body: input.body ?? null } },
        _relay: { method, path, at: Date.now() },
        mock: true,
        fetchedAt: Date.now(),
      };
    }

    // 只用当前 session 的 user_access_token；绝不接触 app_secret
    const token = await this.auth.getFreshAccessToken(session);
    const res = await feishuRequest(target.toString(), {
      method,
      headers: { Authorization: `Bearer ${token}` },
      ...(Object.keys(query).length ? { query } : {}),
      ...(hasBody ? { body: input.body } : {}),
    });

    return {
      ...(res && typeof res === 'object' ? res : { raw: res }),
      _relay: { method, path, at: Date.now() },
    };
  }
}
