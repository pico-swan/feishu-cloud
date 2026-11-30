import { createLogger } from '../../lib/logger.js';
import { feishuRequest } from '../../feishu/http.js';

const log = createLogger('task');

/**
 * 一屏待办最多翻到 20 页（page_size=100，即 2000 条）；只有真超过才标记截断。
 * 之前 3 页的人为上限会让正常用户的待办被截断、被迫去网页端看完整列表，
 * 与「有 API 就调 API」相悖，放宽到足够大，正常租户不会再 truncated。
 */
const MAX_PAGES = 20;

/**
 * 待办子系统。
 *
 * 覆盖飞书 task v2 的任务、清单、子任务能力。三处容易写错的地方收在这里：
 *  1. v2 接口的时间字段是**毫秒字符串**，不是 v1 的秒，统一在这里转成 number；
 *  2. 任务可能没有截止时间（due.timestamp 缺省），排序要沉到最后，不能当 0 处理；
 *  3. 逾期 / 今天 / 以后的分组必须按租户时区算，所以在服务端给出 dayKey。
 */
export class TaskService {
  constructor({ auth, cfg }) {
    this.auth = auth;
    this.cfg = cfg;
  }

  isMock() {
    return this.cfg.mock || this.cfg.mockModules?.has('task');
  }

  readResource(session, path, query = {}) {
    return this.requestResource(session, 'GET', path, { query });
  }

