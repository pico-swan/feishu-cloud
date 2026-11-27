import express from 'express';
import { createLogger } from '../../lib/logger.js';
import { requireSession } from '../../lib/session-guard.js';

const log = createLogger('proxy:router');

export function createProxyModule(proxy, auth) {
  const router = express.Router();
  const authed = requireSession(auth);

  /**
   * 受控通用代理：透传能力地图里剩余的飞书 API。
   * POST /proxy/call  body { method='GET', path='/open-apis/...', query={}, body={} }
   */
  router.post('/call', authed, async (req, res, next) => {
    try {
      res.json(await proxy.call(req.session, req.body ?? {}));
    } catch (err) {
      next(err);
    }
  });

  return {
    name: 'proxy',
    path: '/proxy',
    router,
    routes: ['POST /proxy/call'],
    log,
  };
}
