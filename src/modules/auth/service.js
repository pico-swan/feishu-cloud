import crypto from 'node:crypto';
import { config } from '../../config.js';
import { createLogger } from '../../lib/logger.js';
import { createStore } from '../../lib/store.js';
import { feishuRequest, FeishuError } from '../../feishu/http.js';
import { StoreTokenService } from '../../feishu/store-token.js';
import { createLiveProvider } from './device-flow.js';
import { createMockProvider } from './mock.js';

const log = createLogger('auth');

/** 端侧看到的状态。notice 是瞬态提示，不影响 status */
export const DeviceStatus = Object.freeze({
  PENDING: 'pending',
  AUTHORIZED: 'authorized',
  DENIED: 'denied',
  EXPIRED: 'expired',
  ERROR: 'error',
});

const randomToken = () => crypto.randomBytes(32).toString('base64url');

/** 「切换机构」做不到的原因，原样透给端侧展示，不包装成假入口 */
const SWITCH_UNAVAILABLE = Object.freeze({
  available: false,
  reason:
    '飞书开放平台没有「列出用户所属机构」或「切换机构」的接口（tenant/v2/tenant/list 实测 404）。' +
    'user_access_token 只在签发它的机构内有效，换机构只能用目标机构的账号重新登录，' +
    '并且本应用需要先在该机构安装。',
});

export class AuthService {
  constructor({ provider, store, cfg = config } = {}) {
    this.cfg = cfg;
    this.provider = provider ?? (cfg.mock ? createMockProvider(cfg) : createLiveProvider(cfg));
    this.storeTokens = cfg.appType === 'store' ? new StoreTokenService(cfg) : null;
    // mock 与 live 分开落库：否则联调时留下的假会话会被真实环境当成有效登录态加载
    const storeName = this.storeTokens ? 'sessions-store' : `sessions-${cfg.mock ? 'mock' : 'live'}`;
    this.store = store ?? createStore(storeName, { cfg });
    for (const [token, session] of this.store.entries()) {
      if (!session) continue;
      const { clientInfo, lastSeenAt, unionId, enName, ...current } = session;
      if ([clientInfo, lastSeenAt, unionId, enName].some((value) => value !== undefined)) {
        this.store.set(token, current);
      }
    }

    /** 进行中的授权流程，只存在内存里，短命 */
    this.deviceSessions = new Map();
    this.oauthAttempts = new Map();
    this.oauthRedirectUri = cfg.oauthRedirectUri ? new URL(cfg.oauthRedirectUri) : null;
    if (this.oauthRedirectUri && (this.oauthRedirectUri.protocol !== 'https:' ||
        this.oauthRedirectUri.username || this.oauthRedirectUri.password ||
        this.oauthRedirectUri.search || this.oauthRedirectUri.hash ||
        !this.oauthRedirectUri.pathname.endsWith('/auth/oauth/callback'))) {
      throw new Error('FEISHU_OAUTH_REDIRECT_URI 必须是指向 /auth/oauth/callback 的 HTTPS 地址');
    }
    /** token -> Promise，用于并发刷新去重 */
    this.refreshing = new Map();
    this.sessionEndListeners = new Set();
    /** 应用身份的 tenant_access_token 及其过期时间（进程级缓存） */
    this.tenantToken = '';
    this.tenantExpiresAt = 0;
    this.tenantPending = null;
    /** 机构信息缓存（{ data, expiresAt }），机构名不常变 */
    this.tenantCache = new Map();
  }

  /** ① 端发起登录：拿到短码与二维码链接 */
  async startDeviceLogin() {
    const device = await this.provider.startDeviceAuthorization();
    const sessionId = randomToken();

    const record = {
      sessionId,
      deviceCode: device.deviceCode,
      userCode: device.userCode,
      verificationUri: device.verificationUri,
      verificationUriComplete: device.verificationUriComplete,
      interval: device.interval,
      expiresAt: Date.now() + device.expiresIn * 1000,
      status: DeviceStatus.PENDING,
      notice: null,
      requestedScopes: [...this.cfg.scopes],
      sessionToken: null,
      error: null,
      finished: false,
      timer: null,
      createdAt: Date.now(),
    };
    this.deviceSessions.set(sessionId, record);
    let oauthUri;
    let oauthQrUri;
    if (this.oauthRedirectUri && this.provider.exchangeAuthorizationCode) {
      const state = randomToken();
      const verifier = randomToken();
      record.oauthState = state;
      const authorize = new URL('/open-apis/authen/v1/authorize', this.cfg.accountsBase);
      authorize.search = new URLSearchParams({
        client_id: this.cfg.appId,
        response_type: 'code',
        redirect_uri: this.oauthRedirectUri.href,
        scope: this.cfg.scopes.join(' '),
        state,
        code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
      });
      oauthUri = authorize.href;
      this.oauthAttempts.set(state, { record, verifier, oauthUri });
      const shortUrl = new URL('authorize', this.oauthRedirectUri);
      shortUrl.searchParams.set('state', state);
      oauthQrUri = shortUrl.href;
    }

    log.info(`发起设备授权 interval=${record.interval}s`);
    this.#runPoller(record);

    return {
      sessionId,
      userCode: record.userCode,
      verificationUri: record.verificationUri,
      verificationUriComplete: record.verificationUriComplete,
      oauthUri,
      oauthQrUri,
      expiresIn: device.expiresIn,
      interval: record.interval,
    };
  }