  async requestResource(session, method, path, { query = {}, body } = {}) {
    if (this.isMock()) return { mock: true };
    const token = await this.auth.getFreshAccessToken(session);
    const res = await feishuRequest(`${this.cfg.openBase}/open-apis/task/v2/${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}` },
      query: { user_id_type: 'open_id', ...query },
      body,
    });
    return { ...res?.data, mock: false };
  }

  async uploadAttachments(session, guid, attachments) {
    if (this.isMock()) return { items: [], mock: true };
    const token = await this.auth.getFreshAccessToken(session);
    const form = new FormData();
    form.set('resource_type', 'task');
    form.set('resource_id', guid);
    for (const { name, bytes, mime } of attachments) {
      form.append('file', new Blob([bytes], { type: mime ?? 'application/octet-stream' }), name);
    }
    const { data } = await feishuRequest(`${this.cfg.openBase}/open-apis/task/v2/attachments/upload`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}` },
      query: { user_id_type: 'open_id' }, body: form, bodyType: 'multipart', timeoutMs: 120_000,
    });
    return { items: data?.items ?? [], mock: false };
  }

  async comments(session, { guid, pageToken = '' }) {
    if (this.isMock()) return { items: [], nextPageToken: '', mock: true };
    const data = await this.commentRequest(session, 'GET', '', {
      resource_type: 'task', resource_id: guid, direction: 'desc', page_size: 20,
      ...(pageToken ? { page_token: pageToken } : {}),
    });
    const items = (data.items ?? []).map(comment => ({
      id: comment.id ?? '',
      content: comment.content ?? '',
      author: comment.creator?.name ?? '',
      mine: Boolean(session.openId && comment.creator?.id === session.openId),
      replyTo: comment.reply_to_comment_id ?? '',
      createdAt: Number(comment.created_at) || 0,
    }));
    return { items, nextPageToken: data.has_more ? data.page_token ?? '' : '', mock: false };
  }

  async addComment(session, { guid, content, replyTo = '' }) {
    const text = String(content ?? '').trim();
    if (!text) throw new Error('评论不能为空');
    if (this.isMock()) return { ok: true, id: 'mock-comment', mock: true };
    const data = await this.commentRequest(session, 'POST', '', {}, {
      content: text, resource_type: 'task', resource_id: guid,
      ...(replyTo ? { reply_to_comment_id: replyTo } : {}),
    });
    return { ok: true, id: data.comment?.id ?? '' };
  }

  async updateComment(session, { id, content }) {
    const text = String(content ?? '').trim();
    if (!text) throw new Error('评论不能为空');
    if (this.isMock()) return { ok: true, mock: true };
    await this.commentRequest(session, 'PATCH', id, {}, { comment: { content: text }, update_fields: ['content'] });
    return { ok: true };
  }

  async deleteComment(session, id) {
    if (this.isMock()) return { ok: true, mock: true };
    await this.commentRequest(session, 'DELETE', id);
    return { ok: true };
  }

  async commentRequest(session, method, id = '', query = {}, body) {
    const token = await this.auth.getFreshAccessToken(session);
    const path = `${this.cfg.openBase}/open-apis/task/v2/comments${id ? '/' + encodeURIComponent(id) : ''}`;
    const res = await feishuRequest(path, {
      method, headers: { Authorization: `Bearer ${token}` },
      query: method === 'DELETE' ? query : { user_id_type: 'open_id', ...query }, body,
    });
    return res?.data ?? {};
  }

  async changeCollaboration(session, guid, input) {
    const action = input.action;
    let body;
    switch (action) {
      case 'add_members':
      case 'remove_members': {
        const { id, role, type = 'user' } = input;
        if (!id || !['assignee', 'follower'].includes(role) || !['user', 'app'].includes(type)) {
          throw new Error('请选择有效的任务成员和角色');
        }
        body = { members: [{ id, type, role }] };
        break;
      }
      case 'add_reminders': {
        const minutes = input.minutes;
        if (!Number.isInteger(minutes) || minutes < 0) throw new Error('提醒提前量必须是非负整数');
        body = { reminders: [{ relative_fire_minute: minutes }] };
        break;
      }
      case 'remove_reminders':
        if (!input.id) throw new Error('缺少提醒 ID');
        body = { reminder_ids: [input.id] };
        break;
      default:
        throw new Error('不支持的任务协作操作');
    }
    if (this.isMock()) return this.get(session, { guid });
    const token = await this.auth.getFreshAccessToken(session);
    const res = await feishuRequest(
      `${this.cfg.openBase}/open-apis/task/v2/tasks/${encodeURIComponent(guid)}/${action}`,
      { method: 'POST', headers: { Authorization: `Bearer ${token}` }, query: { user_id_type: 'open_id' }, body },
    );
    const task = normalizeTask(res?.data?.task, this.cfg.tzOffsetMinutes);
    if (!task) return this.get(session, { guid });
    return { task, timezoneMinutes: this.cfg.tzOffsetMinutes, fetchedAt: Date.now(), mock: false };
  }

  async myTasks(session, { completed = false } = {}) {
    if (this.isMock()) return mockFeed(completed, this.cfg.tzOffsetMinutes);

    const token = await this.auth.getFreshAccessToken(session);
    const raw = await this.fetchAll(session, token, `${this.cfg.openBase}/open-apis/task/v2/tasks`, {
      page_size: 100,
      completed: String(completed),
      // 目前飞书只支持 my_tasks（我负责的）；写全是为了以后能改成别的视图
      type: 'my_tasks',
      user_id_type: 'open_id',
    });

    const items = raw
      .map((t) => normalizeTask(t, this.cfg.tzOffsetMinutes))
      .filter(Boolean)
      .sort(byDue);

    log.debug(`待办 ${items.length} 条（completed=${completed}，原始 ${raw.length} 条）`);

    return {
      filter: completed ? 'done' : 'open',
      timezoneMinutes: this.cfg.tzOffsetMinutes,
      items,
      truncated: raw.truncated,
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /** 任务清单列表。GET /task/v2/tasklists */
  async tasklists(session) {
    if (this.isMock()) {
      return {
        items: [
          { guid: 'mock-list', name: '我的清单', ownerId: 'ou_mock' },
          { guid: 'mock-list-2', name: '工作待办', ownerId: 'ou_mock' },
        ],
        fetchedAt: Date.now(),
        mock: true,
      };
    }

    const token = await this.auth.getFreshAccessToken(session);
    const raw = await this.fetchAll(session, token, `${this.cfg.openBase}/open-apis/task/v2/tasklists`, {
      page_size: 100,
      user_id_type: 'open_id',
    });
    const items = raw.map((x) => ({
      guid: x.guid ?? '',
      name: x.name ?? '',
      ownerId: x.owner?.id ?? x.owner_id ?? '',
    }));
    return { items, truncated: raw.truncated, fetchedAt: Date.now(), mock: false };
  }

  /** 新建清单。POST /task/v2/tasklists { name } */
  async createTasklist(session, { name } = {}) {
    const title = String(name ?? '').trim();
    if (!title) throw new Error('清单名称不能为空');
    if (this.isMock()) {
      return { ok: true, guid: `mk-list-${Date.now()}`, name: title, mock: true, fetchedAt: Date.now() };
    }

    const token = await this.auth.getFreshAccessToken(session);
    const res = await feishuRequest(`${this.cfg.openBase}/open-apis/task/v2/tasklists`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      query: { user_id_type: 'open_id' },
      body: { name: title },
    });
    const guid = res?.data?.tasklist?.guid ?? '';
    return { ok: res?.code === 0 && Boolean(guid), guid, name: title, mock: false, fetchedAt: Date.now() };
  }

  /** 按清单取任务。GET /task/v2/tasklists/:tasklist_guid/tasks?completed= */
  async byList(session, { tasklistGuid, completed = false } = {}) {
    if (!tasklistGuid) throw new Error('缺少 tasklist_guid');
    if (this.isMock()) {
      const feed = mockFeed(completed, this.cfg.tzOffsetMinutes);
      return { ...feed, tasklistGuid };
    }

    const token = await this.auth.getFreshAccessToken(session);
    const url = `${this.cfg.openBase}/open-apis/task/v2/tasklists/${encodeURIComponent(tasklistGuid)}/tasks`;
    const raw = await this.fetchAll(session, token, url, {
      page_size: 100,
      completed: String(completed),
      user_id_type: 'open_id',
    });
    const items = raw
      .map((t) => normalizeTask(t, this.cfg.tzOffsetMinutes))
      .filter(Boolean)
      .sort(byDue);
    return {
      filter: completed ? 'done' : 'open',
      tasklistGuid,
      timezoneMinutes: this.cfg.tzOffsetMinutes,
      items,
      truncated: raw.truncated,
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /** 任务详情。GET /task/v2/tasks/:task_guid */
  async get(session, { guid } = {}) {
    if (!guid) throw new Error('缺少任务 guid');
    if (this.isMock()) {
      return {
        task: mockTask(guid, this.cfg.tzOffsetMinutes),
        timezoneMinutes: this.cfg.tzOffsetMinutes,
        fetchedAt: Date.now(),
        mock: true,
      };
    }

    const token = await this.auth.getFreshAccessToken(session);
    const res = await feishuRequest(
      `${this.cfg.openBase}/open-apis/task/v2/tasks/${encodeURIComponent(guid)}`,
      { headers: { Authorization: `Bearer ${token}` }, query: { user_id_type: 'open_id' } },
    );
    return {
      task: normalizeTask(res?.data?.task ?? {}, this.cfg.tzOffsetMinutes),
      timezoneMinutes: this.cfg.tzOffsetMinutes,
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /** 完成任务；completed=false 表示恢复为未完成（completed_at="0"） */
  async setCompleted(session, { guid, completed }) {
    if (!guid) throw new Error('缺少任务 guid');
    if (this.isMock()) return { ok: true, mock: true, fetchedAt: Date.now() };

    const token = await this.auth.getFreshAccessToken(session);
    const res = await feishuRequest(
      `${this.cfg.openBase}/open-apis/task/v2/tasks/${encodeURIComponent(guid)}`,
      {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}` },
        query: { user_id_type: 'open_id' },
        body: {
          task: { completed_at: completed ? String(Date.now()) : '0' },
          update_fields: ['completed_at'],
        },
      },
    );
    log.debug(`任务 ${guid} ${completed ? '完成' : '恢复'} result code=${res?.code}`);
    return { ok: res?.code === 0, mock: false, fetchedAt: Date.now() };
  }

  /**
   * 更新任务。PATCH /task/v2/tasks/:task_guid
   * 只有出现在 update_fields 里的字段才会改；dueMs>0 设截止时间，completedAtMs 显式传 null 表示清空。
   */
  async update(session, { guid, summary, dueMs, dueAllDay, completedAtMs, description } = {}) {
    if (!guid) throw new Error('缺少任务 guid');

    const task = {};
    const updateFields = [];
    if (summary !== undefined) {
      task.summary = String(summary).trim();
      updateFields.push('summary');
    }
    if (description !== undefined) {
      task.description = String(description);
      updateFields.push('description');
    }
    if (dueMs !== undefined) {
      task.due = dueMs > 0 ? { timestamp: String(dueMs), is_all_day: Boolean(dueAllDay) } : null;
      updateFields.push('due');
    }
    if (completedAtMs !== undefined) {
      task.completed_at = completedAtMs === null || completedAtMs === 0 ? '0' : String(completedAtMs);
      updateFields.push('completed_at');
    }
    if (updateFields.length === 0) throw new Error('没有可更新的字段');

    if (this.isMock()) {
      return { ok: true, guid, updated: updateFields, mock: true, fetchedAt: Date.now() };
    }

    const token = await this.auth.getFreshAccessToken(session);
    const res = await feishuRequest(
      `${this.cfg.openBase}/open-apis/task/v2/tasks/${encodeURIComponent(guid)}`,
      {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}` },
        query: { user_id_type: 'open_id' },
        body: { task, update_fields: updateFields },
      },
    );
    log.debug(`更新任务 ${guid} [${updateFields.join(',')}] result code=${res?.code}`);
    return { ok: res?.code === 0, guid, updated: updateFields, mock: false, fetchedAt: Date.now() };
  }

  /** 删除任务。DELETE /task/v2/tasks/:task_guid */
  async remove(session, { guid } = {}) {
    if (!guid) throw new Error('缺少任务 guid');
    if (this.isMock()) return { ok: true, mock: true, fetchedAt: Date.now() };

    const token = await this.auth.getFreshAccessToken(session);
    const res = await feishuRequest(
      `${this.cfg.openBase}/open-apis/task/v2/tasks/${encodeURIComponent(guid)}`,
      { method: 'DELETE', headers: { Authorization: `Bearer ${token}` }, query: { user_id_type: 'open_id' } },
    );
    log.debug(`删除任务 ${guid} result code=${res?.code}`);
    return { ok: res?.code === 0, mock: false, fetchedAt: Date.now() };
  }

  /** 子任务列表。GET /task/v2/tasks/:task_guid/subtasks */
  async subtasks(session, { guid } = {}) {
    if (!guid) throw new Error('缺少任务 guid');
    if (this.isMock()) {
      return {
        items: [
          {
            ...mockTask(`${guid}-sub-1`, this.cfg.tzOffsetMinutes),
            title: '（子任务）收集资料',
          },
        ],
        fetchedAt: Date.now(),
        mock: true,
      };
    }

    const token = await this.auth.getFreshAccessToken(session);
    const url = `${this.cfg.openBase}/open-apis/task/v2/tasks/${encodeURIComponent(guid)}/subtasks`;
    const raw = await this.fetchAll(session, token, url, { page_size: 100, user_id_type: 'open_id' });
    const items = raw
      .map((t) => normalizeTask(t, this.cfg.tzOffsetMinutes))
      .filter(Boolean)
      .sort(byDue);
    return { items, truncated: raw.truncated, fetchedAt: Date.now(), mock: false };
  }

  /** 新建子任务。POST /task/v2/tasks/:task_guid/subtasks */
  async createSubtask(session, { guid, summary, dueMs = 0 } = {}) {
    if (!guid) throw new Error('缺少任务 guid');
    const title = String(summary ?? '').trim();
    if (!title) throw new Error('子任务标题不能为空');
    if (this.isMock()) {
      return { ok: true, guid: `mk-sub-${Date.now()}`, mock: true, fetchedAt: Date.now() };
    }

    const token = await this.auth.getFreshAccessToken(session);
    const res = await feishuRequest(
      `${this.cfg.openBase}/open-apis/task/v2/tasks/${encodeURIComponent(guid)}/subtasks`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        query: { user_id_type: 'open_id' },
        body: {
          summary: title,
          ...(dueMs > 0 ? { due: { timestamp: String(dueMs), is_all_day: false } } : {}),
        },
      },
    );
    // 飞书创建子任务返回 data.subtask.guid（不是 data.task.guid），取错会让端侧误报失败
    const subGuid = res?.data?.subtask?.guid ?? res?.data?.task?.guid ?? '';
    log.debug(`新建子任务「${title}」guid=${subGuid}`);
    return { ok: res?.code === 0 && Boolean(subGuid), guid: subGuid, mock: false, fetchedAt: Date.now() };
  }

  /** 新建任务。dueMs 为 0 表示不设截止时间；tasklistGuid 非空时直接建进该清单 */
  async create(session, { summary, dueMs = 0, tasklistGuid = '' } = {}) {
    const title = String(summary ?? '').trim();
    if (!title) throw new Error('任务标题不能为空');
    if (this.isMock()) {
      return { ok: true, guid: `mk-new-${Date.now()}`, tasklistGuid, mock: true, fetchedAt: Date.now() };
    }

    const token = await this.auth.getFreshAccessToken(session);
    // 飞书 task/v2/tasks 只提供 my_tasks（我负责的）视图，创建时不带 assignee
    // 的任务不会出现在「我的任务」里，端侧建完就看不到。所以默认把当前用户设为负责人。
    // tasklists 字段经 live 实测可用：创建时带 [{tasklist_guid}]，任务会直接进对应清单。
    const assigneeId = session.openId;
    const res = await feishuRequest(`${this.cfg.openBase}/open-apis/task/v2/tasks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      query: { user_id_type: 'open_id' },
      body: {
        summary: title,
        ...(assigneeId
          ? { members: [{ id: assigneeId, type: 'user', role: 'assignee' }] }
          : {}),
        ...(dueMs > 0 ? { due: { timestamp: String(dueMs), is_all_day: false } } : {}),
        ...(tasklistGuid ? { tasklists: [{ tasklist_guid: tasklistGuid }] } : {}),
      },
    });
    const guid = res?.data?.task?.guid ?? '';
    log.debug(`新建任务「${title}」guid=${guid}`);
    return { ok: res?.code === 0 && Boolean(guid), guid, mock: false, fetchedAt: Date.now() };
  }

  /** 翻页拉全（受 MAX_PAGES 限制），返回数组并挂上 truncated 标记 */
  async fetchAll(session, token, url, query) {
    const raw = [];
    let pageToken;
    let hasMore = false;
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await feishuRequest(url, {
        headers: { Authorization: `Bearer ${token}` },
        query: { ...query, page_token: pageToken },
      });
      const data = res?.data ?? {};
      raw.push(...(data.items ?? []));
      pageToken = data.page_token;
      hasMore = Boolean(data.has_more) && Boolean(pageToken);
      if (!hasMore) break;
    }
    raw.truncated = hasMore;
    return raw;
  }
}

