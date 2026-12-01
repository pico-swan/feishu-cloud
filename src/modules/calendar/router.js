import express from 'express';
import { createLogger } from '../../lib/logger.js';
import { requireSession } from '../../lib/session-guard.js';
import { FeishuError } from '../../feishu/http.js';

const log = createLogger('calendar:router');

function validTimeRange(startMs, endMs) {
  return Number.isSafeInteger(startMs) && Number.isSafeInteger(endMs) &&
    startMs > 0 && endMs <= 8.64e15 && Math.floor(endMs / 1000) > Math.floor(startMs / 1000);
}

function changeSubscription(calendar, resource, subscribe) {
  return async (req, res, next) => {
    try {
      res.json(await calendar.setSubscription(req.session, req.params.calendarId, resource, subscribe));
    } catch (err) {
      next(err);
    }
  };
}

export function createCalendarModule(calendar, auth) {
  const router = express.Router();
  const authed = requireSession(auth);

  const q = (req, key) => (req.query[key] != null ? String(req.query[key]) : undefined);
  const ms = (req, key) => (req.query[key] != null ? Number(req.query[key]) : undefined);

  /**
   * 某一天的日程。date 省略时取「该时区的今天」，端侧首屏不用自己算日期。
   * GET /calendar/day?date=2026-11-17
   */
  router.get('/day', authed, async (req, res, next) => {
    try {
      res.json(await calendar.dayEvents(req.session, { date: q(req, 'date') }));
    } catch (err) {
      next(err);
    }
  });

  /** 日历列表（含主日历）。GET /calendar/calendars?page_token= */
  router.get('/calendars', authed, async (req, res, next) => {
    try {
      res.json(await calendar.listCalendars(req.session, { pageToken: q(req, 'page_token') }));
    } catch (err) {
      next(err);
    }
  });

  /** 查询当前账号的主日历。GET /calendar/calendars/primary */
  router.get('/calendars/primary', authed, async (req, res, next) => {
    try {
      res.json(await calendar.primaryCalendar(req.session));
    } catch (err) {
      next(err);
    }
  });

  /** 创建自定义日历。POST /calendar/calendars { summary, description? } */
  router.post('/calendars', authed, async (req, res, next) => {
    const { summary, description } = req.body ?? {};
    if (typeof summary !== 'string' || !summary.trim() ||
        (description !== undefined && typeof description !== 'string')) {
      return res.status(400).json({ error: 'invalid_calendar', message: '请输入有效的日历名称和说明' });
    }
    try {
      res.json(await calendar.writeCalendar(req.session, { summary: summary.trim(), description }));
    } catch (err) {
      next(err);
    }
  });

  /** 搜索日历。POST /calendar/calendars/search */
  router.post('/calendars/search', authed, async (req, res, next) => {
    const keyword = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
    if (!keyword) return res.status(400).json({ error: 'invalid_calendar_search', message: '请输入日历搜索词' });
    try {
      res.json(await calendar.searchCalendars(req.session, keyword, q(req, 'page_token')));
    } catch (err) {
      next(err);
    }
  });

  /** 搜索指定日历的日程。POST /calendar/calendars/:calendarId/events/search */
  router.post('/calendars/:calendarId/events/search', authed, async (req, res, next) => {
    const { query: keyword = '', start_ms: startMs, end_ms: endMs } = req.body ?? {};
    const hasRange = startMs !== undefined || endMs !== undefined;
    if (typeof keyword !== 'string' || (!keyword.trim() && !hasRange) ||
        (hasRange && !validTimeRange(startMs, endMs))) {
      return res.status(400).json({ error: 'invalid_event_search', message: '请输入日程搜索词或有效的毫秒时间范围' });
    }
    try {
      res.json(await calendar.searchEvents(req.session, {
        calendarId: req.params.calendarId, keyword: keyword.trim(), startMs, endMs, pageToken: q(req, 'page_token'),
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 查询日历的日程实例视图。GET /calendar/calendars/:calendarId/events/instance-view */
  router.get('/calendars/:calendarId/events/instance-view', authed, async (req, res, next) => {
    const startMs = ms(req, 'start_ms'), endMs = ms(req, 'end_ms');
    if (!validTimeRange(startMs, endMs)) {
      return res.status(400).json({ error: 'invalid_instance_view_range', message: '请输入有效的毫秒时间范围' });
    }
    try {
      res.json(await calendar.eventInstanceView(req.session, { calendarId: req.params.calendarId, startMs, endMs }));
    } catch (err) {
      next(err);
    }
  });

  /** 订阅日程变更事件。POST /calendar/calendars/:calendarId/events/subscription */
  router.post('/calendars/:calendarId/events/subscription', authed, changeSubscription(calendar, 'events', true));

  /** 取消订阅日程变更事件。POST /calendar/calendars/:calendarId/events/unsubscription */
  router.post('/calendars/:calendarId/events/unsubscription', authed, changeSubscription(calendar, 'events', false));

  /** 日历详情。GET /calendar/calendars/:calendarId */
  router.get('/calendars/:calendarId', authed, async (req, res, next) => {
    try {
      res.json(await calendar.calendarDetail(req.session, req.params.calendarId));
    } catch (err) {
      next(err);
    }
  });

  /** 编辑日历信息。PATCH /calendar/calendars/:calendarId */
  router.patch('/calendars/:calendarId', authed, async (req, res, next) => {
    const { summary, description, summary_alias: summaryAlias, color } = req.body ?? {};
    if ([summary, description, summaryAlias, color].every(value => value === undefined) ||
        (summary !== undefined && (typeof summary !== 'string' || !summary.trim())) ||
        (description !== undefined && typeof description !== 'string') ||
        (summaryAlias !== undefined && typeof summaryAlias !== 'string') ||
        (color !== undefined && !Number.isInteger(color))) {
      return res.status(400).json({ error: 'invalid_calendar', message: '请输入有效的日历名称、说明、别名或颜色' });
    }
    try {
      res.json(await calendar.writeCalendar(req.session, {
        summary: summary?.trim(), description, summary_alias: summaryAlias, color,
      }, req.params.calendarId));
    } catch (err) {
      next(err);
    }
  });

  /** 读取日历访问权限。GET /calendar/calendars/:calendarId/acls?page_token= */
  router.get('/calendars/:calendarId/acls', authed, async (req, res, next) => {
    try {
      res.json(await calendar.calendarAcls(req.session, req.params.calendarId, q(req, 'page_token')));
    } catch (err) {
      next(err);
    }
  });

  /** 删除共享日历。DELETE /calendar/calendars/:calendarId */
  router.delete('/calendars/:calendarId', authed, async (req, res, next) => {
    try {
      res.json(await calendar.deleteCalendar(req.session, req.params.calendarId));
    } catch (err) {
      next(err);
    }
  });

  /** 添加日历成员。POST /calendar/calendars/:calendarId/acls { user_id, role } */
  router.post('/calendars/:calendarId/acls', authed, async (req, res, next) => {
    const { user_id: openId, role } = req.body ?? {};
    if (typeof openId !== 'string' || !/^ou_[A-Za-z0-9]+$/.test(openId) ||
        !['free_busy_reader', 'reader', 'writer', 'owner'].includes(role)) {
      return res.status(400).json({ error: 'invalid_calendar_acl', message: '请输入成员 Open ID 和有效的日历权限' });
    }
    try {
      res.json(await calendar.addCalendarAcl(req.session, req.params.calendarId, openId, role));
    } catch (err) {
      next(err);
    }
  });

  /** 移除日历成员。DELETE /calendar/calendars/:calendarId/acls/:aclId */
  router.delete('/calendars/:calendarId/acls/:aclId', authed, async (req, res, next) => {
    try {
      res.json(await calendar.deleteCalendarAcl(req.session, req.params.calendarId, req.params.aclId));
    } catch (err) {
      next(err);
    }
  });

  /** 订阅日历成员变更事件。POST /calendar/calendars/:calendarId/acls/subscription */
  router.post('/calendars/:calendarId/acls/subscription', authed, changeSubscription(calendar, 'acls', true));

  /** 取消订阅日历成员变更事件。POST /calendar/calendars/:calendarId/acls/unsubscription */
  router.post('/calendars/:calendarId/acls/unsubscription', authed, changeSubscription(calendar, 'acls', false));

  /** 批量获取日历详情。POST /calendar/calendars/batch-get { calendar_ids } */
  router.post('/calendars/batch-get', authed, async (req, res, next) => {
    const ids = req.body?.calendar_ids;
    if (!Array.isArray(ids) || !ids.length || ids.length > 50 ||
        !ids.every(id => typeof id === 'string' && id.trim())) {
      return res.status(400).json({ error: 'invalid_calendar_ids', message: '请输入 1 到 50 个日历 ID' });
    }
    try {
      res.json(await calendar.batchCalendarDetails(req.session, [...new Set(ids.map(id => id.trim()))]));
    } catch (err) {
      next(err);
    }
  });

  /**
   * 日程列表。不传 start_ms/end_ms 默认今天。
   * GET /calendar/events?calendar_id=&start_ms=&end_ms=&page_token=
   */
  router.get('/events', authed, async (req, res, next) => {
    try {
      res.json(
        await calendar.listEvents(req.session, {
          calendarId: q(req, 'calendar_id'),
          startMs: ms(req, 'start_ms'),
          endMs: ms(req, 'end_ms'),
          pageToken: q(req, 'page_token'),
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 日程详情。GET /calendar/events/:eventId?calendar_id= */
  router.get('/events/:eventId', authed, async (req, res, next) => {
    try {
      res.json(
        await calendar.eventDetail(req.session, {
          eventId: req.params.eventId,
          calendarId: q(req, 'calendar_id'),
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  const eventTarget = (req) => ({
    eventId: req.params.eventId,
    calendarId: q(req, 'calendar_id'),
  });

  router.post('/events/:eventId/reply', authed, async (req, res, next) => {
    const status = req.body?.rsvp_status;
    if (!['accept', 'tentative', 'decline'].includes(status)) {
      return res.status(400).json({ error: 'invalid_rsvp', message: '无效的日程回复状态' });
    }
    try {
      res.json(await calendar.replyEvent(req.session, { ...eventTarget(req), status }));
    } catch (err) {
      next(err);
    }
  });

  router.get('/events/:eventId/attendees', authed, async (req, res, next) => {
    try {
      res.json(await calendar.listAttendees(req.session, {
        ...eventTarget(req), pageToken: q(req, 'page_token'),
      }));
    } catch (err) {
      if (err instanceof FeishuError && err.code === 194001) {
        return res.status(403).json({ error: 'attendees_hidden', message: '组织者未开放参与人名单' });
      }
      next(err);
    }
  });

  router.post('/events/:eventId/attendees', authed, async (req, res, next) => {
    const { user_ids: userIds, notify = true } = req.body ?? {};
    if (!Array.isArray(userIds) || !userIds.length || userIds.length > 1000 ||
        !userIds.every((id) => typeof id === 'string' && id.startsWith('ou_')) ||
        typeof notify !== 'boolean') {
      return res.status(400).json({ error: 'invalid_attendees', message: '请选择有效的企业成员' });
    }
    try {
      res.json(await calendar.inviteAttendees(req.session, { ...eventTarget(req), userIds, notify }));
    } catch (err) {
      next(err);
    }
  });

  router.delete('/events/:eventId/attendees/:attendeeId', authed, async (req, res, next) => {
    try {
      res.json(await calendar.removeAttendee(req.session, {
        ...eventTarget(req), attendeeId: req.params.attendeeId, notify: q(req, 'notify') !== 'false',
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 批量移除日程参与人。POST /calendar/events/:eventId/attendees/batch-remove */
  router.post('/events/:eventId/attendees/batch-remove', authed, async (req, res, next) => {
    const { attendee_ids: ids, notify = true } = req.body ?? {};
    if (!Array.isArray(ids) || !ids.length || ids.length > 500 ||
        !ids.every(id => typeof id === 'string' && id.trim()) || typeof notify !== 'boolean') {
      return res.status(400).json({ error: 'invalid_attendees', message: '请选择 1 到 500 个有效的日程参与人' });
    }
    try {
      res.json(await calendar.removeAttendees(req.session, {
        ...eventTarget(req), attendeeIds: [...new Set(ids.map(id => id.trim()))], notify,
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 重复日程展开。GET /calendar/events/:eventId/instances?calendar_id=&start_ms=&end_ms= */
  router.get('/events/:eventId/instances', authed, async (req, res, next) => {
    try {
      res.json(
        await calendar.eventInstances(req.session, {
          eventId: req.params.eventId,
          calendarId: q(req, 'calendar_id'),
          startMs: ms(req, 'start_ms'),
          endMs: ms(req, 'end_ms'),
          pageToken: q(req, 'page_token'),
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 忙闲查询。GET /calendar/freebusy?user_ids=a,b&start_ms=&end_ms= */
  router.get('/freebusy', authed, async (req, res, next) => {
    try {
      const range = calendar.resolveRange({ startMs: ms(req, 'start_ms'), endMs: ms(req, 'end_ms') });
      if (!validTimeRange(range.startMs, range.endMs)) {
        return res.status(400).json({ error: 'invalid_freebusy_range', message: '请输入有效的忙闲查询时间范围' });
      }
      res.json(
        await calendar.freebusy(req.session, {
          userIds: q(req, 'user_ids'),
          ...range,
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 会议室列表/查询。GET /calendar/rooms?keyword=&room_level_id=&page_token= */
  router.get('/rooms', authed, async (req, res, next) => {
    try {
      res.json(
        await calendar.listRooms(req.session, {
          keyword: q(req, 'keyword'),
          roomLevelId: q(req, 'room_level_id'),
          pageToken: q(req, 'page_token'),
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 预约会议室。POST /calendar/rooms/book */
  router.post('/rooms/book', authed, async (req, res, next) => {
    try {
      res.json(await calendar.bookRoom(req.session, req.body ?? {}));
    } catch (err) {
      next(err);
    }
  });

  router.get('/rooms/:roomId/freebusy', authed, async (req, res, next) => {
    try {
      res.json(await calendar.roomFreebusy({
        roomId: req.params.roomId,
        startMs: ms(req, 'start_ms'),
        endMs: ms(req, 'end_ms'),
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 创建日程。POST /calendar/events */
  router.post('/events', authed, async (req, res, next) => {
    const body = req.body ?? {};
    if (body.room_id != null && (typeof body.room_id !== 'string' || !body.room_id.trim())) {
      return res.status(400).json({ error: 'invalid_room', message: '请选择有效的会议室' });
    }
    try {
      res.json(await calendar.createEvent(req.session, body));
    } catch (err) {
      next(err);
    }
  });

  /** 更新日程。PATCH /calendar/events/:eventId */
  router.patch('/events/:eventId', authed, async (req, res, next) => {
    try {
      res.json(
        await calendar.updateEvent(req.session, {
          eventId: req.params.eventId,
          body: req.body ?? {},
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 删除日程。DELETE /calendar/events/:eventId?calendar_id= */
  router.delete('/events/:eventId', authed, async (req, res, next) => {
    try {
      res.json(
        await calendar.deleteEvent(req.session, {
          eventId: req.params.eventId,
          calendarId: q(req, 'calendar_id'),
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  return {
    name: 'calendar',
    path: '/calendar',
    router,
    routes: [
      'GET /calendar/day',
      'GET /calendar/calendars/primary',
      'POST /calendar/calendars',
      'GET /calendar/calendars/:calendarId',
      'PATCH /calendar/calendars/:calendarId',
      'GET /calendar/calendars/:calendarId/acls',
      'DELETE /calendar/calendars/:calendarId',
      'POST /calendar/calendars/:calendarId/acls',
      'DELETE /calendar/calendars/:calendarId/acls/:aclId',
      'POST /calendar/calendars/:calendarId/acls/subscription',
      'POST /calendar/calendars/:calendarId/acls/unsubscription',
      'POST /calendar/calendars/batch-get',
      'POST /calendar/calendars/search',
      'POST /calendar/calendars/:calendarId/events/search',
      'GET /calendar/calendars/:calendarId/events/instance-view',
      'POST /calendar/calendars/:calendarId/events/subscription',
      'POST /calendar/calendars/:calendarId/events/unsubscription',
      'POST /calendar/events/:eventId/attendees/batch-remove',
      'GET /calendar/calendars',
      'GET /calendar/events',
      'GET /calendar/events/:eventId',
      'POST /calendar/events/:eventId/reply',
      'GET /calendar/events/:eventId/attendees',
      'POST /calendar/events/:eventId/attendees',
      'DELETE /calendar/events/:eventId/attendees/:attendeeId',
      'GET /calendar/events/:eventId/instances',
      'GET /calendar/freebusy',
      'GET /calendar/rooms',
      'GET /calendar/rooms/:roomId/freebusy',
      'POST /calendar/rooms/book',
      'POST /calendar/events',
      'PATCH /calendar/events/:eventId',
      'DELETE /calendar/events/:eventId',
    ],
    log,
  };
}
