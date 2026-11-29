import { createLogger } from '../lib/logger.js';

const log = createLogger('feishu-http');
const TIMEOUT_MS = 15_000;

export class FeishuError extends Error {
  constructor(message, { httpStatus, code, type, payload } = {}) {
    super(message);
    this.name = 'FeishuError';
    this.httpStatus = httpStatus;
    this.code = code;
    this.type = type;
    this.payload = payload;
  }
}

/**
 * 飞书两类错误体都要认：
 *  - OpenAPI 风格：{ code: 99991679, msg, error: { log_id, permission_violations } }
 *  - OAuth  风格：{ error: 'authorization_pending', error_description }
 */
function normalizeError(httpStatus, body) {
  if (body && typeof body === 'object') {
    if (typeof body.error === 'string') {
      return new FeishuError(body.error_description ?? body.error, {
        httpStatus,
        type: body.error,
        payload: body,
      });
    }
    if (typeof body.code === 'number' && body.code !== 0) {
      const violations = body.error?.permission_violations
        ?.map((v) => v.subject)
        .filter(Boolean);
      const hint = violations?.length ? `（缺权限：${violations.join(', ')}）` : '';
      return new FeishuError(`${body.msg ?? 'unknown'}${hint}`, {
        httpStatus,
        code: body.code,
        payload: body,
      });
    }
  }
  return new FeishuError(`HTTP ${httpStatus}`, { httpStatus, payload: body });
}

/**
 * @param {string} url
 * @param {object} opts
 * @param {'json'|'form'|'multipart'|'none'} [opts.bodyType]
 */
export async function feishuRequest(url, { method = 'GET', headers = {}, body, bodyType = 'json', query, timeoutMs = TIMEOUT_MS } = {}) {
  const target = new URL(url);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) target.searchParams.set(k, String(v));
    }
  }

  const init = { method, headers: { Accept: 'application/json', ...headers } };
  if (body !== undefined) {
    if (bodyType === 'multipart') {
      init.body = body;
    } else if (bodyType === 'form') {
      init.headers['Content-Type'] = 'application/x-www-form-urlencoded';
      init.body = new URLSearchParams(
        Object.entries(body).filter(([, v]) => v !== undefined && v !== null),
      ).toString();
    } else {
      init.headers['Content-Type'] = 'application/json; charset=utf-8';
      init.body = JSON.stringify(body);
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  let text;
  try {
    res = await fetch(target, { ...init, signal: controller.signal });
    text = await res.text();
  } catch (err) {
    clearTimeout(timer);
    if (err.name === 'AbortError') throw new FeishuError(`请求超时：${target.pathname}`, { httpStatus: 0 });
    throw new FeishuError(`网络错误：${err.message}`, { httpStatus: 0 });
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

  // 部分接口 200 也可能带业务错误码
  if (parsed && typeof parsed.code === 'number' && parsed.code !== 0) {
    throw normalizeError(res.status, parsed);
  }
  return parsed;
}