/** 飞书任务 -> 端侧只需要的字段 */
function normalizeTask(t, offsetMinutes) {
  if (!t?.guid) return null;

  const dueMs = Number(t.due?.timestamp) || 0;
  const dueAllDay = Boolean(t.due?.is_all_day);
  const completedAtMs = toMs(t.completed_at);
  return {
    id: t.guid,
    title: (t.summary ?? '').trim() || '（无标题任务）',
    /** 0 表示没有截止时间 */
    dueMs,
    dueAllDay,
    completed: completedAtMs > 0 || t.status === 'done',
    completedAtMs,
    createdAtMs: toMs(t.created_at),
    /** 全天截止日期按飞书定义使用 UTC，带时间的截止日期使用租户时区。 */
    dayKey: dueMs ? dayKeyOf(dueMs, dueAllDay ? 0 : offsetMinutes) : '',
    description: (t.description ?? '').trim(),
    tasklists: (t.tasklists ?? []).map((x) => x?.tasklist_guid).filter(Boolean),
    members: (t.members ?? []).filter(member => member?.id).map(member => ({
      id: member.id, name: member.name ?? '', type: member.type ?? 'user', role: member.role ?? '',
    })),
    dependencies: (t.dependencies ?? []).filter(dependency => dependency?.task_guid).map(dependency => ({
      taskId: dependency.task_guid, type: dependency.type ?? '',
    })),
    reminders: (t.reminders ?? []).filter(reminder => reminder?.id).map(reminder => ({
      id: reminder.id, minutes: reminder.relative_fire_minute ?? 0,
    })),
  };
}

