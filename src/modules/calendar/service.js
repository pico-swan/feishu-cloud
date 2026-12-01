import { randomUUID } from 'node:crypto';
import { createLogger } from '../../lib/logger.js';
import { feishuRequest } from '../../feishu/http.js';

const log = createLogger('calendar');

const DAY_MS = 24 * 3600 * 1000;
/** 最多翻 5 页，超过就 truncated=true，避免把飞书限流打爆（1000 次/分钟、50 次/秒） */
const MAX_PAGES = 5;

/**
 * 毫秒 -> 飞书 freebusy/batch 要的 RFC3339（带租户时区偏移），例如
 * 1795012989000 (+08:00) -> "2026-11-18T19:23:09+08:00"。
 * 这个接口的 time_min/time_max 不是 unix 秒字符串，传秒会报 198002。
 */
function toRfc3339(ms, tzOffsetMinutes = 480) {
  const shifted = new Date(ms + tzOffsetMinutes * 60 * 1000);
  const dateTime = shifted.toISOString().slice(0, 19);
  const sign = tzOffsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(tzOffsetMinutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${dateTime}${sign}${hh}:${mm}`;
}

/**
 * 日历子系统。
 *
 * 收口三处容易写错的地方：
 *  1. 主日历 ID 要先查一次（`calendars/primary`，注意是 POST），之后按 openId 缓存；
 *  2. 飞书按 unix 秒收时间，端侧按毫秒看时间，边界只在这里换算；
 *  3. 「今天」的边界必须按租户时区算，不能用服务器本地时区。
 *
 * 飞书路径/方法均来自本地 SDK：
 *   server/node_modules/@larksuiteoapi/node-sdk/lib/index.js
 *   - calendars/primary            POST
 *   - /calendars                   GET  (list)
 *   - /calendars/:id/events        GET(list) / POST(create)
 *   - /calendars/:id/events/:eid   GET(detail) / PATCH(update) / DELETE(delete)
 *   - /calendars/:id/events/:eid/instances  GET
 *   - /freebusy/batch              POST
 *   - vc/v1/rooms                  GET(list) / POST(search)   —— SDK 中会议室在 vc/v1，不在 calendar/v4
 */
export class CalendarService {
  constructor({ auth, cfg }) {
    this.auth = auth;
    this.cfg = cfg;
    /** openId -> calendar_id。主日历基本不会变，进程内缓存足够 */
    this.primaryIds = new Map();
    this.mockAttendees = new Map();
    this.mockEventChanges = new Map();
  }

  get isMock() {
    return this.cfg.mock || this.cfg.mockModules?.has('calendar');
  }

  async authedGet(session, path, query) {
    const token = await this.auth.getFreshAccessToken(session);
    return feishuRequest(`${this.cfg.openBase}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
      query,
    });
  }

  async authedPost(session, path, body = {}, query) {
    const token = await this.auth.getFreshAccessToken(session);
    return feishuRequest(`${this.cfg.openBase}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body,
      query,
    });
  }

  async authedPatch(session, path, body = {}) {
    const token = await this.auth.getFreshAccessToken(session);
    return feishuRequest(`${this.cfg.openBase}${path}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}` },
      body,
    });
  }

  async authedDelete(session, path) {
    const token = await this.auth.getFreshAccessToken(session);
    return feishuRequest(`${this.cfg.openBase}${path}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
  }

  async primaryCalendar(session) {
    if (this.isMock) return this.calendarDetail(session, 'mock-primary');

    const res = await this.authedPost(session, '/open-apis/calendar/v4/calendars/primary');
    const data = res?.data ?? {};
    const calendar = [data.calendar, data.calendars?.[0]?.calendar, data.calendars?.[0], data]
      .find(candidate => candidate?.calendar_id) ?? null;
    if (calendar?.calendar_id) this.primaryIds.set(session.openId, calendar.calendar_id);
    return { calendar, mock: false };
  }

  async primaryCalendarId(session) {
    const cached = this.primaryIds.get(session.openId);
    if (cached) return cached;
    const { calendar } = await this.primaryCalendar(session);
    if (!calendar?.calendar_id) throw new Error('没有从主日历接口拿到 calendar_id');
    return calendar.calendar_id;
  }

  async searchCalendars(session, keyword, pageToken) {
    if (this.isMock) {
      const items = mockCalendars().calendars.filter(item => item.name.includes(keyword))
        .map(item => ({ calendar_id: item.id, summary: item.name, type: item.type, role: item.role }));
      return { items, nextPageToken: null, mock: true };
    }
    const { data } = await this.authedPost(session, '/open-apis/calendar/v4/calendars/search',
      { query: keyword }, { page_token: pageToken });
    return { items: data?.items ?? [], nextPageToken: data?.page_token || null, mock: false };
  }

  async searchEvents(session, { calendarId, keyword, startMs, endMs, pageToken }) {
    if (this.isMock) {
      const { events } = await this.listEvents(session, { calendarId, startMs, endMs });
      return { events: events.filter(item => item.title.includes(keyword)), nextPageToken: null, mock: true };
    }
    const path = `/open-apis/calendar/v4/calendars/${encodeURIComponent(calendarId)}/events/search`;
    const body = { query: keyword };
    if (startMs !== undefined) {
      body.filter = {
        start_time: { timestamp: String(Math.floor(startMs / 1000)) },
        end_time: { timestamp: String(Math.floor(endMs / 1000)) },
      };
    }
    const { data } = await this.authedPost(session, path, body, { page_token: pageToken, user_id_type: 'open_id' });
    return {
      events: (data?.items ?? []).map(item => normalizeEvent(item, true)),
      nextPageToken: data?.has_more === false ? null : data?.page_token || null, mock: false,
    };
  }

  async eventInstanceView(session, { calendarId, startMs, endMs }) {
    if (this.isMock) return this.listEvents(session, { calendarId, startMs, endMs });
    const path = `/open-apis/calendar/v4/calendars/${encodeURIComponent(calendarId)}/events/instance_view`;
    const { data } = await this.authedGet(session, path, {
      start_time: Math.floor(startMs / 1000), end_time: Math.floor(endMs / 1000), user_id_type: 'open_id',
    });
    const events = (data?.items ?? []).map(item => ({
      ...normalizeEvent(item, true), isException: Boolean(item.is_exception),
    }));
    return { calendarId, startMs, endMs, events, mock: false };
  }

  async setSubscription(session, calendarId, resource, subscribe) {
    if (this.isMock) return { calendarId, subscribed: subscribe, mock: true };
    const suffix = subscribe ? 'subscription' : 'unsubscription';
    const path = `/open-apis/calendar/v4/calendars/${encodeURIComponent(calendarId)}/${resource}/${suffix}`;
    await this.authedPost(session, path);
    return { calendarId, subscribed: subscribe, mock: false };
  }

  async calendarDetail(session, calendarId) {
    if (this.isMock) {
      const item = mockCalendars().calendars.find(calendar => calendar.id === calendarId);
      return { calendar: item ? { calendar_id: item.id, summary: item.name, type: item.type, role: item.role } : null, mock: true };
    }
    const res = await this.authedGet(session, `/open-apis/calendar/v4/calendars/${encodeURIComponent(calendarId)}`);
    return { calendar: res?.data?.calendar ?? (res?.data?.calendar_id ? res.data : null), mock: false };
  }

  async writeCalendar(session, properties, calendarId = '') {
    if (this.isMock) return { calendar: { calendar_id: calendarId || 'mock-shared', ...properties }, mock: true };
    const path = '/open-apis/calendar/v4/calendars';
    const res = calendarId
      ? await this.authedPatch(session, `${path}/${encodeURIComponent(calendarId)}`, properties)
      : await this.authedPost(session, path, { ...properties, permissions: 'private' });
    return { calendar: res?.data?.calendar ?? (res?.data?.calendar_id ? res.data : null), mock: false };
  }

  async calendarAcls(session, calendarId, pageToken) {
    if (this.isMock) return { items: [], nextPageToken: '', truncated: false, mock: true };
    const path = `/open-apis/calendar/v4/calendars/${encodeURIComponent(calendarId)}/acls`;
    const { items, nextPageToken, truncated } = await this.#paginate(
      token => this.authedGet(session, path, {
        page_size: 50,
        user_id_type: 'open_id',
        ...(token ? { page_token: token } : {}),
      }),
      res => res?.data?.acls ?? res?.data?.items ?? [],
      pageToken,
    );
    return { items, nextPageToken, truncated, mock: false };
  }

  async deleteCalendar(session, calendarId) {
    if (!this.isMock) {
      await this.authedDelete(session, `/open-apis/calendar/v4/calendars/${encodeURIComponent(calendarId)}`);
    }
    return { calendarId, mock: this.isMock };
  }

  async addCalendarAcl(session, calendarId, openId, role) {
    const acl = { role, scope: { type: 'user', user_id: openId } };
    if (this.isMock) return { acl: { acl_id: 'mock-acl', ...acl }, mock: true };
    const path = `/open-apis/calendar/v4/calendars/${encodeURIComponent(calendarId)}/acls`;
    const { data } = await this.authedPost(session, path, acl, { user_id_type: 'open_id' });
    return { acl: data?.acl ?? data, mock: false };
  }

  async deleteCalendarAcl(session, calendarId, aclId) {
    if (!this.isMock) {
      const path = `/open-apis/calendar/v4/calendars/${encodeURIComponent(calendarId)}/acls/${encodeURIComponent(aclId)}`;
      await this.authedDelete(session, path);
    }
    return { calendarId, aclId, mock: this.isMock };
  }

  async batchCalendarDetails(session, calendarIds) {
    if (this.isMock) {
      const results = await Promise.all(calendarIds.map(id => this.calendarDetail(session, id)));
      return { calendars: results.map(result => result.calendar).filter(Boolean), mock: true };
    }
    const res = await this.authedPost(session, '/open-apis/calendar/v4/calendars/mget', {
      calendar_ids: calendarIds,
    });
    return { calendars: res?.data?.calendars ?? [], mock: false };
  }

  /**
   * 把 YYYY-MM-DD 解析成「该时区当天 00:00 ~ 次日 00:00」的 UTC 毫秒。
   * 不传日期时取该时区的今天。
   */
  dayRange(dateStr) {
    const offsetMs = this.cfg.tzOffsetMinutes * 60 * 1000;

    let noonUtc;
    if (dateStr) {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
      if (!m) throw new Error(`日期格式应为 YYYY-MM-DD，收到 ${dateStr}`);
      noonUtc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    } else {
      const shifted = new Date(Date.now() + offsetMs);
      noonUtc = Date.UTC(
        shifted.getUTCFullYear(),
        shifted.getUTCMonth(),
        shifted.getUTCDate(),
      );
    }

    // noonUtc 其实是「当地 00:00」的日历值，减去偏移才是真正的 UTC 瞬间
    const startMs = noonUtc - offsetMs;
    return { startMs, endMs: startMs + DAY_MS };
  }

  /** 默认取「今天」的毫秒区间；调用方显式给了 start_ms/end_ms 就用调用方的 */
  resolveRange({ startMs, endMs } = {}) {
    if (startMs != null && endMs != null) return { startMs: Number(startMs), endMs: Number(endMs) };
    const today = this.dayRange(undefined);
    return {
      startMs: startMs != null ? Number(startMs) : today.startMs,
      endMs: endMs != null ? Number(endMs) : today.endMs,
    };
  }

  // ---------------------------------------------------------------- 读

  /** GET /calendar/day —— 保留原行为 */
  async dayEvents(session, { date } = {}) {
    const { startMs, endMs } = this.dayRange(date);
    const isoDate = new Date(startMs + this.cfg.tzOffsetMinutes * 60 * 1000)
      .toISOString()
      .slice(0, 10);

    if (this.isMock) {
      const feed = mockDay(isoDate, startMs, this.cfg.tzOffsetMinutes);
      return this.#withMockEventChanges(session, feed, startMs, endMs);
    }

    const calendarId = await this.primaryCalendarId(session);
    const res = await this.authedGet(
      session,
      `/open-apis/calendar/v4/calendars/${encodeURIComponent(calendarId)}/events`,
      {
        start_time: Math.floor(startMs / 1000),
        end_time: Math.floor(endMs / 1000),
        page_size: 100,
      },
    );

    const items = res?.data?.items ?? [];
    const events = items
      .filter((ev) => ev.status !== 'cancelled')
      .map((ev) => normalizeEvent(ev))
      .filter((ev) => ev.endMs > startMs && ev.startMs < endMs)
      .sort((a, b) => a.startMs - b.startMs || a.title.localeCompare(b.title));

    log.debug(
      `${isoDate} 日程 ${events.length} 条（原始 ${items.length} 条，has_more=${res?.data?.has_more}）`,
    );

    return {
      date: isoDate,
      timezoneMinutes: this.cfg.tzOffsetMinutes,
      calendarId,
      events,
      truncated: Boolean(res?.data?.has_more),
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /** GET /calendar/calendars —— 日历列表（飞书会返回主日历，role=owner） */
  async listCalendars(session, { pageToken } = {}) {
    if (this.isMock) return mockCalendars();

    const { items, nextPageToken, truncated } = await this.#paginate(
      (token) => this.authedGet(session, '/open-apis/calendar/v4/calendars', {
        page_size: 100,
        ...(token ? { page_token: token } : {}),
      }),
      (res) => (res?.data?.calendar_list ?? res?.data?.calendars ?? []).map((c) => c?.calendar ?? c),
      pageToken,
    );

    const calendars = items.map((c) => ({
      id: c.calendar_id ?? '',
      name: (c.summary ?? '').trim() || '（未命名日历）',
      type: c.type ?? 'unknown', // primary / shared / resource ...
      role: c.role ?? '',
      isPrimary: c.type === 'primary' || Boolean(c.primary),
      description: c.description ?? '',
    }));
    // 兜底：接口没标记主日历时把第一项当主日历，端侧不至于没有默认选中项
    if (calendars.length && !calendars.some((c) => c.isPrimary)) calendars[0].isPrimary = true;

    return {
      calendars,
      nextPageToken,
      truncated,
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /**
   * GET /calendar/events —— 日程列表。不传 start_ms/end_ms 默认今天。
   * 支持分页：传入 page_token 从第 N 页开始，内部最多翻 5 页，返回继续用的 nextPageToken。
   */
  async listEvents(session, { calendarId, startMs, endMs, pageToken } = {}) {
    const range = this.resolveRange({ startMs, endMs });
    if (this.isMock) {
      const feed = mockEvents(range, pageToken);
      if (calendarId) feed.calendarId = calendarId;
      return this.#withMockEventChanges(session, feed, range.startMs, range.endMs);
    }

    const calId = calendarId || (await this.primaryCalendarId(session));
    const basePath = `/open-apis/calendar/v4/calendars/${encodeURIComponent(calId)}/events`;

    const { items, nextPageToken, truncated } = await this.#paginate(
      (token) => this.authedGet(session, basePath, {
        start_time: Math.floor(range.startMs / 1000),
        end_time: Math.floor(range.endMs / 1000),
        page_size: 100,
        ...(token ? { page_token: token } : {}),
      }),
      (res) => res?.data?.items ?? [],
      pageToken,
    );

    const events = items
      .filter((ev) => ev.status !== 'cancelled')
      .map((ev) => normalizeEvent(ev, true))
      .sort((a, b) => a.startMs - b.startMs || a.title.localeCompare(b.title));

    return {
      calendarId: calId,
      startMs: range.startMs,
      endMs: range.endMs,
      timezoneMinutes: this.cfg.tzOffsetMinutes,
      events,
      nextPageToken,
      truncated,
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /** GET /calendar/events/:eventId —— 日程详情 */
  async eventDetail(session, { eventId, calendarId } = {}) {
    if (!eventId) throw new Error('缺少 eventId');
    if (this.isMock) {
      const detail = mockEventDetail(eventId, calendarId);
      const changes = this.#mockCalendarChanges(session, detail.calendarId);
      return { ...detail, event: changes.get(eventId) ?? detail.event };
    }

    const calId = calendarId || (await this.primaryCalendarId(session));
    const res = await this.authedGet(
      session,
      `/open-apis/calendar/v4/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(eventId)}`,
    );
    const ev = res?.data?.event ?? {};
    return {
      calendarId: calId,
      event: {
        ...normalizeEvent(ev, true),
        canManage: ev.organizer_calendar_id === calId,
      },
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  #mockCalendarChanges(session, calendarId) {
    const key = JSON.stringify([session.openId, calendarId]);
    if (!this.mockEventChanges.has(key)) this.mockEventChanges.set(key, new Map());
    return this.mockEventChanges.get(key);
  }

  #withMockEventChanges(session, feed, startMs, endMs) {
    const changes = this.#mockCalendarChanges(session, feed.calendarId);
    return {
      ...feed,
      events: [
        ...feed.events.filter((event) => !changes.has(event.id)),
        ...[...changes.values()].filter((event) =>
          event.status !== 'cancelled' && event.startMs < endMs && event.endMs > startMs),
      ].sort((a, b) => a.startMs - b.startMs),
    };
  }

  async replyEvent(session, { eventId, calendarId, status }) {
    if (this.isMock) {
      const detail = await this.eventDetail(session, { eventId, calendarId });
      this.#mockCalendarChanges(session, detail.calendarId).set(eventId, {
        ...detail.event, selfRsvpStatus: status,
      });
    } else {
      const calId = calendarId || (await this.primaryCalendarId(session));
      await this.authedPost(
        session,
        `/open-apis/calendar/v4/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(eventId)}/reply`,
        { rsvp_status: status },
      );
    }
    return { status };
  }

  async #attendeeTarget(session, calendarId, eventId) {
    const calId = calendarId || (this.isMock ? 'mock-primary' : await this.primaryCalendarId(session));
    const path = `/open-apis/calendar/v4/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(eventId)}/attendees`;
    return { path, key: JSON.stringify([session.openId, calId, eventId]) };
  }

  #mockAttendeeItems(key, eventId) {
    if (!this.mockAttendees.has(key)) {
      const event = mockEvents({ startMs: Date.now(), endMs: Date.now() + DAY_MS }).events
        .find((item) => item.id === eventId);
      this.mockAttendees.set(key, (event?.attendees ?? []).map((item) => ({
        ...item, attendeeId: `mock-attendee-${item.id}`, userId: item.id,
        organizer: false, optional: false,
      })));
    }
    return this.mockAttendees.get(key);
  }

  async listAttendees(session, { eventId, calendarId, pageToken }) {
    const { path, key } = await this.#attendeeTarget(session, calendarId, eventId);
    if (this.isMock) {
      return { attendees: this.#mockAttendeeItems(key, eventId), nextPageToken: null };
    }
    const { items, nextPageToken } = await this.#paginate(
      (token) => this.authedGet(session, path, {
        user_id_type: 'open_id',
        page_size: 50,
        page_token: token,
      }),
      (res) => res.data?.items,
      pageToken,
    );
    return { attendees: items.map(normalizeAttendee), nextPageToken };
  }

  async inviteAttendees(session, { eventId, calendarId, userIds, notify }) {
    const { path, key } = await this.#attendeeTarget(session, calendarId, eventId);
    const ids = [...new Set(userIds)];
    if (this.isMock) {
      const items = this.#mockAttendeeItems(key, eventId);
      const existing = new Set(items.map((item) => item.userId));
      for (const id of ids.filter((id) => !existing.has(id))) {
        items.push(normalizeAttendee({
          attendee_id: `mock-attendee-${id}`, user_id: id, type: 'user', rsvp_status: 'needs_action',
        }));
      }
    } else {
      await this.authedPost(session, path, {
        attendees: ids.map((id) => ({ type: 'user', user_id: id })),
        need_notification: notify,
      });
    }
    return { ok: true };
  }

  async removeAttendee(session, { eventId, calendarId, attendeeId, notify }) {
    return this.removeAttendees(session, { eventId, calendarId, attendeeIds: [attendeeId], notify });
  }

  async removeAttendees(session, { eventId, calendarId, attendeeIds, notify }) {
    const { path, key } = await this.#attendeeTarget(session, calendarId, eventId);
    if (this.isMock) {
      const items = this.#mockAttendeeItems(key, eventId);
      this.mockAttendees.set(key, items.filter((item) => !attendeeIds.includes(item.attendeeId) || item.organizer));
    } else {
      await this.authedPost(session, `${path}/batch_delete`, {
        attendee_ids: attendeeIds,
        need_notification: notify,
      });
    }
    return { ok: true };
  }

  /** GET /calendar/events/:eventId/instances —— 重复日程展开（按时间窗裁剪） */
  async eventInstances(session, { eventId, calendarId, startMs, endMs, pageToken } = {}) {
    if (!eventId) throw new Error('缺少 eventId');
    const range = this.resolveRange({ startMs, endMs });
    if (this.isMock) return mockInstances(eventId, range);

    const calId = calendarId || (await this.primaryCalendarId(session));
    const path = `/open-apis/calendar/v4/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(eventId)}/instances`;

    const { items, nextPageToken, truncated } = await this.#paginate(
      (token) => this.authedGet(session, path, {
        start_time: Math.floor(range.startMs / 1000),
        end_time: Math.floor(range.endMs / 1000),
        page_size: 100,
        ...(token ? { page_token: token } : {}),
      }),
      (res) => res?.data?.items ?? [],
      pageToken,
    );

    const instances = items.map((ev) => ({
      eventId: ev.event_id ?? eventId,
      startMs: toMs(ev.start_time ?? {}),
      endMs: toMs(ev.end_time ?? {}) || toMs(ev.start_time ?? {}),
      isException: Boolean(ev.is_exception),
      status: ev.status ?? 'confirmed',
      title: (ev.summary ?? '').trim(),
    }));

    return {
      eventId,
      calendarId: calId,
      startMs: range.startMs,
      endMs: range.endMs,
      instances,
      nextPageToken,
      truncated,
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /**
   * GET /calendar/freebusy —— 忙闲查询。
   * freebusy/batch 使用 RFC3339 时间和 open_id。
   */
  async freebusy(session, { userIds, startMs, endMs } = {}) {
    const ids = Array.isArray(userIds) ? userIds : String(userIds ?? '').split(',').filter(Boolean);
    if (!ids.length) ids.push(session.openId);
    const range = this.resolveRange({ startMs, endMs });
    if (this.isMock) return mockFreebusy(ids, range);

    const bounds = {
      time_min: toRfc3339(range.startMs, this.cfg.tzOffsetMinutes),
      time_max: toRfc3339(range.endMs, this.cfg.tzOffsetMinutes),
      only_busy: true,
    };
    const res = await this.authedPost(session, '/open-apis/calendar/v4/freebusy/batch', {
      ...bounds,
      user_ids: ids,
    });
    const lists = res?.data?.freebusy_lists ?? [];
    const users = lists.map((l) => ({
      userId: l.user_id ?? '',
      busy: normalizeBusySlots(l.freebusy_items),
    }));
    // 批量查询会省略没有时段的联系人。用同一个用户身份确认空闲，
    // 以免把因权限而查不到的联系人当作全天空闲。
    const missingIds = [...new Set(ids)].filter((id) => !users.some((user) => user.userId === id)).slice(0, 10);
    const missing = await Promise.allSettled(missingIds.map(async (userId) => {
      const reply = await this.authedPost(session, '/open-apis/calendar/v4/freebusy/list', {
        ...bounds, user_id: userId,
      });
      return { userId, busy: normalizeBusySlots(reply.data?.freebusy_list) };
    }));
    for (const result of missing) if (result.status === 'fulfilled') users.push(result.value);
    return {
      userIds: ids,
      startMs: range.startMs,
      endMs: range.endMs,
      timezoneMinutes: this.cfg.tzOffsetMinutes,
      users,
      nextPageToken: null,
      truncated: false,
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  async roomFreebusy({ roomId, startMs, endMs }) {
    const range = this.resolveRange({ startMs, endMs });
    if (this.isMock) return { busy: mockFreebusy([roomId], range).users[0].busy, mock: true };
    const token = await this.auth.getTenantAccessToken();
    const res = await feishuRequest(`${this.cfg.openBase}/open-apis/calendar/v4/freebusy/list`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: {
        room_id: roomId,
        time_min: toRfc3339(range.startMs, this.cfg.tzOffsetMinutes),
        time_max: toRfc3339(range.endMs, this.cfg.tzOffsetMinutes),
        only_busy: true,
      },
    });
    return {
      busy: normalizeBusySlots(res.data?.freebusy_list),
      mock: false,
    };
  }

  /** GET /calendar/rooms —— 会议室列表/查询。SDK 中会议室接口在 vc/v1/rooms。 */
  async listRooms(session, { pageToken, keyword, roomLevelId } = {}) {
    if (this.isMock) return mockRooms(pageToken);

    // vc/v1/rooms 明确不接受 user_access_token（99991668 user access token not support），
    // 必须用租户令牌。app_secret 只在中继，getTenantAccessToken 进程内缓存。
    // 另外 vc/v1/rooms/search 两种令牌都不认：user 缺 vc:room scope（99991679），
    // tenant 直接 Invalid access token（99991663）。所以关键词改为拉全量后本地过滤，
    // 过滤的仍然是飞书返回的真实会议室，不引入假数据。
    const tenantToken = await this.auth.getTenantAccessToken();
    const { items, nextPageToken, truncated } = await this.#paginate(
      (token) =>
        feishuRequest(`${this.cfg.openBase}/open-apis/vc/v1/rooms`, {
          headers: { Authorization: `Bearer ${tenantToken}` },
          query: {
            page_size: 100,
            ...(token ? { page_token: token } : {}),
            ...(roomLevelId ? { room_level_id: roomLevelId } : {}),
          },
        }),
      (res) => res?.data?.rooms ?? [],
      pageToken,
    );

    const kw = String(keyword ?? '').trim().toLowerCase();
    let rooms = items.map(normalizeRoom);
    if (kw) {
      rooms = rooms.filter((r) =>
        `${r.name} ${r.description} ${(r.path || []).join(' ')}`.toLowerCase().includes(kw),
      );
    }
    return { rooms, keyword, nextPageToken, truncated, fetchedAt: Date.now(), mock: false };
  }

  // ---------------------------------------------------------------- 写

  /** POST /calendar/events —— 创建日程 */
  async createEvent(session, body = {}) {
    const roomId = body.room_id;
    if (this.isMock) {
      const result = mockWrite('create', body, randomUUID());
      Object.assign(result.event, mockEventFields(this.#buildEventPayload(body)));
      this.#mockCalendarChanges(session, result.calendarId).set(result.eventId, result.event);
      return roomId ? { ...result, roomBookingStatus: "accept" } : result;
    }

    const calId = body.calendar_id || (await this.primaryCalendarId(session));
    const payload = this.#buildEventPayload(body);
    delete payload.room_id;
    const res = await this.authedPost(
      session,
      `/open-apis/calendar/v4/calendars/${encodeURIComponent(calId)}/events`,
      payload,
    );
    const ev = res?.data?.event ?? {};
    let roomBookingStatus;
    if (roomId && ev.event_id) {
      try {
        const added = await this.authedPost(
          session,
          `/open-apis/calendar/v4/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(ev.event_id)}/attendees`,
          { attendees: [{ type: 'resource', room_id: roomId }] },
        );
        const room = added.data?.attendees?.find((item) => item.room_id === roomId);
        roomBookingStatus = room?.rsvp_status || 'needs_action';
      } catch {
        // 已有日程 ID。保留日程并单独报告会议室结果，避免重试新建时重复创建。
        roomBookingStatus = 'unconfirmed';
      }
    }
    return {
      calendarId: calId,
      eventId: ev.event_id ?? '',
      event: normalizeEvent(ev, true),
      ...(roomId ? { roomBookingStatus } : {}),
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /** PATCH /calendar/events/:eventId —— 更新日程 */
  async updateEvent(session, { eventId, body = {} } = {}) {
    if (!eventId) throw new Error('缺少 eventId');
    if (this.isMock) {
      const detail = await this.eventDetail(session, { eventId, calendarId: body.calendar_id });
      const event = { ...detail.event, ...mockEventFields(this.#buildEventPayload(body, { partial: true })) };
      this.#mockCalendarChanges(session, detail.calendarId).set(eventId, event);
      return { ...detail, eventId, event };
    }

    const calId = body.calendar_id || (await this.primaryCalendarId(session));
    const payload = this.#buildEventPayload(body, { partial: true });
    const res = await this.authedPatch(
      session,
      `/open-apis/calendar/v4/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(eventId)}`,
      payload,
    );
    const ev = res?.data?.event ?? {};
    return {
      calendarId: calId,
      eventId: ev.event_id ?? eventId,
      event: normalizeEvent(ev, true),
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /** DELETE /calendar/events/:eventId —— 删除日程 */
  async deleteEvent(session, { eventId, calendarId } = {}) {
    if (!eventId) throw new Error('缺少 eventId');
    if (this.isMock) {
      const detail = await this.eventDetail(session, { eventId, calendarId });
      this.#mockCalendarChanges(session, detail.calendarId).set(eventId, { ...detail.event, status: 'cancelled' });
      return { deleted: true, eventId, calendarId: detail.calendarId, fetchedAt: Date.now(), mock: true };
    }
    const calId = calendarId || (await this.primaryCalendarId(session));
    await this.authedDelete(
      session,
      `/open-apis/calendar/v4/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(eventId)}`,
    );
    return { deleted: true, eventId, calendarId: calId, fetchedAt: Date.now(), mock: false };
  }

  /**
   * POST /calendar/rooms/book —— 预约会议室。
   *
   * 创建日程后添加会议室资源，飞书异步确认预订。
   */
  async bookRoom(session, body = {}) {
    const roomId = body.room_id ?? body.roomId;
    if (!roomId) throw new Error('缺少 room_id');
    if (this.isMock) return mockBookRoom(body, roomId);

    const calId = body.calendar_id || (await this.primaryCalendarId(session));
    const startMs = Number(body.start_ms);
    const endMs = Number(body.end_ms);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      throw new Error('预约会议室需要有效的起止时间');
    }

    const attendees = [{ type: 'resource', room_id: roomId }];
    for (const uid of body.attendee_ids ?? []) attendees.push({ type: 'user', user_id: uid });

    const payload = {
      summary: body.summary ?? '会议室预约',
      description: body.description ?? '',
      start_time: { timestamp: String(Math.floor(startMs / 1000)) },
      end_time: { timestamp: String(Math.floor(endMs / 1000)) },
      ...(body.reminders ? { reminders: body.reminders } : {}),
    };
    const path = `/open-apis/calendar/v4/calendars/${encodeURIComponent(calId)}/events`;
    const res = await this.authedPost(session, path, payload);
    const event = res?.data?.event ?? {};
    if (!event.event_id) throw new Error('未拿到创建后的日程 ID');
    const eventPath = `${path}/${encodeURIComponent(event.event_id)}`;
    let bookingStatus;
    try {
      const added = await this.authedPost(session, `${eventPath}/attendees`, { attendees });
      const room = added.data?.attendees?.find((item) => item.room_id === roomId);
      bookingStatus = room?.rsvp_status || 'needs_action';
    } catch (err) {
      try {
        await this.authedDelete(session, eventPath);
      } catch {
        throw new Error('日程已创建，会议室未确认。请在日历中查看该日程', { cause: err });
      }
      throw err;
    }
    return {
      booked: bookingStatus === 'accept',
      bookingStatus,
      roomId,
      calendarId: calId,
      eventId: event.event_id ?? '',
      event: normalizeEvent(event, true),
      startMs,
      endMs,
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  // ---------------------------------------------------------------- 内部

  /**
   * 通用分页：从 pageToken 开始最多翻 MAX_PAGES 页，聚合 items。
   * @param fn (token) => Promise<res>
   * @param pick (res) => array
   */
  async #paginate(fn, pick, startToken) {
    const items = [];
    let token = startToken || undefined;
    let hasMore = true;
    let pageCount = 0;
    while (hasMore && pageCount < MAX_PAGES) {
      const res = await fn(token);
      items.push(...(pick(res) ?? []));
      token = res?.data?.page_token ?? '';
      hasMore = Boolean(res?.data?.has_more) && Boolean(token);
      pageCount += 1;
    }
    return {
      items,
      nextPageToken: hasMore && token ? token : null,
      truncated: hasMore && Boolean(token),
    };
  }

  /**
   * 构造飞书 create/patch event 的 data。
   * 直接传飞书原生 payload（含 start_time/end_time 对象）就原样透传；
   * 否则接受端侧简写 {summary,start_ms,end_ms,description,location,reminders,attendee_ids,...}。
   */
  #buildEventPayload(body, { partial = false } = {}) {
    if (body.start_time && body.end_time) {
      // 原生 payload：去掉我们自己的辅助字段，其余交给飞书
      const { calendar_id, start_ms, end_ms, attendee_ids, ...rest } = body;
      void calendar_id; void start_ms; void end_ms; void attendee_ids;
      return rest;
    }

    const payload = {};
    if (body.summary != null) payload.summary = body.summary;
    if (body.description != null) payload.description = body.description;
    if (body.location != null) {
      payload.location = typeof body.location === 'string' ? { name: body.location } : body.location;
    }
    if (body.reminders != null) payload.reminders = body.reminders;
    if (body.recurrence != null) payload.recurrence = body.recurrence;
    if (body.vchat != null) payload.vchat = body.vchat;
    if (body.color != null) payload.color = body.color;
    // 飞书 calendar v4 原生字段：忙闲 / 公开范围，端侧「创建日程」表单直接选
    if (body.free_busy_status != null) payload.free_busy_status = body.free_busy_status;
    if (body.visibility != null) payload.visibility = body.visibility;

    if (!partial) {
      const startMs = Number(body.start_ms);
      const endMs = Number(body.end_ms);
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) throw new Error('创建日程需要 start_ms 与 end_ms');
      payload.start_time = { timestamp: String(Math.floor(startMs / 1000)) };
      payload.end_time = { timestamp: String(Math.floor(endMs / 1000)) };
    } else {
      if (body.start_ms != null) payload.start_time = { timestamp: String(Math.floor(Number(body.start_ms) / 1000)) };
      if (body.end_ms != null) payload.end_time = { timestamp: String(Math.floor(Number(body.end_ms) / 1000)) };
    }

    if (Array.isArray(body.attendee_ids) && body.attendee_ids.length) {
      payload.attendees = body.attendee_ids.map((id) => ({ type: 'user', user_id: id }));
    }
    return payload;
  }
}

function normalizeAttendee(item) {
  return {
    attendeeId: item.attendee_id ?? '',
    userId: item.user_id ?? '',
    displayName: item.display_name || item.third_party_email || item.user_id || item.room_id || item.chat_id || '',
    type: item.type ?? '',
    rsvpStatus: item.rsvp_status ?? '',
    organizer: Boolean(item.is_organizer),
    optional: Boolean(item.is_optional),
  };
}

/** 飞书日程 -> 端侧字段。时间统一成毫秒，端侧不用再关心秒/timestamp/date 三种写法 */
function normalizeEvent(ev, detailed = false) {
  const start = ev.start_time ?? {};
  const end = ev.end_time ?? {};
  const startMs = toMs(start);
  const endMs = toMs(end) || startMs;

  const out = {
    id: ev.event_id ?? '',
    title: (ev.summary ?? '').trim() || '（无标题日程）',
    startMs,
    endMs,
    /** 飞书全天日程用 date 字段，没有具体时刻 */
    allDay: Boolean(start.date) || Boolean(ev.is_all_day),
    location: ev.location?.name ?? '',
    organizer: ev.event_organizer?.display_name ?? '',
    status: ev.status ?? 'confirmed',
  };
  if (detailed) {
    out.startDate = start.date ?? '';
    out.endDate = end.date ?? '';
    out.startTimezone = start.timezone ?? '';
    out.endTimezone = end.timezone ?? '';
    out.selfRsvpStatus = ev.self_rsvp_status ?? '';
    out.description = ev.description ?? '';
    out.visibility = ev.visibility ?? '';
    out.freeBusyStatus = ev.free_busy_status ?? '';
    out.reminders = (ev.reminders ?? []).map((r) => r.minutes).filter((n) => n != null);
    out.recurrence = ev.recurrence ?? '';
    out.attendees = (ev.attendees ?? []).map((a) => ({
      id: a.user_id ?? a.room_id ?? a.chat_id ?? '',
      displayName: a.display_name ?? '',
      type: a.type ?? 'user',
      rsvpStatus: a.rsvp_status ?? '',
    }));
    const meetingUrl = ev.vchat?.meeting_url ?? '';
    out.vchat = ev.vchat
      ? {
          vcType: ev.vchat.vc_type ?? '',
          meetingUrl,
          // 实测部分租户 vc_info.meeting_no 为空，但 9 位会议号就在 /j/<no> 里。
          // 端侧「会中与会后」全靠这个会议号换 meeting_id，缺了会拼出 /instances/unknown。
          meetingNo: ev.vchat.vc_info?.meeting_no || extractMeetingNo(meetingUrl),
        }
      : null;
  }
  return out;
}

/** 从会议链接里兜底提取 9 位会议号（vc_info 缺失时） */
function extractMeetingNo(url) {
  const s = String(url ?? '');
  return (s.match(/\/j\/(\d{9})/) || s.match(/(\d{9})/) || [])[1] ?? '';
}

function normalizeRoom(r) {
  return {
    id: r.room_id ?? '',
    name: r.name ?? '',
    capacity: r.capacity ?? 0,
    description: r.description ?? '',
    levelId: r.room_level_id ?? '',
    path: r.path ?? [],
    available: r.room_status?.status ?? true,
    devices: (r.device ?? []).map((d) => d.name),
  };
}

function normalizeBusySlots(items = []) {
  return items.map((item) => ({
    startMs: Date.parse(item.start_time),
    endMs: Date.parse(item.end_time),
    rsvpStatus: item.rsvp_status ?? '',
  })).filter((item) => Number.isFinite(item.startMs) && Number.isFinite(item.endMs) && item.endMs > item.startMs);
}

function toMs(t) {
  if (t.timestamp) return Number(t.timestamp) * 1000;
  if (t.date) return Date.parse(`${t.date}T00:00:00Z`);
  return 0;
}

// ------------------------------------------------------------------ mock

/** mock 模式：编几场像样的会，方便在没有权限时先把三屏布局调出来 */
function mockDay(date, startMs, timezoneMinutes) {
  const at = (h, m = 0) => startMs + (h * 60 + m) * 60 * 1000;
  const events = [
    { id: 'mk-1', title: '周会', startMs: at(9, 30), endMs: at(10, 30), allDay: false, location: '3F 会议室 A', organizer: '张瑾' },
    { id: 'mk-2', title: '和产品对齐空间版需求', startMs: at(14), endMs: at(15), allDay: false, location: '线上', organizer: '张瑾' },
    { id: 'mk-3', title: '季度复盘', startMs: at(16), endMs: at(17, 30), allDay: false, location: '5F 大会议室', organizer: '李娜' },
  ].map((e) => ({ ...e, status: 'confirmed' }));

  return {
    date,
    timezoneMinutes: timezoneMinutes ?? 480,
    calendarId: 'mock-primary',
    events,
    truncated: false,
    fetchedAt: Date.now(),
    mock: true,
  };
}

function mockCalendars() {
  return {
    calendars: [
      { id: 'mock-primary', name: '张瑾的日历', type: 'primary', role: 'owner', isPrimary: true, description: '主日历' },
      { id: 'mock-shared', name: '产品团队日历', type: 'shared', role: 'reader', isPrimary: false, description: '共享日历' },
    ],
    nextPageToken: null,
    truncated: false,
    fetchedAt: Date.now(),
    mock: true,
  };
}

function mockEvents(range, pageToken) {
  const at = (h, m = 0) => range.startMs + (h * 60 + m) * 60 * 1000;
  const now = Date.now();
  // 视频会议页：按「现在」分三组，mock 里各放一条，保证三组都有内容可看
  const videoMeetings = [
    { id: 'mk-ev-vc-1', title: '空间版周会（进行中）', startMs: now - 15 * 60_000, endMs: now + 45 * 60_000, allDay: false, location: '线上', organizer: '张瑾', description: '同步各模块进度', reminders: [5], recurrence: 'FREQ=WEEKLY', attendees: [{ id: 'ou_mock_2', displayName: '李娜', type: 'user', rsvpStatus: 'accept' }], vchat: { vcType: 'vc', meetingUrl: 'https://example.mock/meet/610200311', meetingNo: '610200311' }, status: 'confirmed' },
    { id: 'mk-ev-vc-2', title: '需求对齐（即将开始）', startMs: now + 2 * 3600_000, endMs: now + 3 * 3600_000, allDay: false, location: '3F 会议室 A', organizer: '李娜', description: '对齐搜索与视频会议范围', reminders: [10], recurrence: '', attendees: [], vchat: { vcType: 'vc', meetingUrl: 'https://example.mock/meet/610200312', meetingNo: '610200312' }, status: 'confirmed' },
    { id: 'mk-ev-vc-3', title: '昨日设计评审（历史）', startMs: now - 26 * 3600_000, endMs: now - 25 * 3600_000, allDay: false, location: '线上', organizer: '王强', description: '评审会议详情页版式', reminders: [15], recurrence: '', attendees: [{ id: 'ou_mock_1', displayName: '张瑾', type: 'user', rsvpStatus: 'accept' }], vchat: { vcType: 'vc', meetingUrl: 'https://example.mock/meet/610200313', meetingNo: '610200313' }, status: 'confirmed' },
  ];
  const events = [
    ...videoMeetings,
    { id: 'mk-ev-1', title: '早会', startMs: at(9), endMs: at(9, 30), allDay: false, location: '3F A', organizer: '张瑾', description: '站会', reminders: [10], recurrence: '', attendees: [], vchat: null, status: 'confirmed' },
    { id: 'mk-ev-2', title: '需求评审', startMs: at(11), endMs: at(12), allDay: false, location: '线上', organizer: '李娜', description: '空间版评审', reminders: [15], recurrence: 'FREQ=WEEKLY', attendees: [{ id: 'ou_mock_2', displayName: '李娜', type: 'user', rsvpStatus: 'accept' }], vchat: { vcType: 'vc', meetingUrl: 'https://example.mock/meet', meetingNo: '123456789' }, status: 'confirmed' },
    { id: 'mk-ev-3', title: '全天：出差', startMs: at(0), endMs: at(24), allDay: true, location: '', organizer: '张瑾', description: '', reminders: [], recurrence: '', attendees: [], vchat: null, status: 'confirmed' },
  ];
  return {
    calendarId: 'mock-primary',
    startMs: range.startMs,
    endMs: range.endMs,
    timezoneMinutes: 480,
    events,
    nextPageToken: null,
    truncated: false,
    pageToken: pageToken ?? null,
    fetchedAt: Date.now(),
    mock: true,
  };
}

function mockEventDetail(eventId, calendarId) {
  const events = mockEvents({ startMs: Date.now(), endMs: Date.now() + DAY_MS }, undefined).events;
  const base = events.find((event) => event.id === eventId) ?? events[1];
  return {
    calendarId: calendarId || 'mock-primary',
    event: {
      ...base, id: eventId, description: '这是一条 mock 日程详情', reminders: [5, 15],
      canManage: eventId !== 'mk-ev-vc-2',
      selfRsvpStatus: eventId === 'mk-ev-vc-2' ? 'needs_action' : '',
    },
    fetchedAt: Date.now(),
    mock: true,
  };
}

function mockInstances(eventId, range) {
  const step = DAY_MS;
  const instances = [];
  for (let i = 0; i < 3; i++) {
    const s = range.startMs + i * step + 10 * 3600 * 1000;
    instances.push({ eventId: `${eventId}_${i}`, startMs: s, endMs: s + 3600 * 1000, isException: i === 1, status: 'confirmed', title: '重复日程' });
  }
  return {
    eventId,
    calendarId: 'mock-primary',
    startMs: range.startMs,
    endMs: range.endMs,
    instances,
    nextPageToken: null,
    truncated: false,
    fetchedAt: Date.now(),
    mock: true,
  };
}

function mockFreebusy(userIds, range) {
  const users = userIds.map((uid, i) => ({
    userId: uid,
    busy: [
      { startMs: range.startMs + (9 + i) * 3600 * 1000, endMs: range.startMs + (10 + i) * 3600 * 1000, rsvpStatus: 'accept' },
    ],
  }));
  return {
    userIds,
    startMs: range.startMs,
    endMs: range.endMs,
    timezoneMinutes: 480,
    users,
    nextPageToken: null,
    truncated: false,
    fetchedAt: Date.now(),
    mock: true,
  };
}

function mockRooms(pageToken) {
  const rooms = [
    { id: 'room-mk-1', name: '3F 会议室 A', capacity: 8, description: '带投屏', levelId: 'lvl-mk-1', path: ['3F'], available: true, devices: ['电视', '视频会议终端'] },
    { id: 'room-mk-2', name: '5F 大会议室', capacity: 30, description: '大型培训', levelId: 'lvl-mk-1', path: ['5F'], available: true, devices: ['投影', '麦克风'] },
  ];
  return { rooms, nextPageToken: null, truncated: false, pageToken: pageToken ?? null, fetchedAt: Date.now(), mock: true };
}

function mockWrite(action, body = {}, eventId = 'mock-new-event') {
  const startMs = Number(body.start_ms ?? Date.now());
  const endMs = Number(body.end_ms ?? startMs + 3600 * 1000);
  const event = {
    id: body.event_id ?? eventId,
    title: body.summary ?? '（mock 日程）',
    startMs,
    endMs,
    allDay: false,
    location: typeof body.location === 'string' ? body.location : (body.location?.name ?? ''),
    canManage: true,
    organizer: '张瑾',
    status: 'confirmed',
    description: body.description ?? '',
    reminders: [],
    recurrence: body.recurrence ?? '',
    attendees: [],
    vchat: body.vchat ?? null,
  };
  return {
    action,
    calendarId: body.calendar_id ?? 'mock-primary',
    eventId: event.id,
    event,
    fetchedAt: Date.now(),
    mock: true,
  };
}

function mockEventFields(payload) {
  const fields = {};
  if ('summary' in payload) fields.title = payload.summary;
  if ('location' in payload) fields.location = payload.location?.name ?? '';
  if (payload.start_time) {
    fields.startMs = toMs(payload.start_time);
    fields.allDay = Boolean(payload.start_time.date);
    fields.startDate = payload.start_time.date ?? '';
  }
  if (payload.end_time) {
    fields.endMs = toMs(payload.end_time) + (payload.end_time.date ? DAY_MS : 0);
    fields.endDate = payload.end_time.date ? new Date(fields.endMs).toISOString().slice(0, 10) : '';
  }
  return fields;
}

function mockBookRoom(body, roomId) {
  const startMs = Number(body.start_ms ?? Date.now());
  const endMs = Number(body.end_ms ?? startMs + 3600 * 1000);
  return {
    booked: true,
    roomId,
    calendarId: body.calendar_id ?? 'mock-primary',
    eventId: 'mock-booking-event',
    event: mockWrite('create', body, 'mock-booking-event').event,
    startMs,
    endMs,
    limitations: ['mock 模式：飞书没有独立预约会议室接口，实际通过创建带 resource 参与者的日程占用会议室'],
    fetchedAt: Date.now(),
    mock: true,
  };
}
