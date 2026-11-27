/**
 * 从各模块 router.js 生成能力清单（server/src/capabilities.json）。
 *
 * 端侧的「全部功能」面板直接消费这份清单，所以服务端新增/删除路由后
 * 只需重跑本脚本，端侧自动同步，不会出现「服务端有、端上没有」的死角。
 *
 *   node scripts/gen-capabilities.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const modulesDir = path.join(root, 'src/modules');

const MODULE_LABELS = {
  auth: '登录与账号',
  im: '消息',
  calendar: '日历',
  task: '待办',
  approval: '审批',
  docs: '云文档',
  contacts: '通讯录',
  meeting: '视频会议',
  search: '搜索',
  events: '事件订阅',
  proxy: '通用代理',
};

/**
 * 少数能力的入参无法从 service 方法体可靠反推：构造请求 body 的对象会被误当成入参，
 * 或新旧两套命名同时出现（dedupeBodyKeys 还会优先留下划线形式）。
 * 这里给出精确清单，让「全部功能」面板能生成和真实契约一致的表单。
 */
const PARAM_OVERRIDES = {
  'POST /docs/drive/files/:token/permissions': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'docType', where: 'body', kind: 'text' },
    { key: 'memberType', where: 'body', kind: 'text' },
    { key: 'memberId', where: 'body', kind: 'text' },
    { key: 'perm', where: 'body', kind: 'text' },
    { key: 'memberRole', where: 'body', kind: 'text' },
    { key: 'permType', where: 'body', kind: 'text' },
    { key: 'needNotification', where: 'body', kind: 'text' },
  ],
  'GET /meeting/instances/by-no': [
    { key: 'meeting_no', where: 'query', kind: 'text' },
    { key: 'start_ms', where: 'query', kind: 'number' },
    { key: 'end_ms', where: 'query', kind: 'number' },
    { key: 'page_token', where: 'query', kind: 'text' },
  ],
  'PATCH /meeting/instances/:meetingId/host': [
    { key: 'meetingId', where: 'path', kind: 'text' },
    { key: 'host_user_id', where: 'body', kind: 'text' },
    { key: 'old_host_user_id', where: 'body', kind: 'text' },
    { key: 'user_type', where: 'body', kind: 'number' },
  ],
  'DELETE /meeting/instances/:meetingId/participants/:participantId': [
    { key: 'meetingId', where: 'path', kind: 'text' },
    { key: 'participantId', where: 'path', kind: 'text' },
    { key: 'user_type', where: 'query', kind: 'number' },
  ],
  'POST /im/messages/:messageId/forward': [
    { key: 'messageId', where: 'path', kind: 'text' },
    { key: 'receive_id', where: 'body', kind: 'text' },
    { key: 'receive_id_type', where: 'body', kind: 'text' },
    { key: 'uuid', where: 'body', kind: 'text' },
  ],
  'POST /im/messages/merge-forward': [
    { key: 'receive_id', where: 'body', kind: 'text' },
    { key: 'message_id_list', where: 'body', kind: 'text' },
    { key: 'receive_id_type', where: 'body', kind: 'text' },
  ],
  'PUT /im/messages/:messageId': [
    { key: 'messageId', where: 'path', kind: 'text' },
    { key: 'msg_type', where: 'body', kind: 'text' },
    { key: 'content', where: 'body', kind: 'text' },
  ],
  'POST /im/pins': [
    { key: 'message_id', where: 'body', kind: 'text' },
  ],
  'GET /im/pins': [
    { key: 'chat_id', where: 'query', kind: 'text' },
    { key: 'start_time', where: 'query', kind: 'text' },
    { key: 'end_time', where: 'query', kind: 'text' },
    { key: 'page_token', where: 'query', kind: 'text' },
  ],
  'GET /approval/comments': [
    { key: 'instance_code', where: 'query', kind: 'text' },
  ],
  'POST /approval/comments': [
    { key: 'instance_code', where: 'body', kind: 'text' },
    { key: 'content', where: 'body', kind: 'text' },
    { key: 'parent_comment_id', where: 'body', kind: 'text' },
  ],
  'DELETE /approval/comments/:commentId': [
    { key: 'commentId', where: 'path', kind: 'text' },
    { key: 'instance_code', where: 'query', kind: 'text' },
  ],
  'POST /approval/remind': [
    { key: 'instance_code', where: 'body', kind: 'text' },
    { key: 'comment', where: 'body', kind: 'text' },
  ],
  'POST /approval/add-sign': [
    { key: 'instance_code', where: 'body', kind: 'text' },
    { key: 'user_ids', where: 'body', kind: 'text' },
    { key: 'add_sign_type', where: 'body', kind: 'number' },
    { key: 'approval_method', where: 'body', kind: 'number' },
    { key: 'comment', where: 'body', kind: 'text' },
  ],
  'POST /approval/rollback': [
    { key: 'instance_code', where: 'body', kind: 'text' },
    { key: 'comment', where: 'body', kind: 'text' },
    { key: 'node_ids', where: 'body', kind: 'text' },
  ],
  'POST /approval/cc': [
    { key: 'instance_code', where: 'body', kind: 'text' },
    { key: 'user_ids', where: 'body', kind: 'text' },
    { key: 'comment', where: 'body', kind: 'text' },
  ],
  'POST /approval/recall': [
    { key: 'instance_code', where: 'body', kind: 'text' },
  ],
  'GET /approval/cc-list': [
    { key: 'read_status', where: 'query', kind: 'text' },
  ],
};

