import express from 'express';
import { createLogger } from '../../lib/logger.js';
import { requireSession } from '../../lib/session-guard.js';

const log = createLogger('task:router');

const memberPrefixes = { user: 'ou_', chat: 'oc_', app: 'cli_' };
const enc = encodeURIComponent;

function changeTasklistMembers(task, remove = false) {
  return async (req, res, next) => {
    const { members } = req.body ?? {};
    if (!Array.isArray(members) || !members.length || members.length > 500 ||
        !members.every(member => {
          const type = member?.type;
          const prefix = typeof type === 'string' && Object.hasOwn(memberPrefixes, type) ? memberPrefixes[type] : '';
          return prefix && typeof member.id === 'string' && member.id.startsWith(prefix) &&
            member.id.length > prefix.length && (remove || ['viewer', 'editor'].includes(member.role));
        })) {
      return res.status(400).json({ error: 'invalid_members', message: '请填写有效的清单成员和角色' });
    }
    const path = `tasklists/${enc(req.params.guid)}/${remove ? 'remove_members' : 'add_members'}`;
    try {
      res.json(await task.requestResource(req.session, 'POST', path, {
        body: { members: members.map(({ id, type, role }) => remove ? { id, type } : { id, type, role }) },
      }));
    } catch (err) {
      next(err);
    }
  };
}

function changeTasklistField(task, remove = false) {
  return async (req, res, next) => {
    const path = `custom_fields/${enc(req.params.fieldGuid)}/${remove ? 'remove' : 'add'}`;
    try {
      res.json(await task.requestResource(req.session, 'POST', path, {
        body: { resource_type: 'tasklist', resource_id: req.params.guid },
      }));
    } catch (err) {
      next(err);
    }
  };
}

function writeFieldOption(task, update = false) {
  return async (req, res, next) => {
    const { name, color_index, is_hidden, insert_before, insert_after } = req.body ?? {};
    const validAnchor = id => id === undefined || (typeof id === 'string' && id.trim());
    if (((!update || name !== undefined) && (typeof name !== 'string' || !name.trim())) ||
        (color_index !== undefined && !Number.isInteger(color_index)) ||
        (is_hidden !== undefined && typeof is_hidden !== 'boolean') ||
        !validAnchor(insert_before) || !validAnchor(insert_after) ||
        (insert_before !== undefined && insert_after !== undefined)) {
      return res.status(400).json({ error: 'invalid_option', message: '请输入有效的选项名称、颜色、可见性和排序位置' });
    }

    const option = Object.fromEntries(Object.entries({
      name: name?.trim(), color_index, is_hidden,
      insert_before: insert_before?.trim(), insert_after: insert_after?.trim(),
    }).filter(([, value]) => value !== undefined));
    const fields = Object.keys(option);
    if (!fields.length) {
      return res.status(400).json({ error: 'invalid_option', message: '请填写至少一项要修改的内容' });
    }
    const path = `custom_fields/${enc(req.params.guid)}/options`;
    try {
      const result = update
        ? await task.requestResource(req.session, 'PATCH', path + '/' + enc(req.params.optionGuid), {
          body: { option, update_fields: fields },
        })
        : await task.requestResource(req.session, 'POST', path, { body: option });
      res.json(result);
    } catch (err) {
      next(err);
    }
  };
}

const taskGuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function writeTaskDependencies(task, action) {
  return async (req, res, next) => {
    const { dependencies } = req.body ?? {};
    const guid = req.params.guid.toLowerCase();
    if (!Array.isArray(dependencies) || !dependencies.length || !dependencies.every(dep =>
      ['prev', 'next'].includes(dep?.type) && typeof dep.task_guid === 'string' &&
      taskGuidPattern.test(dep.task_guid) && dep.task_guid.toLowerCase() !== guid
    ) || new Set(dependencies.map(dep => dep.task_guid.toLowerCase())).size !== dependencies.length) {
      return res.status(400).json({ error: 'invalid_dependencies', message: '请提供不重复的前置或后置任务，且不能依赖自身' });
    }
    try {
      const path = `tasks/${encodeURIComponent(req.params.guid)}/${action}`;
      res.json(await task.requestResource(req.session, 'POST', path, {
        body: { dependencies: dependencies.map(({ type, task_guid }) => ({ type, task_guid })) },
      }));
    } catch (err) {
      next(err);
    }
  };
}

