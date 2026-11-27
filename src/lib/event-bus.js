/**
 * 极简进程内事件总线。
 *
 * 飞书事件有两个来源：webhook 推送与 live 长连接（见 events/service.js 的
 * startLiveChannel）。两者都把事件规范化后 publish 到这里，端侧 WebSocket
 * 订阅同一条 bus —— 这样不管事件从哪条链路进来，扇出逻辑只有一份。
 *
 * 去重也放在这里，保证「webhook 和长连接同时收到同一事件」时也只扇出一次。
 */

/** 去重表 TTL：10 分钟。飞书重推一般发生在秒级，10 分钟足够而且不会让内存无限涨。 */
const DEDUPE_TTL_MS = 10 * 60 * 1000;
/** 去重表容量上限，兜底防止极端情况下内存膨胀 */
const DEDUPE_MAX = 5000;

export class EventBus {
  constructor({ ttlMs = DEDUPE_TTL_MS, maxEntries = DEDUPE_MAX, log } = {}) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.log = log;
    /** eventId -> 首次见到的毫秒时间 */
    this.seen = new Map();
    /** Set<fn> */
    this.subscribers = new Set();
  }

  /**
   * 按 eventId 去重。第一次见到返回 false（不是重复），之后 TTL 内返回 true。
   * 没有 eventId 的事件不去重（包一层基于内容的 id 由调用方负责）。
   */
  isDuplicate(eventId) {
    if (!eventId) return false;
    const now = Date.now();
    this.#purge(now);

    const prev = this.seen.get(eventId);
    if (prev !== undefined && now - prev < this.ttlMs) return true;

    this.seen.set(eventId, now);
    // 超容量时删掉最早插入的一批（Map 保持插入顺序）
    if (this.seen.size > this.maxEntries) {
      const dropCount = this.seen.size - this.maxEntries;
      let i = 0;
      for (const key of this.seen.keys()) {
        if (i++ >= dropCount) break;
        this.seen.delete(key);
      }
    }
    return false;
  }

  #purge(now) {
    for (const [id, at] of this.seen) {
      if (now - at >= this.ttlMs) this.seen.delete(id);
    }
  }

  /** 订阅，返回取消订阅函数 */
  subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }

  get subscriberCount() {
    return this.subscribers.size;
  }

  /**
   * 扇出。单个订阅者抛错不影响其他人，也不影响 webhook 主流程。
   * @param {{type:string,eventId:string,event:any,at:number}} envelope
   */
  publish(envelope) {
    for (const fn of this.subscribers) {
      try {
        const r = fn(envelope);
        if (r && typeof r.catch === 'function') r.catch((err) => this.#onError(err));
      } catch (err) {
        this.#onError(err);
      }
    }
  }

  #onError(err) {
    this.log?.warn?.(`事件订阅者异常：${err?.message ?? err}`);
  }

  stats() {
    return {
      subscribers: this.subscribers.size,
      dedupeEntries: this.seen.size,
      dedupeTtlMs: this.ttlMs,
    };
  }
}
