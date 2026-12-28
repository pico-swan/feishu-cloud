import { feishuRequest, FeishuError } from '../../feishu/http.js';
import { createLogger } from '../../lib/logger.js';

const log = createLogger('auth:device-flow');

/** RFC 8628 规定的授权类型，不是字面量 "device_code" */
const DEVICE_CODE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';

/**
 * 设备授权流（OAuth 2.0 Device Authorization Grant，RFC 8628）。
 * 之所以不用授权码回调：MR 头显里没有便捷浏览器，也没法输入长 URL。
 *
 * 端上只显示 user_code（大字号）+ 二维码，用户在手机飞书里确认，中继轮询取 token。
 */
export function createLiveProvider(cfg) {
  const basic = () =>
    'Basic ' + Buffer.from(`${cfg.appId}:${cfg.appSecret}`).toString('base64');

  /** 第一步：申请 device_code / user_code */
  async function startDeviceAuthorization() {
    const url = `${cfg.accountsBase}/oauth/v1/device_authorization`;
    const payload = { client_id: cfg.appId, scope: cfg.scopes.join(' ') };

    // 实测结论：飞书这套授权服务要求 client_secret_basic，
    // 只放 client_id 会返回 invalid_client / 20140 "The auth method is not supported."
    // 保留 public client 兜底，以防不同租户/版本的行为差异。
    try {
      return parseDeviceAuth(
        await feishuRequest(url, {
          method: 'POST',
          body: payload,
          bodyType: 'form',
          headers: { Authorization: basic() },
        }),
      );
    } catch (err) {
      if (!(err instanceof FeishuError) || ![400, 401].includes(err.httpStatus)) throw err;
      log.warn(`${url} 拒绝 Basic Auth，回退为 public client 重试`);
      return parseDeviceAuth(
        await feishuRequest(url, { method: 'POST', body: payload, bodyType: 'form' }),
      );
    }
  }

  /**
   * 第二步：轮询换 token。pending / slow_down 由调用方按状态机处理。
   *
   * 实测要点（2026-11 用真实凭证验证）：
   *  - grant_type 必须是 URN 形式，写 "device_code" 会返回 unsupported_grant_type / 20036
   *  - 必须 client_secret_basic，client_secret 放 body 不行
   *  - 必须是 form-urlencoded
   *  - 未授权时的返回是 authorization_pending / 20094
   */
  async function pollDeviceToken(deviceCode) {
    const res = await feishuRequest(`${cfg.openBase}/open-apis/authen/v2/oauth/token`, {
      method: 'POST',
      headers: { Authorization: basic() },
      bodyType: 'form',
      body: {
        grant_type: DEVICE_CODE_GRANT_TYPE,
        device_code: deviceCode,
        client_id: cfg.appId,
      },
    });
    return parseTokens(res);
  }

  /** 刷新 user_access_token（同样走 form + Basic） */
  async function refreshUserToken(refreshToken) {
    const res = await feishuRequest(`${cfg.openBase}/open-apis/authen/v2/oauth/token`, {
      method: 'POST',
      headers: { Authorization: basic() },
      bodyType: 'form',
      body: {
        grant_type: 'refresh_token',
        client_id: cfg.appId,
        refresh_token: refreshToken,
      },
    });
    return parseTokens(res);
  }

  /** 用 user_access_token 取当前用户信息 */
  async function getUserInfo(accessToken) {
    const res = await feishuRequest(`${cfg.openBase}/open-apis/authen/v1/user_info`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const d = res.data ?? {};
    return {
      openId: d.open_id ?? '',
      unionId: d.union_id ?? '',
      userId: d.user_id ?? '',
      name: d.name ?? '',
      enName: d.en_name ?? '',
      avatarUrl: d.avatar_big ?? d.avatar_middle ?? d.avatar_url ?? '',
      email: d.enterprise_email ?? d.email ?? '',
      tenantKey: d.tenant_key ?? '',
    };
  }

  async function exchangeAuthorizationCode(code, verifier, redirectUri) {
    const res = await feishuRequest(`${cfg.openBase}/open-apis/authen/v2/oauth/token`, {
      method: 'POST',
      body: {
        grant_type: 'authorization_code',
        client_id: cfg.appId,
        client_secret: cfg.appSecret,
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      },
    });
    return parseTokens(res);
  }

  return { startDeviceAuthorization, pollDeviceToken, refreshUserToken, getUserInfo, exchangeAuthorizationCode };
}

function parseDeviceAuth(body) {
  const deviceCode = body.device_code;
  const userCode = body.user_code;
  const verificationUri = body.verification_uri ?? body.verification_url;
  if (!deviceCode || !userCode || !verificationUri) {
    throw new FeishuError('设备授权响应缺少必要字段', { payload: body });
  }
  return {
    deviceCode,
    userCode,
    verificationUri,
    // 带 user_code 的完整链接，端侧直接编成二维码让用户扫
    verificationUriComplete:
      body.verification_uri_complete ??
      body.verification_url_complete ??
      `${verificationUri}?user_code=${encodeURIComponent(userCode)}`,
    expiresIn: Number(body.expires_in ?? 300),
    interval: Math.max(1, Number(body.interval ?? 5)),
  };
}

function parseTokens(body) {
  const accessToken = body.access_token;
  if (!accessToken) throw new FeishuError('token 响应缺少 access_token', { payload: body });
  return {
    accessToken,
    accessExpiresIn: Number(body.expires_in ?? 7200),
    refreshToken: body.refresh_token ?? '',
    refreshExpiresIn: Number(body.refresh_token_expires_in ?? 0),
    scope: body.scope ?? '',
    tokenType: body.token_type ?? 'Bearer',
  };
}