const subscriptionEventKeys = new Set([100, 101, 103, 104, 109, 110, 111, 119, 121, 122, 129, 130, 131, 132]);

function subscriptionPath({ guid, subscriptionGuid }) {
  const path = `tasklists/${enc(guid)}/activity_subscriptions`;
  return subscriptionGuid ? `${path}/${enc(subscriptionGuid)}` : path;
}

function writeActivitySubscription(task, update = false) {
  return async (req, res, next) => {
    const { name, subscribers, include_keys, disabled } = req.body ?? {};
    if (((!update || name !== undefined) &&
          (typeof name !== 'string' || !name.trim() || [...name.trim()].length > 50)) ||
        ((!update || subscribers !== undefined) &&
          (!Array.isArray(subscribers) || subscribers.length < 1 || subscribers.length > 50 ||
            !subscribers.every(member => member?.type === 'chat' && typeof member.id === 'string' &&
              /^oc_[a-zA-Z0-9]{1,97}$/.test(member.id)) ||
            new Set(subscribers.map(member => member.id)).size !== subscribers.length)) ||
        ((!update || include_keys !== undefined) &&
          (!Array.isArray(include_keys) || include_keys.length > subscriptionEventKeys.size ||
            !include_keys.every(key => subscriptionEventKeys.has(key)) ||
            new Set(include_keys).size !== include_keys.length)) ||
        (disabled !== undefined && typeof disabled !== 'boolean')) {
      return res.status(400).json({
        error: 'invalid_activity_subscription', message: '请填写有效的订阅名称、群组、事件类型和启停状态',
      });
    }
    const subscription = Object.fromEntries(Object.entries({
      name: name?.trim(), subscribers: subscribers?.map(({ id, type }) => ({ id, type })), include_keys, disabled,
    }).filter(([, value]) => value !== undefined));
    const fields = Object.keys(subscription);
    if (!fields.length) {
      return res.status(400).json({ error: 'invalid_activity_subscription', message: '请填写至少一项要修改的内容' });
    }
    try {
      res.json(await task.requestResource(req.session, update ? 'PATCH' : 'POST', subscriptionPath(req.params), {
        body: update ? { activity_subscription: subscription, update_fields: fields } : subscription,
      }));
    } catch (err) {
      next(err);
    }
  };
}

function taskPageParams({ page_size, page_token }, maxPageSize) {
  if ((page_token !== undefined && (typeof page_token !== 'string' || !page_token.trim())) ||
      (page_size !== undefined && (typeof page_size !== 'string' || !/^[1-9][0-9]*$/.test(page_size) ||
        Number(page_size) > maxPageSize))) return null;
  return { page_size, page_token };
}