  getOAuthAuthorizationUrl(state) {
    const attempt = typeof state === 'string' ? this.oauthAttempts.get(state) : null;
    if (!attempt || attempt.record.finished || attempt.record.notice === 'finishing' ||
        Date.now() >= attempt.record.expiresAt) return null;
    return attempt.oauthUri;
  }

  /** 浏览器或飞书客户端以授权码完成当前登录。 */
  async completeOAuthLogin({ state, code, error }) {
    const attempt = typeof state === 'string' ? this.oauthAttempts.get(state) : null;
    if (!attempt || attempt.record.finished || attempt.record.notice === 'finishing' ||
        Date.now() >= attempt.record.expiresAt) return false;
    if (error !== 'access_denied' && (typeof code !== 'string' || !code)) return false;

    const { record, verifier } = attempt;
    this.oauthAttempts.delete(state);
    if (error === 'access_denied') {
      this.#finish(record, DeviceStatus.DENIED, '用户拒绝了授权');
      return false;
    }
    record.oauthExchanging = true;
    record.notice = 'finishing';
    clearTimeout(record.timer);
    record.timer = null;
    try {
      const tokens = await this.provider.exchangeAuthorizationCode(code, verifier, this.oauthRedirectUri.href);
      await this.#onAuthorized(record, tokens);
      return true;
    } catch (err) {
      log.warn(`OAuth 授权码登录失败 code=${err instanceof FeishuError ? err.code ?? 'unknown' : 'unknown'}`);
      this.#finish(record, DeviceStatus.ERROR, '飞书授权未完成，请回到空间版重试');
      return false;
    }
  }

  /** ② 端轮询：只查内存状态，不会打到飞书 */
  getDeviceStatus(sessionId) {
    const record = this.deviceSessions.get(sessionId);
    if (!record) {
      return { status: DeviceStatus.EXPIRED, message: '会话不存在或已结束' };
    }

    if (record.status === DeviceStatus.PENDING && record.notice !== 'finishing' && Date.now() > record.expiresAt) {
      this.#finish(record, DeviceStatus.EXPIRED, '授权超时');
    }

    const base = { status: record.status, interval: record.interval, notice: record.notice };
    if (record.status === DeviceStatus.AUTHORIZED) {
      const session = this.getSessionByToken(record.sessionToken);
      if (!session) return { status: DeviceStatus.EXPIRED, message: '会话不存在或已结束' };
      return {
        ...base,
        sessionToken: session.token,
        user: publicUser(session),
      };
    }
    if (record.error) return { ...base, message: record.error };
    return base;
  }

  /**
   * 后台轮询飞书 token 端点。放在服务端做而不是让端来轮询：
   * 多台设备同时轮询同一个 device_code 会触发 slow_down，而且端侧不该碰 app_secret。
   */
  #runPoller(record) {
    let intervalMs = record.interval * 1000;

    const schedule = () => {
      if (record.finished || record.oauthExchanging) return;
      record.timer = setTimeout(tick, intervalMs);
      record.timer.unref?.();
    };

    const tick = async () => {
      if (record.finished) return;
      if (Date.now() > record.expiresAt) {
        this.#finish(record, DeviceStatus.EXPIRED, '授权超时');
        return;
      }

      try {
        const tokens = await this.provider.pollDeviceToken(record.deviceCode);
        if (record.finished || record.oauthExchanging) return;
        record.notice = 'finishing';
        await this.#onAuthorized(record, tokens);
        return;
      } catch (err) {
        if (record.finished || record.oauthExchanging) return;
        const type = err instanceof FeishuError ? (err.type ?? '') : '';

        if (type === 'authorization_pending') {
          record.notice = null;
        } else if (type === 'slow_down') {
          // 飞书要求放慢：加间隔，但只作为提示透传，不改变 status，也不能中断循环
          intervalMs += 2000;
          record.interval = Math.ceil(intervalMs / 1000);
          record.notice = 'slow_down';
          log.warn(`收到 slow_down，轮询间隔调整为 ${record.interval}s`);
        } else if (type === 'access_denied') {
          this.#finish(record, DeviceStatus.DENIED, '用户拒绝了授权');
          return;
        } else if (type === 'expired_token') {
          this.#finish(record, DeviceStatus.EXPIRED, '授权码已过期');
          return;
        } else {
          log.error('轮询 token 失败', err.message ?? err);
          this.#finish(record, DeviceStatus.ERROR, err.message ?? String(err));
          return;
        }
      }
      schedule();
    };

