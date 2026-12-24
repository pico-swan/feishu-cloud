import { createHash } from 'node:crypto';
import { createLogger } from '../../lib/logger.js';
import { EventBus } from '../../lib/event-bus.js';
import { AESCipher, createLarkChannel } from '@larksuiteoapi/node-sdk';

const log = createLogger('events');

/** schema 1.0 的事件类型名较短，统一映射到 2.0 的规范名，端侧 types 过滤才能一致 */
const V1_TYPE_MAP = {
  message: 'im.message.receive_v1',
  add_reaction: 'im.message.reaction.created_v1',
  remove_reaction: 'im.message.reaction.deleted_v1',
  card: 'card.action.trigger',
  card_action: 'card.action.trigger',
};

/**
 * 事件通道子系统。
 *
 * 三个入口共用一条 bus：
 *  1. POST /events/webhook  —— 飞书 HTTP 推送（schema 1.0 / 2.0）
 *  2. startLiveChannel()    —— live 模式长连接（SDK createLarkChannel），走同一 bus 扇出
 *  3. GET  /events/ws       —— 端侧 WebSocket 订阅（见 ./ws.js），只是 bus 的订阅者
 *
 * 加解密 / token 校验是「配置了才启用」：缺配置时直接跳过，不让服务启动失败。
 */
export class EventsService {
  constructor({ auth, cfg }) {
    this.auth = auth;
    this.cfg = cfg;
    this.bus = new EventBus({ log });
    /** @type {ReturnType<typeof createLarkChannel>|null} */
    this.liveChannel = null;
  }

  get isMock() {
    return this.cfg.mock || this.cfg.mockModules?.has('events');
  }

  /**
   * 处理飞书 webhook。返回 { status, body }，由 router 决定怎么响应。
   * challenge 必须原样回 challenge 字段（HTTP 200），这是飞书校验订阅地址的方式。
   */
  async webhook(body = {}) {
    let payload = body && typeof body === 'object' ? body : {};

    // 1. 加密模式：encryptKey 配了才解，没配就当明文处理
    if (this.cfg.encryptKey && payload.encrypt) {
      try {
        payload = JSON.parse(new AESCipher(this.cfg.encryptKey).decrypt(payload.encrypt));
      } catch (err) {
        log.warn(`事件解密失败：${err?.message ?? err}`);
        return {
          status: 400,
          body: { error: 'invalid_encrypt', message: '事件体解密失败', mock: this.isMock },
        };
      }
    }

    // 2. verification token：没配就跳过校验（缺配置不应导致启动失败）
    const token = payload.token ?? payload.event?.token ?? payload.header?.token;
    const storeApp = this.cfg.appType === 'store';
    const verificationToken = this.cfg.verificationToken;
    if ((storeApp && (!verificationToken || token !== verificationToken)) ||
        (verificationToken && token && token !== verificationToken)) {
      log.warn('事件 verification token 不匹配');
      return {
        status: 403,
        body: { error: 'invalid_token', message: 'verification token 不匹配', mock: this.isMock },
      };
    }

    // 3. schema 1.0 与 2.0 都要认
    //    1.0: { ts, sign, event: { type, event_id, ... } }，challenge 在顶层
    //    2.0: { schema: '2.0', header: { event_id, event_type, ... }, event: {...} }
    const eventType = String(
      payload.header?.event_type ?? payload.event?.type ?? payload.type ?? payload.event?.event_type ?? '',
    );
    const eventId = String(
      payload.header?.event_id ?? payload.event?.event_id ?? payload.event_id ?? '',
    );
    const schema = String(payload.schema ?? (payload.header ? '2.0' : '1.0'));

    // 4. url_verification：1.0 顶层 challenge / 2.0 event.challenge
    const challenge = payload.challenge ?? payload.event?.challenge;
    if (eventType === 'url_verification' || challenge !== undefined) {
      return { status: 200, body: { challenge: challenge ?? '' }, challenge: true };
    }

    if (eventType === 'app_ticket') {
      if (!storeApp) return { status: 200, body: { ok: true } };
      const event = payload.event ?? payload;
      const appId = payload.header?.app_id ?? event.app_id;
      const accepted = this.auth.storeTokens.acceptTicket({ ...event, app_id: appId });
      return { status: accepted ? 200 : 400, body: { ok: accepted } };
    }

    if (!eventType) {
      return {
        status: 400,
        body: { error: 'unknown_event', message: '无法识别事件类型', mock: this.isMock },
      };
    }

    // 商店应用的全局回调需要按用户授权与资源权限路由。
    if (storeApp) return { status: 200, body: { ok: true, published: false } };

    // 5. 规范化 + 去重 + 扇出（1.0 短类型名先映射到 2.0 规范名）
    const canonicalType = V1_TYPE_MAP[eventType] ?? eventType;
    const envelope = this.ingest({
      eventType: canonicalType,
      eventId,
      event: payload.event ?? payload,
      header: payload.header,
      source: 'webhook',
      schema,
    });

    return {
      status: 200,
      body: {
        ok: true,
        duplicate: envelope.duplicate,
        published: envelope.published,
        eventId: envelope.eventId,
        type: envelope.type,
        isCardAction: envelope.isCardAction,
        bus: this.bus.stats(),
        mock: this.isMock,
      },
    };
  }

