import { WebSocketServer } from 'ws';

/**
 * 端侧 WebSocket 订阅端点：GET /events/ws?token=<sessionToken>&types=type1,type2
 *
 * 走 HTTP upgrade 而不是 express 路由，所以由 events 模块导出的 attach(server)
 * 挂到 http server 的 upgrade 事件上（主代理在 index.js 里调用，本文件不改 index.js）。
 */
export function attachEventsWs(server, { auth, events, log }) {
  const wss = new WebSocketServer({ noServer: true });
  const unsubscribeSessionEnd = auth.onSessionEnded((token) => {
    for (const ws of wss.clients) {
      if (ws._sessionToken === token) ws.close(1008, 'Session ended');
    }
  });
  wss.once('close', unsubscribeSessionEnd);

  server.on('upgrade', (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url ?? '', 'http://localhost');
    } catch {
      socket.destroy();
      return;
    }

    // 不是我们的路径就直接返回，别影响其他 upgrade 处理器
    if (url.pathname !== '/events/ws') return;

    const token = url.searchParams.get('token') ?? '';
    const session = auth.getSessionByToken(token);
    if (!session) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }

    const types = new Set(
      (url.searchParams.get('types') ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    );

    wss.handleUpgrade(req, socket, head, (ws) => {
      ws._eventTypes = types;
      ws._sessionToken = token;
      ws._sessionOpenId = session.openId ?? '';
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws) => {
    const types = ws._eventTypes ?? new Set();

    // 订阅总线：按 types 过滤；card_action 作为卡片动作的简写别名
    const unsubscribe = events.bus.subscribe((envelope) => {
      if (ws.readyState !== ws.OPEN) return;
      if (types.size > 0) {
        const matched =
          types.has(envelope.type) || (envelope.isCardAction && types.has('card_action'));
        if (!matched) return;
      }
      try {
        ws.send(
          JSON.stringify({
            type: envelope.type,
            eventId: envelope.eventId,
            event: envelope.event,
            at: envelope.at,
          }),
        );
      } catch (err) {
        log?.debug?.(`事件 WS 发送失败：${err?.message ?? err}`);
      }
    });

    // 连上先回一条握手消息，端侧能立刻确认鉴权与过滤条件已生效
    try {
      ws.send(
        JSON.stringify({
          type: 'connected',
          eventId: '',
          event: {
            sessionOpenId: ws._sessionOpenId ?? '',
            types: [...types],
            mock: events.isMock,
          },
          at: Date.now(),
        }),
      );
    } catch {
      /* 刚连上就断开是正常的 */
    }

    // 简单心跳，避免长连接被中间代理掐掉
    const ping = setInterval(() => {
      if (ws.readyState !== ws.OPEN) return clearInterval(ping);
      try {
        ws.ping();
      } catch {
        clearInterval(ping);
      }
    }, 30_000);

    const cleanup = () => {
      clearInterval(ping);
      unsubscribe();
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  });

  return wss;
}
