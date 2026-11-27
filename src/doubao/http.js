import { createLogger } from '../lib/logger.js';
import { config } from '../config.js';

const log = createLogger('doubao-http');
const TIMEOUT_MS = 20_000;

/**
 * 豆包 SDK 的 HTTP 底座。
 *
 * 和飞书那块（`src/feishu/http.js`）是并列的两块 SDK：
 * 飞书走 open.feishu.cn、认证用 tenant/user access token；豆包走 open.doubao.com、
 * 认证用豆包开放平台换到的 user_access_token（见 `./auth.js`）。
 * 两块的错误体形状一样（{ code, msg } / { error, error_description }），所以这里共用一套映射。
 */
export class DoubaoError extends Error {
  constructor(message, { httpStatus, code, type, payload } = {}) {
    super(message);
    this.name = 'DoubaoError';
    this.httpStatus = httpStatus;
    this.code = code;
    this.type = type;
    this.payload = payload;
  }
}

function normalizeError(httpStatus, body) {
  if (body && typeof body === 'object') {
    if (typeof body.error === 'string') {
      return new DoubaoError(body.error_description ?? body.error, {
        httpStatus,
        type: body.error,
        payload: body,
      });
    }
    if (typeof body.code === 'number' && body.code !== 0) {
      const violations = body.error?.permission_violations?.map((v) => v.subject).filter(Boolean);
      const hint = violations?.length ? `（缺权限：${violations.join(', ')}）` : '';
      return new DoubaoError(`${body.msg ?? 'unknown'}${hint}`, {
        httpStatus,
        code: body.code,
        payload: body,
      });
    }
  }
  return new DoubaoError(`HTTP ${httpStatus}`, { httpStatus, payload: body });
}

/**
 * 调一次豆包 OpenAPI。
 *
 * @param {string} path 以 /open-apis 开头的路径，例如 `/open-apis/agent/v1/sessions`
 * @param {object} opts
 * @param {string} [opts.token] user_access_token，不给就只读 config（mock 模式）
 * @param {'GET'|'POST'|'PUT'|'DELETE'} [opts.method]
 * @param {object} [opts.query]
 * @param {object} [opts.body]
 */
export async function doubaoRequest(path, { method = 'GET', token = '', query, body } = {}) {
  if (!path.startsWith('/open-apis/')) {
    throw new DoubaoError(`豆包接口路径必须以 /open-apis/ 开头：${path}`);
  }
  const target = new URL(path, config.doubaoBase);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') target.searchParams.set(k, String(v));
    }
  }

  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const init = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json; charset=utf-8';
    init.body = JSON.stringify(body);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let res;
  let text;
  try {
    res = await fetch(target, { ...init, signal: controller.signal });
    text = await res.text();
  } catch (err) {
    if (err.name === 'AbortError') throw new DoubaoError(`请求超时：${target.pathname}`, { httpStatus: 0 });
    throw new DoubaoError(`网络错误：${err.message}`, { httpStatus: 0 });
  } finally {
    clearTimeout(timer);
  }

  let parsed;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { raw: text };
  }

  if (!res.ok) {
    const err = normalizeError(res.status, parsed);
    log.debug(`${method} ${target.pathname} 失败`, { status: res.status, error: err.message });
    throw err;
  }
  if (parsed && typeof parsed.code === 'number' && parsed.code !== 0) {
    throw normalizeError(res.status, parsed);
  }
  return parsed;
}
