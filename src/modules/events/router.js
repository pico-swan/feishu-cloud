import express from 'express';
import { createLogger } from '../../lib/logger.js';
import { requireSession } from '../../lib/session-guard.js';
import { attachEventsWs } from './ws.js';

const log = createLogger('events:router');

export function createEventsModule(events, auth) {
  const router = express.Router();
  const authed = requireSession(auth);

  /**
   * 飞书事件推送。schema 1.0 / 2.0、url_verification challenge、按 event_id 去重
   * 都在 service 里处理，这里只管把 HTTP 状态与响应体透出去。
   * 注意：这个端点没有 Bearer 鉴权（飞书不会带我们的 sessionToken）。
   */
  router.post('/webhook', async (req, res, next) => {
    try {
      const result = await events.webhook(req.body);
      res.status(result.status).json(result.body);
    } catch (err) {
      next(err);
    }
  });

  /** 端侧订阅端点。真正的 WS 在 attach(server) 里处理 upgrade，这里给普通 GET 一个明确提示。 */
  router.get('/ws', (_req, res) => {
    res.status(426).json({
      error: 'upgrade_required',
      message: '该端点需要 WebSocket upgrade（ws://.../events/ws?token=...）',
    });
  });

  /** 自检：看总线订阅数与去重表状态 */
  router.get('/stats', authed, async (_req, res, next) => {
    try {
      res.json({
        stats: events.bus.stats(),
        liveConnected: Boolean(events.liveChannel),
        mock: events.isMock,
        fetchedAt: Date.now(),
      });
    } catch (err) {
      next(err);
    }
  });

  return {
    name: 'events',
    path: '/events',
    router,
    routes: ['POST /events/webhook', 'GET /events/ws', 'GET /events/stats'],
    log,
    /** 主代理在 index.js 里对 http server 调用：eventsModule.attach(server) */
    attach(server) {
      return attachEventsWs(server, { auth, events, log });
    },
  };
}