    schedule();
  }

  async #onAuthorized(record, tokens) {
    const profile = await this.provider.getUserInfo(tokens.accessToken);
    if (this.storeTokens && !profile.tenantKey) throw new FeishuError('飞书登录未返回租户标识');
    const session = {
      token: randomToken(),
      ...publicUser(profile),
      appId: this.cfg.appId,
      accessToken: tokens.accessToken,
      accessExpiresAt: Date.now() + tokens.accessExpiresIn * 1000,
      refreshToken: tokens.refreshToken,
      refreshExpiresAt: tokens.refreshExpiresIn ? Date.now() + tokens.refreshExpiresIn * 1000 : 0,
      scope: tokens.scope,
      requestedScopes: record.requestedScopes,
      createdAt: Date.now(),
    };

    // 同一用户重新登录时作废旧会话，避免 refresh_token 多份并存
    for (const [token, existing] of this.store.entries()) {
      if (existing.openId === session.openId && existing.tenantKey === session.tenantKey &&
          (!existing.appId || existing.appId === session.appId)) {
        this.logout(token);
      }
    }

    this.oauthAttempts.delete(record.oauthState);
    this.store.set(session.token, session);
    record.sessionToken = session.token;
    record.status = DeviceStatus.AUTHORIZED;
    record.notice = null;
    record.finished = true;
    if (record.timer) clearTimeout(record.timer);
    record.timer = null;
    // 终态保留一小段时间，让端下一次轮询能读到 sessionToken
    setTimeout(() => this.deviceSessions.delete(record.sessionId), 60_000).unref?.();
    log.info(`登录成功 ${profile.name} (${profile.openId})`);
  }

  #finish(record, status, message) {
    this.oauthAttempts.delete(record.oauthState);
    record.status = status;
    record.error = message ?? null;
    record.notice = null;
    record.finished = true;
    if (record.timer) clearTimeout(record.timer);
    record.timer = null;
    setTimeout(() => this.deviceSessions.delete(record.sessionId), 60_000).unref?.();
  }

  /** ③ 端后续请求的鉴权 */
  getSessionByToken(token) {
    if (!token) return null;
    const session = this.store.get(token);
    if (!session) return null;
    if (session.appId ? session.appId !== this.cfg.appId : this.storeTokens) return null;
    if (Date.now() - session.createdAt > this.cfg.sessionTtlMs) {
      this.logout(token);
      return null;
    }
    return session;
  }

  /**
   * 拿一个保证有效的 user_access_token。
   * 提前 5 分钟刷新，并对同一 token 的并发刷新做去重。
   */
  async getFreshAccessToken(session) {
    // 同一个请求里的后续调用可能仍拿着刷新前的会话快照。
    // 飞书的 refresh token 会轮换，必须先读回该会话的最新凭据。
    session = this.getSessionByToken(session.token);
    if (!session) throw new FeishuError('会话已结束，请重新登录');
    if (session.accessExpiresAt - Date.now() > this.cfg.refreshAheadMs) {
      return session.accessToken;
    }
    if (this.refreshing.has(session.token)) {
      return this.refreshing.get(session.token);
    }

    const task = (async () => {
      if (!session.refreshToken) throw new FeishuError('缺少 refresh_token，需要重新登录');
      if (session.refreshExpiresAt && Date.now() > session.refreshExpiresAt) {
        this.logout(session.token);
        throw new FeishuError('refresh_token 已过期，需要重新登录');
      }
      log.info(`刷新 user_access_token (openId=${session.openId})`);
      const tokens = await this.provider.refreshUserToken(session.refreshToken);
      if (!this.getSessionByToken(session.token)) throw new FeishuError('会话已结束，请重新登录');
      const updated = {
        ...session,
        accessToken: tokens.accessToken,
        accessExpiresAt: Date.now() + tokens.accessExpiresIn * 1000,
        refreshToken: tokens.refreshToken || session.refreshToken,
        refreshExpiresAt: tokens.refreshExpiresIn
          ? Date.now() + tokens.refreshExpiresIn * 1000
          : session.refreshExpiresAt,
        scope: tokens.scope || session.scope,
      };
      this.store.set(updated.token, updated);
      return updated.accessToken;
    })().finally(() => this.refreshing.delete(session.token));

    this.refreshing.set(session.token, task);
    return task;
  }

  needsScopeAuthorization(session) {
    const latest = this.store.get(session.token) ?? session;
    const granted = (latest.scope ?? '').split(/[\s,]+/).filter(Boolean);
    const covered = new Set([...granted, ...(latest.requestedScopes ?? [])]);
    return this.cfg.scopes.some((scope) => !covered.has(scope));
  }

  /**
   * 应用身份的 tenant_access_token。
   *
   * 有少数接口明确不接受 user_access_token（例如 tenant/v2/tenant/query 会返回
   * "user access token not support"），只能用租户令牌。app_secret 始终留在中继，
   * 端侧拿不到。令牌进程内缓存，提前 5 分钟续期，并发申请去重。
   */
  async getTenantAccessToken() {
    if (this.storeTokens) {
      throw new FeishuError('该入口尚未完成商店应用的调用身份校验', { type: 'store_identity_not_supported' });
    }
    const now = Date.now();
    if (this.tenantToken && this.tenantExpiresAt - now > 5 * 60 * 1000) return this.tenantToken;
    if (this.tenantPending) return this.tenantPending;

    this.tenantPending = (async () => {
      const res = await feishuRequest(
        `${this.cfg.openBase}/open-apis/auth/v3/tenant_access_token/internal`,
        { method: 'POST', body: { app_id: this.cfg.appId, app_secret: this.cfg.appSecret } },
      );
      const token = res?.tenant_access_token ?? '';
      if (!token) throw new FeishuError('租户令牌申请失败');
      this.tenantToken = token;
      this.tenantExpiresAt = now + Number(res?.expire ?? 7200) * 1000;
      log.debug('tenant_access_token 已续期');
      return token;
    })().finally(() => {
      this.tenantPending = null;
    });

    return this.tenantPending;
  }

  /**
   * 当前登录的机构（企业）。
   *
   * 取数走 `tenant/v2/tenant/query`，必须用应用身份（user token 报 99991668），
   * 所以 app_secret 仍留在中继。机构名很少变，进程内缓存 10 分钟。
   *
   * `switch` 是本模块对「切换机构」的诚实结论：飞书开放平台没有列举用户所属机构
   * 或切换机构的接口（`tenant/v2/tenant/list` 实测 404），user_access_token 只在
   * 签发它的机构内有效，所以端侧不能真的列出一堆机构让你点。
   */
  async tenantInfo(session) {
    if (this.cfg.mock) {
      return {
        name: '测试企业 - 1',
        displayId: 'MOCKTENANT',
        tenantKey: session?.tenantKey || 'mock_tenant',
        avatarUrl: '',
        switch: SWITCH_UNAVAILABLE,
      };
    }

    const fallbackName = process.env.FEISHU_TENANT_KEY === session?.tenantKey
      ? process.env.FEISHU_TENANT_NAME?.trim()
      : '';
    const now = Date.now();
    const cacheKey = this.storeTokens ? session?.tenantKey : '';
    const cached = this.tenantCache.get(cacheKey);
    if (cached?.expiresAt > now) {
      return { ...cached.data, switch: SWITCH_UNAVAILABLE };
    }

    let res;
    try {
      const token = this.storeTokens
        ? await this.storeTokens.getTenantToken(session?.tenantKey)
        : await this.getTenantAccessToken();
      res = await feishuRequest(`${this.cfg.openBase}/open-apis/tenant/v2/tenant/query`, {
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch (error) {
      if (!fallbackName) throw error;
    }
    const t = res?.data?.tenant ?? {};
    const data = {
      name: t.name?.trim() || fallbackName || '',
      displayId: t.display_id ?? '',
      tenantKey: t.tenant_key ?? session?.tenantKey ?? '',
      avatarUrl: t.avatar?.avatar_240 ?? '',
    };
    if (res) this.tenantCache.set(cacheKey, { data, expiresAt: now + 10 * 60 * 1000 });
    return { ...data, switch: SWITCH_UNAVAILABLE };
  }

  onSessionEnded(listener) {
    this.sessionEndListeners.add(listener);
    return () => this.sessionEndListeners.delete(listener);
  }

  logout(token) {
    const session = this.store.get(token);
    if (!session) return false;
    this.store.delete(token);
    for (const [id, record] of this.deviceSessions) {
      if (record.sessionToken === token) this.deviceSessions.delete(id);
    }
    for (const listener of this.sessionEndListeners) listener(token);
    log.info(`登出 openId=${session.openId}`);
    return true;
  }

  stats() {
    return {
      activeSessions: this.store.entries().length,
      pendingAuthorizations: [...this.deviceSessions.values()].filter((r) => !r.finished).length,
    };
  }
}

export function publicUser(session) {
  return {
    openId: session.openId,
    userId: session.userId,
    name: session.name,
    avatarUrl: session.avatarUrl,
    email: session.email,
    tenantKey: session.tenantKey,
  };
}