/**
 * v2 的时间是毫秒字符串（如 "1675457141000"）。
 * 但同一套代码里别的接口还在用秒，所以按数量级兜一下，别把秒当毫秒。
 */
function toMs(v) {
  if (v === undefined || v === null || v === '') return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e12 ? n * 1000 : n;
}

function dayKeyOf(ms, offsetMinutes) {
  return new Date(ms + offsetMinutes * 60 * 1000).toISOString().slice(0, 10);
}

/** 有截止时间的按时间升序，没有的沉底；同时间按标题，保证顺序稳定 */
function byDue(a, b) {
  if (!a.dueMs && !b.dueMs) return a.title.localeCompare(b.title);
  if (!a.dueMs) return 1;
  if (!b.dueMs) return -1;
  return a.dueMs - b.dueMs || a.title.localeCompare(b.title);
}

/** mock：权限还没开通时，先把三块面板的交互调通 */
function mockFeed(completed, offsetMinutes) {
  const now = Date.now();
  const at = (dayOffset, hour) => {
    const d = new Date(now + dayOffset * 86400000);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour) -
      offsetMinutes * 60 * 1000;
  };

  const open = [
    { id: 'mk-t1', title: '确认空间版登录权限清单', dueMs: at(-1, 18), dueAllDay: false },
    { id: 'mk-t2', title: '看一版 Q4 预算', dueMs: at(0, 17), dueAllDay: false },
    { id: 'mk-t3', title: '给中继补上审批模块', dueMs: at(2, 12), dueAllDay: false },
    { id: 'mk-t4', title: '整理飞书 API 能力清单', dueMs: 0, dueAllDay: false },
  ].map((t) => ({
    ...t,
    completed: false,
    completedAtMs: 0,
    createdAtMs: now - 3600_000,
    dayKey: t.dueMs ? dayKeyOf(t.dueMs, offsetMinutes) : '',
    tasklists: ['mock-list'],
  }));

  const done = [
    { id: 'mk-t9', title: '搭好三块空间面板', dueMs: at(-3, 12), dueAllDay: false },
  ].map((t) => ({
    ...t,
    completed: true,
    completedAtMs: now - 86400000,
    createdAtMs: now - 4 * 86400000,
    dayKey: dayKeyOf(t.dueMs, offsetMinutes),
    tasklists: ['mock-list'],
  }));

  return {
    filter: completed ? 'done' : 'open',
    timezoneMinutes: offsetMinutes,
    items: completed ? done : open,
    truncated: false,
    fetchedAt: Date.now(),
    mock: true,
  };
}

function mockTask(guid, offsetMinutes) {
  const dueMs = Date.now() + 86400000;
  return {
    id: guid,
    title: 'mock 任务详情',
    dueMs,
    dueAllDay: false,
    completed: false,
    completedAtMs: 0,
    createdAtMs: Date.now() - 3600_000,
    dayKey: dayKeyOf(dueMs, offsetMinutes),
    tasklists: ['mock-list'],
  };
}
