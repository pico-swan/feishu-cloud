import express from 'express';
import { createLogger } from '../../lib/logger.js';
import { requireSession } from '../../lib/session-guard.js';
import { FeishuError } from '../../feishu/http.js';

const log = createLogger('calendar:router');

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
      res.json(
        await calendar.freebusy(req.session, {
          userIds: q(req, 'user_ids'),
          startMs: ms(req, 'start_ms'),
          endMs: ms(req, 'end_ms'),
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
    try {
      res.json(await calendar.createEvent(req.session, req.body ?? {}));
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
