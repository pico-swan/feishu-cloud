import { FeishuError } from '../../feishu/http.js';
import { config } from '../../config.js';

/**
 * Mock 版设备授权：没有 App 凭证时，端侧也能把「显示短码 → 轮询 → 登录成功」整条交互调通。
 *
 * MOCK_RESULT=approve（默认）| deny | expire
 */
export function createMockProvider(cfg = config) {
  const behavior = process.env.MOCK_RESULT ?? 'approve';
  const pending = new Map();

  function stateOf(deviceCode) {
    const rec = pending.get(deviceCode);
    if (!rec) throw new FeishuError('未知的 device_code', { type: 'invalid_request' });
    const age = Date.now() - rec.createdAt;

    if (age > rec.expiresIn * 1000) return { phase: 'expired' };
    if (age < cfg.mockApproveDelayMs) return { phase: 'pending' };
    if (behavior === 'deny') return { phase: 'denied' };
    return { phase: 'approved' };
  }

  return {
    async startDeviceAuthorization() {
      const deviceCode = `mock-device-${Math.random().toString(36).slice(2, 10)}`;
      const userCode = randomUserCode();
      const expiresIn = 300;
      pending.set(deviceCode, { createdAt: Date.now(), expiresIn, userCode });
      return {
        deviceCode,
        userCode,
        verificationUri: 'https://accounts.feishu.cn/device',
        verificationUriComplete: `https://accounts.feishu.cn/device?user_code=${userCode}`,
        expiresIn,
        interval: 2,
      };
    },

    async pollDeviceToken(deviceCode) {
      const state = stateOf(deviceCode);
      if (state.phase === 'pending') {
        throw new FeishuError('authorization_pending', { type: 'authorization_pending' });
      }
      if (state.phase === 'expired') {
        throw new FeishuError('expired_token', { type: 'expired_token' });
      }
      if (state.phase === 'denied') {
        throw new FeishuError('access_denied', { type: 'access_denied' });
      }
      pending.delete(deviceCode);
      return {
        accessToken: `mock-uat-${Math.random().toString(36).slice(2)}`,
        accessExpiresIn: 7200,
        refreshToken: `mock-rt-${Math.random().toString(36).slice(2)}`,
        refreshExpiresIn: 604800,
        scope: cfg.scopes.join(' '),
        tokenType: 'Bearer',
      };
    },

    async refreshUserToken(refreshToken) {
      if (!refreshToken?.startsWith('mock-rt-')) {
        throw new FeishuError('invalid_grant', { type: 'invalid_grant' });
      }
      return {
        accessToken: `mock-uat-${Math.random().toString(36).slice(2)}`,
        accessExpiresIn: 7200,
        refreshToken: `mock-rt-${Math.random().toString(36).slice(2)}`,
        refreshExpiresIn: 604800,
        scope: cfg.scopes.join(' '),
        tokenType: 'Bearer',
      };
    },

    async getUserInfo() {
      return {
        openId: 'ou_mock_0001',
        unionId: 'on_mock_0001',
        userId: 'mock_user',
        name: '张金（Mock）',
        enName: 'Jin',
        avatarUrl: '',
        email: 'mock@example.com',
        tenantKey: 'mock_tenant',
      };
    },
  };
}

function randomUserCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const pick = (n) =>
    Array.from({ length: n }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('');
  return `${pick(4)}-${pick(4)}`;
}
