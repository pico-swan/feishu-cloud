import { config } from '../config.js';
import { createLogger } from '../lib/logger.js';
import { DoubaoError, doubaoRequest } from './http.js';

const log = createLogger('doubao');

/**
 * 云端第二块 SDK：豆包（Doubao）OpenAPI。
 *
 * 云端分成两块并列的 SDK：
 *   1. 飞书块 —— `src/feishu/` + `src/modules/*`，服务消息/文档/日历/审批这些办公数据；
 *   2. 豆包块 —— 本目录，服务「豆包工作」里的 Agent（一次调用 = 以用户身份给 Agent 发一条消息）。
 *
 * 两块共用一份登录态：豆包 OpenAPI 使用同一应用授权拿到的 user_access_token
 * （见豆包开放平台文档「OpenAPI 调用流程」），所以凭证不另存一份，直接问 AuthService 要，
 * 这样刷新逻辑只有一处。
 *
 * 会话和消息路由使用 `call(session, path, opts)`，权限随用户授权生效。
 */
export class DoubaoService {
  constructor({ auth, cfg = config }) {
    this.auth = auth;
    this.cfg = cfg;
  }

  /** 有没有配豆包应用凭证。没配就只能 mock，调用方据此提示 */
  get configured() {
    return Boolean(this.cfg.doubaoAppId && this.cfg.doubaoAppSecret);
  }

  get isMock() {
    return this.cfg.doubaoMock || !this.configured;
  }

  /**
   * 用当前登录用户的身份调一次豆包 OpenAPI。
   *
   * @param {object} session 中继自己的会话对象（带 user_access_token）
   * @param {string} path 以 /open-apis 开头
   * @param {object} [opts]
   */
  async call(session, path, opts = {}) {
    if (this.isMock) {
      throw new DoubaoError('豆包 SDK 处于 mock：没有配置 DOUBAO_APP_ID / DOUBAO_APP_SECRET');
    }
    const token = await this.auth.getFreshAccessToken(session);
    log.debug(`调用豆包 OpenAPI ${path}`);
    return doubaoRequest(path, { ...opts, token });
  }

  /** 诊断用：把这块 SDK 的配置状态暴露给 /health 之类的入口 */
  describe() {
    return {
      sdk: 'doubao',
      configured: this.configured,
      mock: this.isMock,
      base: this.cfg.doubaoBase,
      appId: this.cfg.doubaoAppId ? `${this.cfg.doubaoAppId.slice(0, 6)}…` : '(未配置)',
    };
  }
}

export { DoubaoError };
