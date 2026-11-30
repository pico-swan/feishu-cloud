import express from 'express';
import { createLogger } from '../../lib/logger.js';
import { requireSession } from '../../lib/session-guard.js';

const log = createLogger('approval:router');

export function createApprovalModule(approval, auth) {
  const router = express.Router();
  const authed = requireSession(auth);

  /**
   * 审批任务。topic: pending 待我审批 / done 已办 / mine 我发起的
   * GET /approval/tasks?topic=pending
   */
  router.get('/tasks', authed, async (req, res, next) => {
    try {
      const topic = String(req.query.topic ?? 'pending');
      res.json(await approval.list(req.session, { topic }));
    } catch (err) {
      next(err);
    }
  });

  /** 同意 / 拒绝审批。POST /approval/decide { instance_code, action, comment? } */
  router.post('/decide', authed, async (req, res, next) => {
    try {
      res.json(
        await approval.decide(req.session, {
          instanceCode: String(req.body?.instance_code ?? ''),
          action: String(req.body?.action ?? ''),
          comment: String(req.body?.comment ?? ''),
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 审批定义（按 code 查单个；飞书 v4 无列表接口）。GET /approval/definitions?approval_code= */
  router.get('/definitions', authed, async (req, res, next) => {
    try {
      res.json(await approval.definitions(req.session, { approvalCode: String(req.query.approval_code ?? '') }));
    } catch (err) {
      next(err);
    }
  });

  /** 发起审批。POST /approval/instances { approval_code, form, ... } */
  router.post('/instances', authed, async (req, res, next) => {
    try {
      const { approval_code: approvalCode, form, ...rest } = req.body ?? {};
      res.json(await approval.createInstance(req.session, { approvalCode, form, ...rest }));
    } catch (err) {
      next(err);
    }
  });

  /** 转交审批。POST /approval/transfer { instance_code, task_id?, user_id | user_ids } */
  router.post('/transfer', authed, async (req, res, next) => {
    try {
      // 端侧通用写操作执行器统一发 user_ids[0]，同时兼容「全部功能」面板手填的单个 user_id
      const list = Array.isArray(req.body?.user_ids) ? req.body.user_ids : [];
      const userId = String(req.body?.user_id ?? list[0] ?? '');
      res.json(
        await approval.transfer(req.session, {
          instanceCode: String(req.body?.instance_code ?? ''),
          taskId: String(req.body?.task_id ?? ''),
          userId,
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 撤回审批。POST /approval/cancel { instance_code, approval_code? } */
  router.post('/cancel', authed, async (req, res, next) => {
    try {
      res.json(
        await approval.cancel(req.session, {
          instanceCode: String(req.body?.instance_code ?? ''),
          approvalCode: String(req.body?.approval_code ?? ''),
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 审批评论列表。GET /approval/comments?instance_code= */
  router.get('/comments', authed, async (req, res, next) => {
    try {
      res.json(await approval.comments(req.session, { instanceCode: String(req.query.instance_code ?? '') }));
    } catch (err) {
      next(err);
    }
  });

  /** 发表评论。POST /approval/comments { instance_code, content, parent_comment_id? } */
  router.post('/comments', authed, async (req, res, next) => {
    try {
      const { instance_code: instanceCode, content, parent_comment_id: parentCommentId } = req.body ?? {};
      res.json(await approval.createComment(req.session, {
        instanceCode: String(instanceCode ?? ''),
        content: String(content ?? ''),
        parentCommentId: String(parentCommentId ?? ''),
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 删除评论。DELETE /approval/comments/:commentId?instance_code= */
  router.delete('/comments/:commentId', authed, async (req, res, next) => {
    try {
      res.json(await approval.deleteComment(req.session, {
        instanceCode: String(req.query.instance_code ?? ''),
        commentId: String(req.params.commentId ?? ''),
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 催办。POST /approval/remind { instance_code, comment? } */
  router.post('/remind', authed, async (req, res, next) => {
    try {
      const { instance_code: instanceCode, comment } = req.body ?? {};
      res.json(await approval.remind(req.session, {
        instanceCode: String(instanceCode ?? ''),
        comment: String(comment ?? ''),
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 加签 / 减签。POST /approval/add-sign { instance_code, user_ids[], add_sign_type?, comment?, approval_method? } */
  router.post('/add-sign', authed, async (req, res, next) => {
    try {
      const { instance_code: instanceCode, user_ids: userIds, add_sign_type: addSignType, comment, approval_method: approvalMethod } = req.body ?? {};
      res.json(await approval.addSign(req.session, {
        instanceCode: String(instanceCode ?? ''),
        userIds: Array.isArray(userIds) ? userIds : [],
        addSignType: addSignType ?? 1,
        comment: String(comment ?? ''),
        approvalMethod,
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 退回。POST /approval/rollback { instance_code, comment?, node_ids?[] } */
  router.post('/rollback', authed, async (req, res, next) => {
    try {
      const { instance_code: instanceCode, comment, node_ids: nodeIds } = req.body ?? {};
      res.json(await approval.rollback(req.session, {
        instanceCode: String(instanceCode ?? ''),
        comment: String(comment ?? ''),
        nodeIds: Array.isArray(nodeIds) ? nodeIds : [],
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 抄送他人。POST /approval/cc { instance_code, user_ids[], comment? } */
  router.post('/cc', authed, async (req, res, next) => {
    try {
      const { instance_code: instanceCode, user_ids: userIds, comment } = req.body ?? {};
      res.json(await approval.addCc(req.session, {
        instanceCode: String(instanceCode ?? ''),
        userIds: Array.isArray(userIds) ? userIds : [],
        comment: String(comment ?? ''),
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 撤回（recall，按提交人身份）。POST /approval/recall { instance_code } */
  router.post('/recall', authed, async (req, res, next) => {
    try {
      res.json(await approval.recall(req.session, { instanceCode: String(req.body?.instance_code ?? '') }));
    } catch (err) {
      next(err);
    }
  });

  /** 抄送我的。GET /approval/cc-list?read_status=ALL */
  router.get('/cc-list', authed, async (req, res, next) => {
    const status = req.query.read_status ?? 'ALL';
    const readStatus = typeof status === 'string' ? status.trim().toUpperCase() : '';
    if (!['ALL', 'READ', 'UNREAD'].includes(readStatus)) {
      return res.status(400).json({ error: 'invalid_read_status', message: '抄送状态须为 ALL、READ 或 UNREAD' });
    }
    try {
      res.json(await approval.listCc(req.session, { readStatus }));
    } catch (err) {
      next(err);
    }
  });

  /** 审批实例详情（含表单字段）。GET /approval/instances/:instanceCode —— 动态路径放最后 */
  router.get('/instances/:instanceCode', authed, async (req, res, next) => {
    try {
      res.json(await approval.getDetail(req.session, String(req.params.instanceCode ?? '')));
    } catch (err) {
      next(err);
    }
  });

  return {
    name: 'approval',
    path: '/approval',
    router,
    routes: [
      'GET /approval/tasks',
      'GET /approval/definitions',
      'GET /approval/instances/:instanceCode',
      'POST /approval/instances',
      'POST /approval/decide',
      'POST /approval/transfer',
      'POST /approval/cancel',
      'GET /approval/comments',
      'POST /approval/comments',
      'DELETE /approval/comments/:commentId',
      'POST /approval/remind',
      'POST /approval/add-sign',
      'POST /approval/rollback',
      'POST /approval/cc',
      'POST /approval/recall',
      'GET /approval/cc-list',
    ],
    log,
  };
}