/** 重点能力的中文名；没命中的用注释第一句兜底 */
const LABELS = {
  'GET /auth/me': '当前登录用户',
  'POST /auth/logout': '退出登录',
  'GET /im/chats': '我所在的群列表',
  'GET /im/messages': '群消息（可翻页）',
  'POST /im/send': '发送文本消息',
  'POST /im/reply': '回复消息（可话题回复）',
  'GET /im/messages/:messageId': '单条消息详情',
  'POST /im/messages/:messageId/forward': '真·转发消息',
  'POST /im/messages/merge-forward': '合并转发（多选）',
  'PUT /im/messages/:messageId': '编辑消息',
  'POST /im/pins': 'Pin 消息',
  'DELETE /im/pins/:messageId': '取消 Pin',
  'GET /im/pins': '群内 Pin 列表',
  'DELETE /im/messages/:messageId/reactions/:reactionId': '取消表情回应',
  'POST /im/upload': '上传文件/图片',
  'GET /im/resources': '下载消息资源',
  'POST /im/cards': '发送卡片消息',
  'GET /im/chats/:chatId': '群详情',
  'GET /im/chats/:chatId/members': '群成员列表',
  'POST /im/chats/:chatId/members': '添加群成员',
  'PUT /im/chats/:chatId/announcement': '更新群公告',
  'POST /im/chats/:chatId/read': '标记群已读',
  'GET /im/messages/:messageId/read-users': '消息已读成员',
  'GET /im/messages/:messageId/reactions': '消息表情回应',
  'POST /im/messages/:messageId/reactions': '添加表情回应',
  'DELETE /im/messages/:messageId': '撤回消息',
  'PATCH /im/messages/:messageId/urgent': '加急消息',
  'GET /calendar/day': '某天日程',
  'GET /calendar/calendars': '日历列表',
  'GET /calendar/events': '日程列表',
  'GET /calendar/events/:eventId': '日程详情',
  'POST /calendar/events/:eventId/reply': '回复日程邀请',
  'GET /calendar/events/:eventId/attendees': '日程参与人列表',
  'POST /calendar/events/:eventId/attendees': '邀请日程参与人',
  'DELETE /calendar/events/:eventId/attendees/:attendeeId': '移除日程参与人',
  'GET /calendar/events/:eventId/instances': '重复日程实例',
  'GET /calendar/freebusy': '忙闲查询',
  'GET /calendar/rooms': '会议室列表',
  'GET /calendar/rooms/:roomId/freebusy': '会议室占用时段',
  'POST /calendar/rooms/book': '预订会议室',
  'POST /calendar/events': '创建日程',
  'PATCH /calendar/events/:eventId': '更新日程',
  'DELETE /calendar/events/:eventId': '删除日程',
  'GET /task/my': '我负责的任务',
  'GET /task/tasklists': '任务清单列表',
  'POST /task/tasklists': '新建任务清单',
  'GET /task/by-list': '按清单查看任务',
  'POST /task/complete': '完成 / 恢复任务',
  'POST /task/create': '新建任务',
  'GET /task/:guid': '任务详情',
  'PATCH /task/:guid': '更新任务',
  'DELETE /task/:guid': '删除任务',
  'GET /task/:guid/subtasks': '子任务列表',
  'POST /task/:guid/subtasks': '新建子任务',
  'GET /approval/tasks': '审批任务列表',
  'POST /approval/decide': '同意 / 拒绝审批',
  'POST /approval/transfer': '转交审批',
  'POST /approval/cancel': '撤销审批',
  'POST /approval/instances': '发起审批实例',
  'GET /approval/definitions': '审批定义（按 code）',
  'GET /approval/comments': '审批评论列表',
  'POST /approval/comments': '发表审批评论',
  'DELETE /approval/comments/:commentId': '删除审批评论',
  'POST /approval/remind': '催办审批',
  'POST /approval/add-sign': '加签 / 减签',
  'POST /approval/rollback': '退回审批',
  'POST /approval/cc': '抄送他人',
  'POST /approval/recall': '撤回（我提交的）',
  'GET /approval/cc-list': '抄送我的',
  'GET /approval/instances/:instanceCode': '审批实例详情',
  'GET /docs/files': '我的空间文件',
  'GET /docs/content': '文档纯文本正文',
  'GET /docs/pins': '置顶文档列表',
  'POST /docs/pins': '置顶 / 取消置顶',
  'GET /docs/:token/blocks': '文档块列表',
  'POST /docs/:token/blocks': '新增文档块',
  'PATCH /docs/:token/blocks/:blockId': '更新文档块',
  'DELETE /docs/:token/blocks/:blockId': '删除文档块',
  'GET /docs/sheets/:token/values': '读取表格区域',
  'POST /docs/sheets/:token/values': '写入表格区域',
  'GET /docs/bitable/:token/tables': '多维表格数据表',
  'GET /docs/bitable/:token/tables/:tableId/records': '多维表格记录',
  'POST /docs/bitable/:token/tables/:tableId/records': '新增记录',
  'PATCH /docs/bitable/:token/tables/:tableId/records/:recordId': '更新记录',
  'DELETE /docs/bitable/:token/tables/:tableId/records/:recordId': '删除记录',
  'GET /docs/bitable/:token/tables/:tableId/views': '多维表格视图',
  'GET /docs/wiki/spaces': '知识空间列表',
  'GET /docs/wiki/spaces/:spaceId/nodes': '知识空间节点',
  'GET /docs/wiki/nodes/:nodeToken': '知识库节点详情',
  'GET /docs/drive/files/:token/permissions': '读取协作者列表',
  'POST /docs/drive/files/:token/permissions': '添加协作者',
  'POST /docs/drive/import-tasks': '创建导入任务',
  'GET /docs/drive/import-tasks/:ticket': '查询导入任务',
  'POST /docs/drive/export-tasks': '创建导出任务',
  'GET /docs/drive/export-tasks/:ticket': '查询导出任务',
  'GET /contacts/members': '组织成员列表',
  'GET /contacts/org': '组织架构',
  'GET /contacts/groups': '用户组列表',
  'GET /contacts/groups/:groupId/users': '用户组成员',
  'GET /contacts/departments': '部门列表',
  'GET /contacts/departments/:departmentId/users': '部门成员',
  'GET /contacts/users/:openId': '用户详情',
  'GET /contacts/roles': '角色列表',
  'POST /contacts/users/batch': '批量查询用户',
  'GET /meeting/rooms': '会议室列表',
  'POST /meeting/reserve': '预约会议',
  'GET /meeting/instances/by-no': '会议号换取会议ID',
  'GET /meeting/instances/:meetingId': '会议详情',
  'GET /meeting/instances/:meetingId/participants': '参会人列表',
  'PATCH /meeting/instances/:meetingId/host': '修改主持人',
  'DELETE /meeting/instances/:meetingId/participants/:participantId': '移除参会人',
  'GET /meeting/instances/:meetingId/recording': '录制文件',
  'GET /meeting/instances/:meetingId/minutes': '会议纪要',
  'POST /meeting/instances/:meetingId/live': '设置直播',
  'POST /meeting/events/subscribe': '订阅会议事件',
  'POST /meeting/events/unsubscribe': '取消订阅会议事件',
  'GET /meeting/events': '可订阅事件清单',
  'GET /search': '全局搜索（全文检索）',
  'POST /proxy/call': '通用飞书接口代理',
  'GET /events/stats': '事件订阅统计',
  'POST /events/webhook': '事件回调（内部）',
  'GET /events/ws': '事件长连接（内部）',
};

