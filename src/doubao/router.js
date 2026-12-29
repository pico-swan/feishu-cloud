import express from 'express';
import { requireSession } from '../lib/session-guard.js';
import { DoubaoError } from './http.js';

const sessionsPath = '/open-apis/agent/v1/sessions';
const validId = (id) => typeof id === 'string' && /^[\w-]{1,256}$/.test(id);
const asyncRoute = (handler) => (req, res, next) => handler(req, res).catch(next);
const textItems = (message) => (message.items ?? [])
  .filter((item) => item.type === 'text' && typeof item.text === 'string')
  .map((item) => item.text).join('\n');

export function createDoubaoModule(doubao, auth) {
  const router = express.Router();
  router.use(requireSession(auth), (_req, res, next) => {
    if (doubao.cfg.appType !== 'custom' || doubao.isMock || doubao.cfg.appId !== doubao.cfg.doubaoAppId) {
      return res.status(503).json({
        error: 'doubao_unavailable',
        message: '当前中继尚未配置自用版的豆包 OpenAPI 授权',
      });
    }
    next();
  });

  router.post('/sessions', asyncRoute(async (req, res) => {
    const uuid = req.body?.uuid;
    if (!validId(uuid)) return res.status(400).json({ message: '缺少有效的创建请求编号' });
    const { data } = await doubao.call(req.session, sessionsPath, { method: 'POST', body: { uuid } });
    if (!validId(data?.session?.id)) throw new DoubaoError('豆包没有返回会话编号');
    res.json({ sessionId: data.session.id });
  }));

  router.post('/sessions/:id/messages', asyncRoute(async (req, res) => {
    const { id } = req.params;
    const { uuid, text } = req.body ?? {};
    if (!validId(id) || !validId(uuid) || typeof text !== 'string' || !text.trim() || text.length > 10_000) {
      return res.status(400).json({ message: '请输入有效的消息，最多 10000 字符' });
    }
    const { data } = await doubao.call(req.session, `${sessionsPath}/${id}/events`, {
      method: 'POST',
      body: { uuid, events: [{ type: 'user.message', contents: [{ type: 'text', text: text.trim() }] }] },
    });
    const messages = data?.messages ?? [];
    const userId = messages.find((message) => message.role === 'user')?.id;
    const assistantId = messages.find((message) => message.role === 'assistant')?.id;
    if (!validId(userId) && !validId(assistantId)) {
      throw new DoubaoError('豆包未返回可跟踪的消息编号，请先在会话历史中确认发送结果');
    }
    res.json({ userId, assistantId });
  }));

  router.get('/sessions/:id/messages', asyncRoute(async (req, res) => {
    const { id } = req.params;
    if (!validId(id)) return res.status(400).json({ message: '会话编号无效' });
    const { data } = await doubao.call(req.session, `${sessionsPath}/${id}/messages`, {
      query: { order: 'desc', page_size: 30 },
    });
    res.json({ items: (data?.messages ?? []).map((message) => ({
      id: message.id ?? '',
      replyId: message.reply_id ?? '',
      role: message.role ?? '',
      status: message.status ?? '',
      text: textItems(message),
    })) });
  }));

  router.use((err, _req, res, next) => {
    if (!(err instanceof DoubaoError)) return next(err);
    if (err.httpStatus === 401 || err.httpStatus === 403) {
      return res.status(403).json({ error: 'doubao_permission', message: '当前飞书授权缺少豆包 OpenAPI 权限' });
    }
    res.status(502).json({ error: 'doubao_error', message: err.message });
  });
  return { name: 'doubao', path: '/doubao', router, routes: [
    'POST /doubao/sessions', 'POST /doubao/sessions/:id/messages', 'GET /doubao/sessions/:id/messages',
  ] };
}
