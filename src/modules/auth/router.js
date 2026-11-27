import express from 'express';
import { createLogger } from '../../lib/logger.js';
import { requireSession } from '../../lib/session-guard.js';
import { publicUser } from './service.js';

const log = createLogger('auth:router');

export function createAuthRouter(auth) {
  const router = express.Router();
  const authed = requireSession(auth);

  /** ① 发起设备码登录 */
  router.post('/device/start', async (req, res, next) => {
    try {
      const result = await auth.startDeviceLogin({
        clientInfo: {
          platform: req.get('x-client-platform') ?? 'unknown',
          model: req.get('x-client-model') ?? '',
          appVersion: req.get('x-client-version') ?? '',
          ip: req.ip,
        },
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  /** ② 轮询授权状态 */
  router.get('/device/poll', (req, res, next) => {
    const sessionId = String(req.query.sessionId ?? '');
    if (!sessionId) {
      return res.status(400).json({ error: 'bad_request', message: '缺少 sessionId' });
    }
    try {
      const status = auth.getDeviceStatus(sessionId);
      // 授权完成前不要缓存，端是按 interval 轮询的
      res.set('Cache-Control', 'no-store').json(status);
    } catch (err) {
      next(err);
    }
  });

  /** ③ 取当前用户 */
  router.get('/me', authed, async (req, res, next) => {
    try {
      const token = await auth.getFreshAccessToken(req.session);
      res.json({
        user: publicUser(req.session),
        tokenValidFor: Math.max(0, req.session.accessExpiresAt - Date.now()),
        hasRefreshToken: Boolean(req.session.refreshToken),
        scope: req.session.scope ?? '',
        reauthorizationRequired: auth.needsScopeAuthorization(req.session),
        // 便于排查：确认拿到的确实是有效凭据
        accessTokenPrefix: token.slice(0, 12),
      });
    } catch (err) {
      next(err);
    }
  });

  /**
   * 当前机构：左栏底部「切换机构」用它显示机构名与机构标识。
   * 机构名走 tenant/v2/tenant/query（应用身份），switch 字段如实说明
   * 飞书没有列机构/切机构的开放接口，端侧据此只展示不可点。
   */
  router.get('/tenant', authed, async (req, res, next) => {
    try {
      res.json(await auth.tenantInfo(req.session));
    } catch (err) {
      next(err);
    }
  });

  router.post('/logout', authed, (req, res) => {
    auth.logout(req.session.token);
    res.json({ ok: true });
  });

  return router;
}

export function createAuthModule(auth) {
  return {
    name: 'auth',
    path: '/auth',
    router: createAuthRouter(auth),
    stats: () => auth.stats(),
    log,
  };
}