/** 参数类型：path 占位符 / query / json body / 二进制 */
function extractParams(handler, routePath) {
  const params = [];
  const seen = new Set();

  const add = (key, where, kind = 'text') => {
    if (!key || seen.has(`${where}:${key}`)) return;
    seen.add(`${where}:${key}`);
    params.push({ key, where, kind });
  };

  // 路径占位符
  for (const m of routePath.matchAll(/:([A-Za-z][A-Za-z0-9_]*)/g)) {
    add(m[1], 'path');
  }

  // query：req.query.X、q(req,'X')、ms(req,'X')
  for (const m of handler.matchAll(/req\.query\.([A-Za-z][A-Za-z0-9_]*)/g)) add(m[1], 'query');
  for (const m of handler.matchAll(/\b(?:q|ms|num|flag)\(req,\s*['"]([^'"]+)['"]\)/g)) {
    add(m[1], 'query', m[0].startsWith('ms') ? 'number' : 'text');
  }

  // body：req.body?.X、req.body.X、body.X、const body = req.body
  for (const m of handler.matchAll(/req\.body\?\.([A-Za-z][A-Za-z0-9_]*)/g)) add(m[1], 'body');
  for (const m of handler.matchAll(/req\.body\.([A-Za-z][A-Za-z0-9_]*)/g)) add(m[1], 'body');
  for (const m of handler.matchAll(/\bbody\.([A-Za-z][A-Za-z0-9_]*)/g)) add(m[1], 'body');

  // 解构：const { token = '', pinned: p } = req.body ?? {} —— 字段名是左边那个
  for (const m of handler.matchAll(/const\s*\{([^}]*)\}\s*=\s*req\.body/g)) {
    m[1]
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .forEach((s) => {
        if (s.startsWith('...')) return;
        const key = s.split(':')[0].replace(/\s*=.*$/, '').trim();
        if (/^[A-Za-z_$][\w$]*$/.test(key)) add(key, 'body');
      });
  }

  return params;
}