  /**
   * 把任意来源的事件规范化成 { type, eventId, event, at } 并扇出。
   * card.action.trigger 单独标记类型（isCardAction / category），端侧可专门处理。
   */
  ingest({ eventType, eventId, event, header, source, schema }) {
    const rawEvent = event && typeof event === 'object' ? event : { value: event };
    const fallbackId = `${eventType}:${createHash('sha1').update(JSON.stringify(rawEvent ?? {})).digest('hex').slice(0, 12)}:${Date.now()}`;
    const id = String(eventId || fallbackId);
    const isCardAction = eventType === 'card.action.trigger';

    const envelope = {
      type: eventType,
      eventId: id,
      event: {
        ...rawEvent,
        ...(header ? { header } : {}),
        eventType,
        schema: schema ?? '1.0',
        source: source ?? 'unknown',
        mock: this.isMock,
      },
      at: Date.now(),
      isCardAction,
      mock: this.isMock,
    };
    if (isCardAction) envelope.category = 'card_action';

    const duplicate = this.bus.isDuplicate(id);
    if (duplicate) {
      log.debug(`事件重复，跳过扇出 event_id=${id} type=${eventType}`);
      return { ...envelope, duplicate: true, published: false };
    }

    this.bus.publish(envelope);
    return { ...envelope, duplicate: false, published: true };
  }

  /** 供自检用的假事件（不经过 webhook，便于无凭证验证扇出链路） */
  mockEvent(type = 'im.message.receive_v1') {
    const eventType = type;
    const isCard = eventType === 'card.action.trigger';
    return this.ingest({
      eventType,
      eventId: `mock-${eventType}-${Date.now()}`,
      event: isCard
        ? { open_message_id: 'mock-msg-1', action: { tag: 'button', value: { key: 'ok' } } }
        : { message_id: 'mock-msg-1', chat_id: 'mock-chat-1', message_type: 'text', content: '{"text":"mock 事件"}' },
      source: 'mock',
      schema: '2.0',
    });
  }

  /**
   * live 模式长连接接入点。
   *
   * 使用 SDK 的 createLarkChannel（内部就是 WSClient），把收到的事件走同一个 bus
   * 扇出。includeRawEvent:true 让规范化事件带 raw，能拿到 event_id 做去重。
   *
   * 这是「尽力而为」的可选链路：mock 模式、缺凭证、握手失败都会安全跳过，
   * 不影响 webhook + 端侧 WS 这套主链路。
   */
  async startLiveChannel() {
    if (this.cfg.appType === 'store') {
      if (this.cfg.verificationToken) {
        try {
          await this.auth.storeTokens.requestTicket();
        } catch (error) {
          log.warn(error.message);
        }
      }
      return false;
    }
    if (this.isMock || !this.cfg.appId || !this.cfg.appSecret) {
      log.info('events live 长连接未启用（mock 模式或缺少 app 凭证），webhook + 端侧 WS 仍可用');
      return false;
    }
    if (this.liveChannel) return true;

    try {
      const channel = createLarkChannel({
        appId: this.cfg.appId,
        appSecret: this.cfg.appSecret,
        transport: 'websocket',
        includeRawEvent: true,
      });

      channel.on({
        message: (msg) => this.#fromLive('im.message.receive_v1', msg, 'message'),
        cardAction: (evt) => this.#fromLive('card.action.trigger', evt, 'cardAction'),
        reaction: (evt) => this.#fromLive('im.message.reaction.created_v1', evt, 'reaction'),
        botAdded: (evt) => this.#fromLive('im.chat.member.bot_added_v1', evt, 'botAdded'),
        comment: (evt) => this.#fromLive('drive.comment.created_v1', evt, 'comment'),
        error: (err) => log.warn(`events live 通道错误：${err?.message ?? err}`),
      });

      await channel.connect();
      this.liveChannel = channel;
      log.info('events live 长连接已建立，事件走同一 bus 扇出');
      return true;
    } catch (err) {
      log.warn(`events live 长连接接入失败（webhook + 端侧 WS 不受影响）：${err?.message ?? err}`);
      this.liveChannel = null;
      return false;
    }
  }

  #fromLive(type, evt, kind) {
    const raw = evt?.raw ?? {};
    const eventId =
      raw.event_id ?? raw.header?.event_id ?? `${kind}:${evt?.messageId ?? ''}:${Date.now()}`;
    this.ingest({
      eventType: type,
      eventId,
      event: evt,
      header: raw.header,
      source: 'live-ws',
      schema: raw.schema ?? '2.0',
    });
  }

  async stop() {
    if (!this.liveChannel) return;
    try {
      await this.liveChannel.disconnect();
    } catch (err) {
      log.warn(`关闭 events live 通道失败：${err?.message ?? err}`);
    }
    this.liveChannel = null;
  }
}
