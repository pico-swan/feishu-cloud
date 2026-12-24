import { feishuRequest, FeishuError } from './http.js';

export class StoreTokenService {
  constructor(cfg) {
    this.cfg = cfg;
    this.appTicket = '';
    this.resendAfter = 0;
    this.app = {};
    this.tenants = new Map();
  }

  acceptTicket(event) {
    if (event.app_id !== this.cfg.appId || typeof event.app_ticket !== 'string' || !event.app_ticket.trim()) {
      return false;
    }
    this.appTicket = event.app_ticket;
    return true;
  }

  async requestTicket() {
    if (!this.cfg.verificationToken) throw new FeishuError('商店应用尚未配置事件回调 Verification Token');
    if (Date.now() < this.resendAfter) return;
    this.resendAfter = Date.now() + 60_000;
    await this.#request('app_ticket/resend', {
      app_id: this.cfg.appId,
      app_secret: this.cfg.appSecret,
    });
  }

  async getTenantToken(tenantKey) {
    if (!tenantKey) throw new FeishuError('商店应用需要当前登录用户的飞书租户');
    let entry = this.tenants.get(tenantKey);
    if (!entry) {
      entry = {};
      this.tenants.set(tenantKey, entry);
    }
    return this.#cached(entry, 'tenant_access_token', async () => ({
      app_access_token: await this.#getAppToken(),
      tenant_key: tenantKey,
    }));
  }

  async #getAppToken() {
    return this.#cached(this.app, 'app_access_token', async () => {
      if (!this.appTicket) {
        await this.requestTicket();
        if (!this.appTicket) throw new FeishuError('正在等待飞书推送 app_ticket，请稍后重试');
      }
      return {
        app_id: this.cfg.appId,
        app_secret: this.cfg.appSecret,
        app_ticket: this.appTicket,
      };
    });
  }

  #cached(entry, field, body) {
    if (entry.value && entry.refreshAt > Date.now()) return entry.value;
    if (!entry.pending) {
      entry.pending = (async () => {
        const response = await this.#request(field, await body());
        const value = response[field];
        const expiresIn = Number(response.expire);
        if (typeof value !== 'string' || !value || !Number.isFinite(expiresIn) || expiresIn <= 0) {
          throw new FeishuError(`飞书 ${field} 响应缺少有效凭证或有效期`);
        }
        entry.value = value;
        entry.refreshAt = Date.now() + expiresIn * 1000 - Math.min(300_000, expiresIn * 100);
        return value;
      })().finally(() => { delete entry.pending; });
    }
    return entry.pending;
  }

  async #request(action, body) {
    try {
      return await feishuRequest(`${this.cfg.openBase}/open-apis/auth/v3/${action}`, {
        method: 'POST',
        body,
      });
    } catch (error) {
      throw new FeishuError(`飞书商店应用的 ${action} 请求失败`, {
        code: error.code,
        httpStatus: error.httpStatus,
      });
    }
  }
}