/**
 * 找 service.js 里同名方法的方法体（大括号配对）。
 * 很多 router 直接把 req.body 整个透传给 service，路由层看不出字段名，
 * 只能顺着调用进到 service 里看它真正读了哪些 key。
 */
function serviceMethod(src, name) {
  const patterns = [
    // 对象方法：async send(session, input) {
    `(?:^|\\n)[ \\t]*(?:async[ \\t]+)?#?${name}[ \\t]*\\(([^)]*)\\)[ \\t]*\\{`,
    // 普通函数：function buildUpdateBody(input) {
    `(?:^|\\n)[ \\t]*(?:export[ \\t]+)?(?:async[ \\t]+)?function[ \\t]+${name}[ \\t]*\\(([^)]*)\\)[ \\t]*\\{`,
  ];
  let m = null;
  for (const p of patterns) {
    m = new RegExp(p).exec(src);
    if (m) break;
  }
  if (!m) return null;
  const open = m.index + m[0].length - 1;
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return { args: m[1], body: src.slice(open + 1, i) };
    }
  }
  return null;
}

/**
 * 从一个方法体里挖出入参对象被读到的字段。
 * 会顺着 this.helper(base) 再进一层（如 createEvent → #buildEventPayload(body)）。
 */
function collectFromMethod(src, name, seedBases, push, depth = 0, visited = new Set()) {
  if (depth > 2 || visited.has(name)) return;
  visited.add(name);

  const hit = serviceMethod(src, name);
  if (!hit) return;

  const bases = new Set(seedBases);

  // 形参名（去掉默认值/解构），第二个及之后通常是入参对象
  if (!bases.size) {
    hit.args
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(1)
      .forEach((s) => {
        // 形参直接解构：async createImportTask(session, { file_token, type }) {
        const inner = s.replace(/\s*=.*$/, '').trim();
        if (inner.startsWith('{') && inner.endsWith('}')) {
          inner.slice(1, -1).split(',').map((x) => x.trim()).filter(Boolean).forEach((x) => {
            if (x.startsWith('...')) return;
            const key = x.split(':')[0].replace(/\s*=.*$/, '').trim();
            if (/^[A-Za-z_$][\w$]*$/.test(key)) push(key);
          });
          return;
        }
        const ident = inner;
        if (/^[A-Za-z_$][\w$]*$/.test(ident)) bases.add(ident);
      });
  }

  // 别名：const opts = … input … / const { a, b } = input ?? {}
  for (const base of [...bases]) {
    const aliasRe = new RegExp(`const\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*[^;\\n]*\\b${base}\\b`, 'g');
    for (const m of hit.body.matchAll(aliasRe)) bases.add(m[1]);
    const destructureRe = new RegExp(`const\\s*\\{([^}]*)\\}\\s*=\\s*${base}\\b`, 'g');
    for (const m of hit.body.matchAll(destructureRe)) {
      m[1].split(',').map((s) => s.trim()).filter(Boolean).forEach((s) => {
        // ...rest 这种聚合变量不是真正的字段
        if (s.startsWith('...')) return;
        const key = s.split(':')[0].replace(/\s*=.*$/, '').trim();
        if (/^[A-Za-z_$][\w$]*$/.test(key)) push(key);
      });
    }
  }

  for (const base of bases) {
    const useRe = new RegExp(`\\b${base}\\s*\\.\\s*([A-Za-z_$][\\w$]*)`, 'g');
    for (const m of hit.body.matchAll(useRe)) {
      const key = m[1];
      // Number(x.key) 之类当数字
      const kind = new RegExp(`Number\\(\\s*${base}\\s*\\.\\s*${key}`).test(hit.body) ? 'number' : 'text';
      push(key, kind);
    }
  }

  // 私有/内部 helper 再转一手：this.#buildEventPayload(body)
  for (const base of bases) {
    const helperRe = new RegExp(`this\\.#?([A-Za-z_$][\\w$]*)\\(\\s*${base}\\s*[,)]`, 'g');
    for (const m of hit.body.matchAll(helperRe)) {
      collectFromMethod(src, m[1], bases, push, depth + 1, visited);
    }
    // 同文件里的普通函数：buildUpdateBody(input)
    const fnRe = new RegExp(`(?:^|[^.\\w$])([A-Za-z_$][\\w$]*)\\(\\s*${base}\\s*[,)]`, 'g');
    for (const m of hit.body.matchAll(fnRe)) {
      if (['String', 'Number', 'Boolean', 'Array', 'Object', 'JSON', 'if', 'for', 'while', 'switch', 'catch'].includes(m[1])) continue;
      collectFromMethod(src, m[1], bases, push, depth + 1, visited);
    }
  }
}

