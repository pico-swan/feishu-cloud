import express from 'express';
import { createLogger } from '../../lib/logger.js';
import { requireSession } from '../../lib/session-guard.js';

const log = createLogger('meeting:router');

export function createMeetingModule(meeting, auth) {
  const router = express.Router();
  const authed = requireSession(auth);

  const q = (req, key) => (req.query[key] != null ? String(req.query[key]) : undefined);

  /** 会议室列表（复用日历会议室接口）。GET /meeting/rooms?keyword=&room_level_id=&page_token= */
  router.get('/rooms', authed, async (req, res, next) => {
    try {
      res.json(
        await meeting.rooms(req.session, {
          keyword: q(req, 'keyword'),
          roomLevelId: q(req, 'room_level_id'),
          pageToken: q(req, 'page_token'),
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 预约会议。POST /meeting/reserve */
  router.post('/reserve', authed, async (req, res, next) => {
    try {
      res.json(await meeting.reserve(req.session, req.body ?? {}));
    } catch (err) {
      next(err);
    }
  });

  /**
   * 会议号换取长 meeting_id。GET /meeting/instances/by-no?meeting_no=&start_ms=&end_ms=&page_token=
   * 必须注册在 /instances/:meetingId 之前，否则 'by-no' 会被当成 :meetingId 匹配。
   */
  router.get('/instances/by-no', authed, async (req, res, next) => {
    try {
      res.json(
        await meeting.listByNo(req.session, {
          meetingNo: q(req, 'meeting_no'),
          startMs: q(req, 'start_ms'),
          endMs: q(req, 'end_ms'),
          pageToken: q(req, 'page_token'),
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 会议实例详情。GET /meeting/instances/:meetingId */
  router.get('/instances/:meetingId', authed, async (req, res, next) => {
    try {
      res.json(await meeting.instance(req.session, { meetingId: req.params.meetingId }));
    } catch (err) {
      next(err);
    }
  });

  /** 参会成员。GET /meeting/instances/:meetingId/participants */
  router.get('/instances/:meetingId/participants', authed, async (req, res, next) => {
    try {
      res.json(
        await meeting.participants(req.session, {
          meetingId: req.params.meetingId,
          pageToken: q(req, 'page_token'),
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 设置主持人。PATCH /meeting/instances/:meetingId/host */
  router.patch('/instances/:meetingId/host', authed, async (req, res, next) => {
    try {
      const body = req.body ?? {};
      res.json(
        await meeting.setHost(req.session, {
          meetingId: req.params.meetingId,
          hostUserId: body.host_user_id ?? body.hostUserId ?? body.user_id,
          oldHostUserId: body.old_host_user_id ?? body.oldHostUserId,
          userType: body.user_type != null ? Number(body.user_type) : 1,
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 移出成员。DELETE /meeting/instances/:meetingId/participants/:participantId */
  router.delete('/instances/:meetingId/participants/:participantId', authed, async (req, res, next) => {
    try {
      res.json(
        await meeting.kickout(req.session, {
          meetingId: req.params.meetingId,
          participantId: req.params.participantId,
          userType: q(req, 'user_type') != null ? Number(q(req, 'user_type')) : 1,
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 录制列表。GET /meeting/instances/:meetingId/recording */
  router.get('/instances/:meetingId/recording', authed, async (req, res, next) => {
    try {
      res.json(await meeting.recording(req.session, { meetingId: req.params.meetingId }));
    } catch (err) {
      next(err);
    }
  });

  /** 会议纪要/妙记。GET /meeting/instances/:meetingId/minutes */
  router.get('/instances/:meetingId/minutes', authed, async (req, res, next) => {
    try {
      res.json(await meeting.minutes(req.session, { meetingId: req.params.meetingId }));
    } catch (err) {
      next(err);
    }
  });

  /** 设置直播：生成观看入口与邀请信息。POST /meeting/instances/:meetingId/live */
  router.post('/instances/:meetingId/live', authed, async (req, res, next) => {
    try {
      res.json(await meeting.live(req.session, { meetingId: req.params.meetingId, body: req.body ?? {} }));
    } catch (err) {
      next(err);
    }
  });

  /** 订阅会议变更事件（真调用 vc/v1 订阅接口）。POST /meeting/events/subscribe */
  router.post('/events/subscribe', authed, async (req, res, next) => {
    try {
      const body = req.body ?? {};
      res.json(await meeting.subscribe(req.session, {
        eventType: body.event_type ?? body.eventType,
        unsubscribe: false,
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 取消订阅会议变更事件。POST /meeting/events/unsubscribe */
  router.post('/events/unsubscribe', authed, async (req, res, next) => {
    try {
      const body = req.body ?? {};
      res.json(await meeting.subscribe(req.session, {
        eventType: body.event_type ?? body.eventType,
        unsubscribe: true,
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 可订阅的会议事件类型清单。GET /meeting/events */
  router.get('/events', authed, async (req, res, next) => {
    try {
      res.json(await meeting.events(req.session));
    } catch (err) {
      next(err);
    }
  });

  return {
    name: 'meeting',
    path: '/meeting',
    router,
    routes: [
      'GET /meeting/rooms',
      'POST /meeting/reserve',
      'GET /meeting/instances/by-no',
      'GET /meeting/instances/:meetingId',
      'GET /meeting/instances/:meetingId/participants',
      'PATCH /meeting/instances/:meetingId/host',
      'DELETE /meeting/instances/:meetingId/participants/:participantId',
      'GET /meeting/instances/:meetingId/recording',
      'GET /meeting/instances/:meetingId/minutes',
      'POST /meeting/instances/:meetingId/live',
      'POST /meeting/events/subscribe',
      'POST /meeting/events/unsubscribe',
      'GET /meeting/events',
    ],
    log,
  };
}