function searchTasks(task, resource) {
  return async (req, res, next) => {
    const { query, filter } = req.body ?? {};
    const keyword = typeof query === 'string' ? query.trim() : '';
    const validFilter = filter && typeof filter === 'object' && !Array.isArray(filter);
    const pagination = taskPageParams(req.query, 30);
    if (!pagination || (query !== undefined && typeof query !== 'string') ||
        (filter !== undefined && !validFilter) ||
        (!keyword && (!validFilter || !Object.keys(filter).length))) {
      return res.status(400).json({ error: 'invalid_task_search', message: '请输入关键词或筛选条件，并检查分页参数' });
    }
    try {
      res.json(await task.requestResource(req.session, 'POST', resource + '/search', {
        body: { query: keyword || undefined, filter }, query: pagination,
      }));
    } catch (err) {
      next(err);
    }
  };
}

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

  const pageQuery = (req) => ({
    page_size: 50,
    ...(req.query.page_token ? { page_token: String(req.query.page_token) } : {}),
  });

  /** 按关键词或条件搜索任务。POST /task/search */
  router.post('/search', authed, searchTasks(task, 'tasks'));

  /** 按关键词或条件搜索任务清单。POST /task/tasklists/search */
  router.post('/tasklists/search', authed, searchTasks(task, 'tasklists'));

  /** 读取我创建、负责、关注或分配的任务。GET /task/related */
  router.get('/related', authed, async (req, res, next) => {
    const { completed, task_updated_time } = req.query;
    const pagination = taskPageParams(req.query, 100);
    if (!pagination || (completed !== undefined && !['true', 'false'].includes(completed)) ||
        (task_updated_time !== undefined && (typeof task_updated_time !== 'string' ||
          !/^[0-9]+$/.test(task_updated_time)))) {
      return res.status(400).json({ error: 'invalid_related_tasks', message: '请检查完成状态、更新时间与分页参数' });
    }
    try {
      res.json(await task.readResource(req.session, 'task_v2/list_related_task', {
        ...pagination, completed, task_updated_time,
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 设置父任务或转为独立任务。POST /task/:guid/ancestor */
  router.post('/:guid/ancestor', authed, async (req, res, next) => {
    const { guid } = req.params;
    const { ancestor_guid, detach } = req.body ?? {};
    const validParent = typeof ancestor_guid === 'string' && taskGuidPattern.test(ancestor_guid) &&
      ancestor_guid.toLowerCase() !== guid.toLowerCase();
    if (!taskGuidPattern.test(guid) ||
        !(detach === true ? ancestor_guid === undefined : detach === undefined && validParent)) {
      return res.status(400).json({ error: 'invalid_task_ancestor', message: '请指定另一个父任务，或设置 detach 为 true' });
    }
    try {
      res.json(await task.requestResource(req.session, 'POST', `tasks/${enc(guid)}/set_ancestor_task`, {
        body: detach ? {} : { ancestor_guid },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 清单详情。GET /task/tasklists/:guid */
  router.get('/tasklists/:guid', authed, async (req, res, next) => {
    try {
      res.json(await task.readResource(req.session, `tasklists/${encodeURIComponent(req.params.guid)}`));
    } catch (err) {
      next(err);
    }
  });

  /** 清单分组。GET /task/tasklists/:guid/sections?page_token= */
  router.get('/tasklists/:guid/sections', authed, async (req, res, next) => {
    try {
      res.json(await task.readResource(req.session, 'sections', { resource_type: 'tasklist', resource_id: req.params.guid, ...pageQuery(req) }));
    } catch (err) {
      next(err);
    }
  });

  /** 清单自定义字段。GET /task/tasklists/:guid/custom-fields?page_token= */
  router.get('/tasklists/:guid/custom-fields', authed, async (req, res, next) => {
    try {
      res.json(await task.readResource(req.session, 'custom_fields', { resource_type: 'tasklist', resource_id: req.params.guid, ...pageQuery(req) }));
    } catch (err) {
      next(err);
    }
  });

  /** 分组内任务。GET /task/sections/:guid/tasks?page_token= */
  router.get('/sections/:guid/tasks', authed, async (req, res, next) => {
    try {
      res.json(await task.readResource(req.session, `sections/${encodeURIComponent(req.params.guid)}/tasks`, pageQuery(req)));
    } catch (err) {
      next(err);
    }
  });

  /** 任务所属清单。GET /task/:guid/tasklists */
  router.get('/:guid/tasklists', authed, async (req, res, next) => {
    try {
      res.json(await task.readResource(req.session, `tasks/${encodeURIComponent(req.params.guid)}/tasklists`));
    } catch (err) {
      next(err);
    }
  });

  /** 任务附件列表。GET /task/:guid/attachments?page_token= */
  router.get('/:guid/attachments', authed, async (req, res, next) => {
    try {
      res.json(await task.readResource(req.session, 'attachments', { resource_type: 'task', resource_id: req.params.guid, ...pageQuery(req) }));
    } catch (err) {
      next(err);
    }
  });

  /** 清单改名。PATCH /task/tasklists/:guid { name } */
  router.patch('/tasklists/:guid', authed, async (req, res, next) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!name) return res.status(400).json({ error: 'invalid_name', message: '请输入清单名称' });
    try {
      const path = `tasklists/${encodeURIComponent(req.params.guid)}`;
      res.json(await task.requestResource(req.session, 'PATCH', path, {
        body: { tasklist: { name }, update_fields: ['name'] },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 删除任务清单。DELETE /task/tasklists/:guid */
  router.delete('/tasklists/:guid', authed, async (req, res, next) => {
    try {
      res.json(await task.requestResource(req.session, 'DELETE', `tasklists/${encodeURIComponent(req.params.guid)}`));
    } catch (err) {
      next(err);
    }
  });

  /** 清单动态订阅列表。GET /task/tasklists/:guid/activity-subscriptions?limit= */
  router.get('/tasklists/:guid/activity-subscriptions', authed, async (req, res, next) => {
    const { limit } = req.query;
    if (limit !== undefined && (typeof limit !== 'string' || !/^(?:[1-9]|[1-4][0-9]|50)$/.test(limit))) {
      return res.status(400).json({ error: 'invalid_limit', message: '返回条数须为 1 至 50 的整数' });
    }
    try {
      res.json(await task.readResource(req.session, subscriptionPath(req.params), { limit }));
    } catch (err) {
      next(err);
    }
  });

  /** 清单动态订阅详情。GET /task/tasklists/:guid/activity-subscriptions/:subscriptionGuid */
  router.get('/tasklists/:guid/activity-subscriptions/:subscriptionGuid', authed, async (req, res, next) => {
    try {
      res.json(await task.readResource(req.session, subscriptionPath(req.params)));
    } catch (err) {
      next(err);
    }
  });

  /** 创建清单动态订阅。POST /task/tasklists/:guid/activity-subscriptions */
  router.post('/tasklists/:guid/activity-subscriptions', authed, writeActivitySubscription(task));

  /** 更新清单动态订阅。PATCH /task/tasklists/:guid/activity-subscriptions/:subscriptionGuid */
  router.patch('/tasklists/:guid/activity-subscriptions/:subscriptionGuid', authed, writeActivitySubscription(task, true));

  /** 删除清单动态订阅。DELETE /task/tasklists/:guid/activity-subscriptions/:subscriptionGuid */
  router.delete('/tasklists/:guid/activity-subscriptions/:subscriptionGuid', authed, async (req, res, next) => {
    try {
      res.json(await task.requestResource(req.session, 'DELETE', subscriptionPath(req.params)));
    } catch (err) {
      next(err);
    }
  });

  /** 新建清单分组。POST /task/tasklists/:guid/sections { name } */
  router.post('/tasklists/:guid/sections', authed, async (req, res, next) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!name) return res.status(400).json({ error: 'invalid_name', message: '请输入分组名称' });
    try {
      res.json(await task.requestResource(req.session, 'POST', 'sections', {
        body: { name, resource_type: 'tasklist', resource_id: req.params.guid },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 分组详情。GET /task/sections/:guid */
  router.get('/sections/:guid', authed, async (req, res, next) => {
    try {
      res.json(await task.readResource(req.session, `sections/${encodeURIComponent(req.params.guid)}`));
    } catch (err) {
      next(err);
    }
  });

  /** 分组改名。PATCH /task/sections/:guid { name } */
  router.patch('/sections/:guid', authed, async (req, res, next) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!name) return res.status(400).json({ error: 'invalid_name', message: '请输入分组名称' });
    try {
      const path = `sections/${encodeURIComponent(req.params.guid)}`;
      res.json(await task.requestResource(req.session, 'PATCH', path, {
        body: { section: { name }, update_fields: ['name'] },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 添加前置或后置依赖。POST /task/:guid/dependencies { dependencies } */
  router.post('/:guid/dependencies', authed, writeTaskDependencies(task, 'add_dependencies'));

  /** 将任务加入清单或指定分组。POST /task/:guid/tasklists { tasklist_guid, section_guid? } */
  router.post('/:guid/tasklists', authed, async (req, res, next) => {
    const { tasklist_guid: tasklistGuid, section_guid: sectionGuid } = req.body ?? {};
    if (typeof tasklistGuid !== 'string' || !tasklistGuid.trim() ||
        (sectionGuid != null && (typeof sectionGuid !== 'string' || !sectionGuid.trim()))) {
      return res.status(400).json({ error: 'invalid_tasklist', message: '请选择有效的任务清单和分组' });
    }
    try {
      const path = `tasks/${encodeURIComponent(req.params.guid)}/add_tasklist`;
      res.json(await task.requestResource(req.session, 'POST', path, {
        body: {
          tasklist_guid: tasklistGuid.trim(),
          ...(sectionGuid ? { section_guid: sectionGuid.trim() } : {}),
        },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 读取附件详情及飞书临时下载链接。GET /task/attachments/:guid */
  router.get('/attachments/:guid', authed, async (req, res, next) => {
    try {
      res.json(await task.readResource(req.session, `attachments/${encodeURIComponent(req.params.guid)}`));
    } catch (err) {
      next(err);
    }
  });

  /** 新建清单自定义字段。POST /task/tasklists/:guid/custom-fields { name, type, settings? } */
  router.post('/tasklists/:guid/custom-fields', authed, async (req, res, next) => {
    const { name, type, settings } = req.body ?? {};
    if (typeof name !== 'string' || !name.trim() ||
        !['number', 'datetime', 'member', 'single_select', 'multi_select', 'text'].includes(type) ||
        (settings != null && (typeof settings !== 'object' || Array.isArray(settings)))) {
      return res.status(400).json({ error: 'invalid_custom_field', message: '请输入字段名称、类型和有效设置' });
    }
    try {
      res.json(await task.requestResource(req.session, 'POST', 'custom_fields', {
        body: {
          resource_type: 'tasklist',
          resource_id: req.params.guid,
          name: name.trim(),
          type,
          [`${type}_setting`]: settings ?? {},
        },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 自定义字段详情。GET /task/custom-fields/:guid */
  router.get('/custom-fields/:guid', authed, async (req, res, next) => {
    try {
      res.json(await task.readResource(req.session, `custom_fields/${encodeURIComponent(req.params.guid)}`));
    } catch (err) {
      next(err);
    }
  });

  /** 自定义字段改名。PATCH /task/custom-fields/:guid { name } */
  router.patch('/custom-fields/:guid', authed, async (req, res, next) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!name) return res.status(400).json({ error: 'invalid_name', message: '请输入字段名称' });
    try {
      const path = `custom_fields/${encodeURIComponent(req.params.guid)}`;
      res.json(await task.requestResource(req.session, 'PATCH', path, {
        body: { custom_field: { name }, update_fields: ['name'] },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 添加或更新清单成员。POST /task/tasklists/:guid/members */
  router.post('/tasklists/:guid/members', authed, changeTasklistMembers(task));

  /** 移除清单成员。POST /task/tasklists/:guid/members/remove */
  router.post('/tasklists/:guid/members/remove', authed, changeTasklistMembers(task, true));

  /** 从清单移出任务。DELETE /task/:guid/tasklists/:listGuid */
  router.delete('/:guid/tasklists/:listGuid', authed, async (req, res, next) => {
    try {
      res.json(await task.requestResource(req.session, 'POST', `tasks/${enc(req.params.guid)}/remove_tasklist`, {
        body: { tasklist_guid: req.params.listGuid },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 将自定义字段加入清单。POST /task/tasklists/:guid/custom-fields/:fieldGuid */
  router.post('/tasklists/:guid/custom-fields/:fieldGuid', authed, changeTasklistField(task));

  /** 从清单移出自定义字段。DELETE /task/tasklists/:guid/custom-fields/:fieldGuid */
  router.delete('/tasklists/:guid/custom-fields/:fieldGuid', authed, changeTasklistField(task, true));

  /** 新增自定义字段选项。POST /task/custom-fields/:guid/options */
  router.post('/custom-fields/:guid/options', authed, writeFieldOption(task));

  /** 更新自定义字段选项。PATCH /task/custom-fields/:guid/options/:optionGuid */
  router.patch('/custom-fields/:guid/options/:optionGuid', authed, writeFieldOption(task, true));

  /** 上传任务附件。POST /task/:guid/attachments */
  router.post('/:guid/attachments', authed, async (req, res, next) => {
    const { files } = req.body ?? {};
    const maxBytes = 20 * 1024 * 1024;
    if (!Array.isArray(files) || !files.length || files.length > 5 ||
        !files.every(file => typeof file?.name === 'string' && file.name.trim() && !/[\\/\x00-\x1f]/.test(file.name) &&
          typeof file.content === 'string' && file.content.length <= 4 * Math.ceil(maxBytes / 3) &&
          file.content.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(file.content) &&
          (file.mime === undefined || typeof file.mime === 'string'))) {
      return res.status(400).json({ error: 'invalid_attachments', message: '请上传 1 到 5 个有效的 Base64 文件' });
    }
    const attachments = files.map(file => ({
      name: file.name.trim(), bytes: Buffer.from(file.content, 'base64'), mime: file.mime,
    }));
    if (attachments.some(file => !file.bytes.length) || attachments.reduce((size, file) => size + file.bytes.length, 0) > maxBytes) {
      return res.status(400).json({ error: 'invalid_attachment_size', message: '每个文件须有内容，总大小不得超过 20 MiB' });
    }
    try {
      res.json(await task.uploadAttachments(req.session, req.params.guid, attachments));
    } catch (err) {
      next(err);
    }
  });

  /** 移除任务附件。DELETE /task/attachments/:guid */
  router.delete('/attachments/:guid', authed, async (req, res, next) => {
    try {
      res.json(await task.requestResource(req.session, 'DELETE', `attachments/${encodeURIComponent(req.params.guid)}`));
    } catch (err) {
      next(err);
    }
  });

  /** 移除任务依赖。POST /task/:guid/dependencies/remove */
  router.post('/:guid/dependencies/remove', authed, writeTaskDependencies(task, 'remove_dependencies'));

  /** 调整任务分组顺序。PATCH /task/sections/:guid/position */
  router.patch('/sections/:guid/position', authed, async (req, res, next) => {
    const { insert_before, insert_after } = req.body ?? {};
    const anchors = Object.entries({ insert_before, insert_after }).filter(([, value]) => value !== undefined);
    if (anchors.length !== 1 || typeof anchors[0][1] !== 'string' || !taskGuidPattern.test(anchors[0][1]) ||
        anchors[0][1].toLowerCase() === req.params.guid.toLowerCase()) {
      return res.status(400).json({ error: 'invalid_section_position', message: '请选择另一个分组作为唯一的排序位置' });
    }
    try {
      const path = `sections/${encodeURIComponent(req.params.guid)}`;
      res.json(await task.requestResource(req.session, 'PATCH', path, {
        body: { section: Object.fromEntries(anchors), update_fields: [anchors[0][0]] },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 删除任务分组。DELETE /task/sections/:guid */
  router.delete('/sections/:guid', authed, async (req, res, next) => {
    try {
      res.json(await task.requestResource(req.session, 'DELETE', `sections/${encodeURIComponent(req.params.guid)}`));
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
      'POST /task/:guid/attachments',
      'DELETE /task/attachments/:guid',
      'POST /task/:guid/dependencies/remove',
      'PATCH /task/sections/:guid/position',
      'DELETE /task/sections/:guid',
      'POST /task/search',
      'POST /task/tasklists/search',
      'GET /task/related',
      'POST /task/:guid/ancestor',
      'GET /task/my',
      'GET /task/tasklists/:guid',
      'GET /task/tasklists/:guid/sections',
      'GET /task/tasklists/:guid/custom-fields',
      'GET /task/sections/:guid/tasks',
      'GET /task/:guid/tasklists',
      'GET /task/:guid/attachments',
      'PATCH /task/tasklists/:guid',
      'GET /task/tasklists/:guid/activity-subscriptions',
      'GET /task/tasklists/:guid/activity-subscriptions/:subscriptionGuid',
      'POST /task/tasklists/:guid/activity-subscriptions',
      'PATCH /task/tasklists/:guid/activity-subscriptions/:subscriptionGuid',
      'DELETE /task/tasklists/:guid/activity-subscriptions/:subscriptionGuid',
      'DELETE /task/tasklists/:guid',
      'POST /task/tasklists/:guid/sections',
      'GET /task/sections/:guid',
      'PATCH /task/sections/:guid',
      'POST /task/:guid/dependencies',
      'POST /task/:guid/tasklists',
      'GET /task/attachments/:guid',
      'POST /task/tasklists/:guid/custom-fields',
      'GET /task/custom-fields/:guid',
      'PATCH /task/custom-fields/:guid',
      'POST /task/tasklists/:guid/members',
      'POST /task/tasklists/:guid/members/remove',
      'DELETE /task/:guid/tasklists/:listGuid',
      'POST /task/tasklists/:guid/custom-fields/:fieldGuid',
      'DELETE /task/tasklists/:guid/custom-fields/:fieldGuid',
      'POST /task/custom-fields/:guid/options',
      'PATCH /task/custom-fields/:guid/options/:optionGuid',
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
