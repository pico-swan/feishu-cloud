import express from 'express';
import { createLogger } from '../../lib/logger.js';
import { requireSession } from '../../lib/session-guard.js';

const log = createLogger('task:router');

export function createTaskModule(task, auth) {
  const router = express.Router();
  const authed = requireSession(auth);

  /**
   * 我负责的任务。completed 省略时只看未完成，端侧首屏不用传参。
   * GET /task/my?completed=false
   */
  router.get('/my', authed, async (req, res, next) => {
    try {
      const completed = String(req.query.completed ?? 'false') === 'true';
      res.json(await task.myTasks(req.session, { completed }));
    } catch (err) {
      next(err);
    }
  });

  /** 任务清单列表。GET /task/tasklists */
  router.get('/tasklists', authed, async (req, res, next) => {
    try {
      res.json(await task.tasklists(req.session));
    } catch (err) {
      next(err);
    }
  });

  /** 新建清单。POST /task/tasklists { name } */
  router.post('/tasklists', authed, async (req, res, next) => {
    try {
      res.json(await task.createTasklist(req.session, { name: req.body?.name }));
    } catch (err) {
      next(err);
    }
  });

  /** 按清单取任务。GET /task/by-list?tasklist_guid=&completed= */
  router.get('/by-list', authed, async (req, res, next) => {
    try {
      const completed = String(req.query.completed ?? 'false') === 'true';
      res.json(
        await task.byList(req.session, {
          tasklistGuid: String(req.query.tasklist_guid ?? ''),
          completed,
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 完成任务 / 恢复为未完成。POST /task/complete { guid, completed } */
  router.post('/complete', authed, async (req, res, next) => {
    try {
      res.json(
        await task.setCompleted(req.session, {
          guid: String(req.body?.guid ?? ''),
          completed: Boolean(req.body?.completed),
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 新建任务。POST /task/create { summary, dueMs?, tasklistGuid? } */
  router.post('/create', authed, async (req, res, next) => {
    try {
      res.json(
        await task.create(req.session, {
          summary: req.body?.summary,
          dueMs: Number(req.body?.dueMs ?? 0) || 0,
          tasklistGuid: String(req.body?.tasklistGuid ?? '').trim(),
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 子任务列表。GET /task/:guid/subtasks */
  router.get('/:guid/subtasks', authed, async (req, res, next) => {
    try {
      res.json(await task.subtasks(req.session, { guid: String(req.params.guid ?? '') }));
    } catch (err) {
      next(err);
    }
  });

  /** 新建子任务。POST /task/:guid/subtasks { summary, dueMs? } */
  router.post('/:guid/subtasks', authed, async (req, res, next) => {
    try {
      res.json(
        await task.createSubtask(req.session, {
          guid: String(req.params.guid ?? ''),
          summary: req.body?.summary,
          dueMs: Number(req.body?.dueMs ?? 0) || 0,
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 读取任务评论。GET /task/:guid/comments?page_token= */
  router.get('/:guid/comments', authed, async (req, res, next) => {
    try {
      res.json(await task.comments(req.session, { guid: req.params.guid, pageToken: String(req.query.page_token ?? '') }));
    } catch (err) {
      next(err);
    }
  });

  /** 发表或回复评论。POST /task/:guid/comments */
  router.post('/:guid/comments', authed, async (req, res, next) => {
    try {
      res.json(await task.addComment(req.session, {
        guid: req.params.guid, content: req.body?.content, replyTo: String(req.body?.replyTo ?? ''),
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 编辑自己发表的评论。PATCH /task/comments/:id */
  router.patch('/comments/:id', authed, async (req, res, next) => {
    try {
      res.json(await task.updateComment(req.session, { id: req.params.id, content: req.body?.content }));
    } catch (err) {
      next(err);
    }
  });

  /** 删除自己发表的评论。DELETE /task/comments/:id */
  router.delete('/comments/:id', authed, async (req, res, next) => {
    try {
      res.json(await task.deleteComment(req.session, req.params.id));
    } catch (err) {
      next(err);
    }
  });

  /** 添加或移除任务成员和提醒。POST /task/:guid/collaboration */
  router.post('/:guid/collaboration', authed, async (req, res, next) => {
    try {
      res.json(await task.changeCollaboration(req.session, req.params.guid, req.body ?? {}));
    } catch (err) {
      next(err);
    }
  });

  /** 任务详情。GET /task/:guid —— 动态路径放静态路径之后 */
  router.get('/:guid', authed, async (req, res, next) => {
    try {
      res.json(await task.get(req.session, { guid: String(req.params.guid ?? '') }));
    } catch (err) {
      next(err);
    }
  });

  /** 更新任务。PATCH /task/:guid */
  router.patch('/:guid', authed, async (req, res, next) => {
    try {
      const body = req.body ?? {};
      const payload = { guid: String(req.params.guid ?? '') };
      if (body.summary !== undefined) payload.summary = body.summary;
      if (body.description !== undefined) payload.description = body.description;
      if (body.dueMs !== undefined) payload.dueMs = Number(body.dueMs) || 0;
      if (body.dueAllDay !== undefined) payload.dueAllDay = Boolean(body.dueAllDay);
      if (body.completedAtMs !== undefined) {
        payload.completedAtMs = body.completedAtMs === null ? null : Number(body.completedAtMs);
      }
      res.json(await task.update(req.session, payload));
    } catch (err) {
      next(err);
    }
  });

  /** 删除任务。DELETE /task/:guid */
  router.delete('/:guid', authed, async (req, res, next) => {
    try {
      res.json(await task.remove(req.session, { guid: String(req.params.guid ?? '') }));
    } catch (err) {
      next(err);
    }
  });

  return {
    name: 'task',
    path: '/task',
    router,
    routes: [
      'GET /task/my',
      'GET /task/tasklists',
      'POST /task/tasklists',
      'GET /task/by-list',
      'GET /task/:guid',
      'POST /task/create',
      'POST /task/complete',
      'PATCH /task/:guid',
      'DELETE /task/:guid',
      'GET /task/:guid/subtasks',
      'POST /task/:guid/subtasks',
      'GET /task/:guid/comments',
      'POST /task/:guid/comments',
      'PATCH /task/comments/:id',
      'DELETE /task/comments/:id',
      'POST /task/:guid/collaboration',
    ],
    log,
  };
}
