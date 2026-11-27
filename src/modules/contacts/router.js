import express from 'express';
import { createLogger } from '../../lib/logger.js';
import { requireSession } from '../../lib/session-guard.js';

const log = createLogger('contacts:router');

export function createContactsModule(contacts, auth) {
  const router = express.Router();
  const authed = requireSession(auth);

  /** 企业信息（中栏企业卡片）。GET /contacts/org */
  router.get('/org', authed, async (req, res, next) => {
    try {
      res.json(await contacts.org(req.session));
    } catch (err) {
      next(err);
    }
  });

  /** 根部门下的成员。GET /contacts/members（保留） */
  router.get('/members', authed, async (req, res, next) => {
    try {
      res.json(await contacts.members(req.session));
    } catch (err) {
      next(err);
    }
  });

  /** 批量查人（须在 /users/:openId 之前）。POST /contacts/users/batch */
  router.post('/users/batch', authed, async (req, res, next) => {
    try {
      res.json(await contacts.batchUsers(req.session, req.body ?? {}));
    } catch (err) {
      next(err);
    }
  });

  /** 添加企业成员。POST /contacts/users */
  router.post('/users', authed, async (req, res, next) => {
    try {
      res.json(await contacts.createUser(req.session, req.body ?? {}));
    } catch (err) {
      next(err);
    }
  });

  /** 按关键词搜人。GET /contacts/search?q=&limit= */
  router.get('/search', authed, async (req, res, next) => {
    try {
      res.json(
        await contacts.search(req.session, String(req.query.q ?? ''), {
          limit: Number(req.query.limit ?? 30) || 30,
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 用户详情。GET /contacts/users/:openId */
  router.get('/users/:openId', authed, async (req, res, next) => {
    try {
      res.json(await contacts.user(req.session, String(req.params.openId)));
    } catch (err) {
      next(err);
    }
  });

  /** 组织架构（扁平部门 + 根部门 + 层级）。GET /contacts/org-tree */
  router.get('/org-tree', authed, async (req, res, next) => {
    try {
      res.json(await contacts.orgTree(req.session));
    } catch (err) {
      next(err);
    }
  });

  /** 部门列表。GET /contacts/departments?parent_department_id=&fetch_child= */
  router.get('/departments', authed, async (req, res, next) => {
    try {
      res.json(
        await contacts.departments(
          req.session,
          String(req.query.parent_department_id ?? req.query.parent_id ?? '0'),
          { fetchChild: req.query.fetch_child === 'true' || req.query.fetch_child === '1' },
        ),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 部门成员。GET /contacts/departments/:departmentId/users?page_token= */
  router.get('/departments/:departmentId/users', authed, async (req, res, next) => {
    try {
      res.json(
        await contacts.departmentUsers(req.session, String(req.params.departmentId), {
          pageToken: String(req.query.page_token ?? ''),
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 用户组列表。GET /contacts/groups */
  router.get('/groups', authed, async (req, res, next) => {
    try {
      res.json(await contacts.groups(req.session));
    } catch (err) {
      next(err);
    }
  });

  /** 用户组成员。GET /contacts/groups/:groupId/users?page_token= */
  router.get('/groups/:groupId/users', authed, async (req, res, next) => {
    try {
      res.json(
        await contacts.groupUsers(req.session, String(req.params.groupId), {
          pageToken: String(req.query.page_token ?? ''),
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 角色列表。GET /contacts/roles */
  router.get('/roles', authed, async (req, res, next) => {
    try {
      res.json(await contacts.roles(req.session));
    } catch (err) {
      next(err);
    }
  });

  return {
    name: 'contacts',
    path: '/contacts',
    router,
    routes: [
      'GET /contacts/org',
      'GET /contacts/members',
      'GET /contacts/search',
      'GET /contacts/org-tree',
      'GET /contacts/users/:openId',
      'POST /contacts/users',
      'POST /contacts/users/batch',
      'GET /contacts/departments',
      'GET /contacts/departments/:departmentId/users',
      'GET /contacts/groups',
      'GET /contacts/groups/:groupId/users',
      'GET /contacts/roles',
    ],
    log,
  };
}