/** 从 service 方法体里挖出入参字段（入口） */
function extractServiceBodyParams(mod, handler) {
  const svcPath = path.join(modulesDir, mod, 'service.js');
  if (!fs.existsSync(svcPath)) return [];
  const src = fs.readFileSync(svcPath, 'utf8');

  // handler 里对 req.session 的调用：xxx.method(req.session, …)
  const methods = [...new Set(
    [...handler.matchAll(/\b[A-Za-z_$][\w$]*\.([A-Za-z_$][\w$]*)\(\s*req\.session/g)].map((m) => m[1]),
  )];

  const found = [];
  const seen = new Set();
  const push = (key, kind = 'text') => {
    if (!key || seen.has(key)) return;
    // 明显是 JS 内建/内部字段的跳过
    if (/^(length|constructor|prototype|then|toJSON)$/.test(key)) return;
    seen.add(key);
    found.push({ key, kind });
  };

  for (const name of methods) {
    collectFromMethod(src, name, new Set(), push);
  }

  return found;
}

/** 同一个字段常出现 snake_case 与 camelCase 两种读法，只保留带下划线的那个 */
function dedupeBodyKeys(params) {
  const norm = (k) => k.replace(/_/g, '').toLowerCase();
  const best = new Map();
  for (const p of params) {
    if (p.where !== 'body') continue;
    const n = norm(p.key);
    const prev = best.get(n);
    if (!prev) {
      best.set(n, p);
      continue;
    }
    const prefersUnderscore = p.key.includes('_') && !prev.key.includes('_');
    const prefersNumber = p.kind === 'number' && prev.kind !== 'number';
    if (prefersUnderscore || prefersNumber) best.set(n, p);
  }
  const kept = new Set([...best.values()]);
  return params.filter((p) => p.where !== 'body' || kept.has(p));
}

/** 取路由上方最近的 JSDoc 注释第一句，作为说明 */
function extractComment(src, routeIndex) {
  const before = src.slice(0, routeIndex);
  const blocks = [...before.matchAll(/\/\*\*([\s\S]*?)\*\//g)];
  if (!blocks.length) return '';
  const last = blocks[blocks.length - 1];
  // 只认紧邻当前路由的注释（中间不能隔另一个 router.）
  const tail = before.slice(last.index + last[0].length);
  if (/router\.(get|post|patch|delete|put)\(/.test(tail)) return '';
  return last[1]
    .split('\n')
    .map((l) => l.replace(/^\s*\*?\s?/, '').trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const capabilities = [];
const dirs = fs.readdirSync(modulesDir)
  .filter((d) => fs.existsSync(path.join(modulesDir, d, 'router.js')))
  .sort();

for (const mod of dirs) {
  const src = fs.readFileSync(path.join(modulesDir, mod, 'router.js'), 'utf8');
  const re = /router\.(get|post|patch|delete|put)\(\s*'([^']+)'/g;
  const matches = [...src.matchAll(re)];

  matches.forEach((m, i) => {
    const method = m[1].toUpperCase();
    const sub = m[2] === '/' ? '' : m[2];
    const fullPath = `/${mod}${sub}`;
    const handlerEnd = i + 1 < matches.length ? matches[i + 1].index : src.indexOf('return {', m.index);
    const handler = src.slice(m.index, handlerEnd > m.index ? handlerEnd : src.length);
    const id = `${method} ${fullPath}`;
    const comment = extractComment(src, m.index);

    // 路由层能看到的参数 + 顺着 service 挖出来的 body 字段
    const params = extractParams(handler, fullPath);
    if (method !== 'GET' && method !== 'DELETE') {
      const have = new Set(params.filter((p) => p.where === 'body').map((p) => p.key));
      for (const extra of extractServiceBodyParams(mod, handler)) {
        if (!have.has(extra.key)) {
          have.add(extra.key);
          params.push({ key: extra.key, where: 'body', kind: extra.kind });
        }
      }
    }

    capabilities.push({
      id,
      module: mod,
      moduleLabel: MODULE_LABELS[mod] ?? mod,
      label: LABELS[id] ?? comment.split(/[。；;]/)[0] ?? id,
      description: comment || LABELS[id] || id,
      method,
      path: fullPath,
      params: PARAM_OVERRIDES[id] ?? dedupeBodyKeys(params),
      // 写操作允许补一段 JSON 原文，覆盖复杂/嵌套参数
      allowJsonBody: method !== 'GET' && method !== 'DELETE',
      internal: mod === 'events' || mod === 'proxy',
    });
  });
}

const out = {
  generatedAt: new Date().toISOString(),
  total: capabilities.length,
  modules: [...new Set(capabilities.map((c) => c.module))].map((m) => ({
    id: m,
    label: MODULE_LABELS[m] ?? m,
    count: capabilities.filter((c) => c.module === m).length,
  })),
  capabilities,
};

fs.writeFileSync(
  path.join(root, 'src/capabilities.json'),
  JSON.stringify(out, null, 2) + '\n',
  'utf8',
);

console.log(`生成 ${out.total} 个能力，模块：${out.modules.map((m) => `${m.label}(${m.count})`).join(' ')}`);
