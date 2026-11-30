import { createLogger } from '../../lib/logger.js';
import { feishuRequest } from '../../feishu/http.js';
import { listDepartments, scanMembers } from '../../lib/contact-scan.js';

const log = createLogger('contacts');

/**
 * 通讯录子系统。
 *
 * 飞书路径/方法已对照本地 SDK @larksuiteoapi/node-sdk（types/index.d.ts + lib/index.js）核实：
 *  - 用户详情 GET  /open-apis/contact/v3/users/:user_id?user_id_type=open_id
 *  - 批量查 id POST /open-apis/contact/v3/users/batch_get_id  （手机号/邮箱 -> open_id）
 *  - 批量详情 GET  /open-apis/contact/v3/users/batch?user_ids=...&user_id_type=open_id（open_id -> 详情）
 *  - 部门列表 GET  /open-apis/contact/v3/departments
 *  - 部门成员 GET  /open-apis/contact/v3/users/find_by_department
 *  - 用户组列表 GET /open-apis/contact/v3/group/simplelist
 *  - 用户组成员 GET /open-apis/contact/v3/group/:group_id/member/simplelist
 *  - 角色列表 GET  /open-apis/contact/v3/functional_roles
 *      （本地 SDK 只暴露 functionalRole 的 create/delete/update，list 路径未在 types 列出，
 *        按飞书公开 v3 约定兜底 GET，失败时返回空并标记 note）
 * 注：手机号/邮箱查人依赖 batch_get_id 返回的 user_id，再走 batch 拿详情。
 */

const MAX_PAGES = 5;
/** 遍历全员时最多扫多少个部门（每部门 1~2 次请求，防止通讯录很大时把中继拖死） */
const MAX_SCAN_DEPARTMENTS = 30;
const enc = (v) => encodeURIComponent(String(v ?? ''));

/** 通讯录权限敏感，list 类接口失败不要拖垮整页，降级为空并给出 note */
const ROLE_NOTE =
  '角色列表接口（contact/v3/functional_roles）本地 SDK 仅暴露 create/delete/update，list 按飞书公开约定兜底；' +
  '如租户未开通 functional_role 权限将返回空列表。';

const ROLE_NOTE_NO_LIST =
  '飞书 v3 只提供角色的创建 / 删除接口，没有「角色列表」接口（GET 同一路径返回 404），' +
  '所以这里不返回角色数据；角色成员可在飞书管理后台查看。';

export class ContactsService {
  constructor({ auth, cfg }) {
    this.auth = auth;
    this.cfg = cfg;
  }

  get isMock() {
    return this.cfg.mock || this.cfg.mockModules?.has('contacts');
  }

  async authed(session, method, path, { query, body } = {}) {
    const token = await this.auth.getFreshAccessToken(session);
    return feishuRequest(`${this.cfg.openBase}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}` },
      ...(query ? { query } : {}),
      ...(body !== undefined ? { body } : {}),
    });
  }

  /**
   * 应用身份请求。用户组、租户信息、管理员身份这几类接口都明确拒绝
   * user_access_token（99991668 user access token not support），只能走租户令牌。
   */
  async asApp(method, path, { query, body } = {}) {
    const token = await this.auth.getTenantAccessToken();
    return feishuRequest(`${this.cfg.openBase}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}` },
      ...(query ? { query } : {}),
      ...(body !== undefined ? { body } : {}),
    });
  }

  /**
   * GET /contacts/org —— 企业信息（中栏顶部的企业卡片）
   * 租户：GET /open-apis/tenant/v2/tenant/query
   * 我的身份：GET /open-apis/contact/v3/users/:open_id 的 is_tenant_manager
   * 两者任一失败都只降级，不影响通讯录主体。
   */
  async org(session) {
    if (this.isMock) return mockOrg();

    let tenant = {};
    try {
      // 租户接口不接受 user_access_token，只能走应用身份
      const token = await this.auth.getTenantAccessToken();
      const res = await feishuRequest(`${this.cfg.openBase}/open-apis/tenant/v2/tenant/query`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      });
      tenant = res?.data?.tenant ?? {};
    } catch (err) {
      log.debug(`租户信息读取失败，降级为默认名：${err?.message ?? err}`);
    }

    let isAdmin = false;
    if (session?.openId) {
      try {
        // is_tenant_manager 也只在应用身份下返回，user_access_token 拿不到
        const token = await this.auth.getTenantAccessToken();
        const res = await feishuRequest(
          `${this.cfg.openBase}/open-apis/contact/v3/users/${enc(session.openId)}?user_id_type=open_id`,
          { method: 'GET', headers: { Authorization: `Bearer ${token}` } },
        );
        isAdmin = Boolean(res?.data?.user?.is_tenant_manager);
      } catch (err) {
        log.debug(`读取我的管理员身份失败：${err?.message ?? err}`);
      }
    }

    const avatar = tenant.avatar ?? {};
    return {
      name: tenant.name ?? '',
      avatar: avatar.avatar_240 ?? avatar.avatar_72 ?? avatar.avatar_origin ?? '',
      displayId: tenant.display_id ?? '',
      tenantTag: tenant.tenant_tag ?? 0,
      isAdmin,
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /**
   * GET /contacts/members —— 全员列表。
   *
   * 原来只拉根部门直属成员，子部门的成员会整片漏掉（README 登记的落差）。
   * 现在先取全部部门（fetch_child=true 一次拿到整棵树），再逐个部门拉直属成员去重合并。
   * 部门数超过 [MAX_SCAN_DEPARTMENTS] 时停止并标记 truncated，不静默截断。
   */
  async members(session) {
    if (this.isMock) return mockFeed();
    const { items, truncated, scanned } = await this.crawlMembers(session);
    log.debug(`通讯录 ${items.length} 人（扫了 ${scanned} 个部门，truncated=${truncated}）`);
    return { items, truncated, scannedDepartments: scanned, fetchedAt: Date.now(), mock: false };
  }

  /**
   * 遍历「根部门 + 所有子部门」的直属成员，按 open_id 去重（实现见 lib/contact-scan.js，
   * 与 search 模块共用同一套扫描逻辑）。
   */
  async crawlMembers(session, { maxDepartments = MAX_SCAN_DEPARTMENTS, maxPagesPerDept = 2 } = {}) {
    const { users, truncated, scanned } = await scanMembers({
      authed: (method, path, opts) => this.authed(session, method, path, opts),
      asApp: (method, path, opts) => this.asApp(method, path, opts),
      maxDepartments,
      maxPagesPerDept,
      log,
    });
    const items = [];
    const seen = new Set();
    for (const u of users) {
      const row = normalizeUser(u);
      if (!row.id || seen.has(row.id)) continue;
      seen.add(row.id);
      items.push(row);
    }
    return { items, truncated, scanned };
  }

  /**
   * 按关键词搜人。
   *
   * 1) 先走飞书原生员工搜索 `POST /open-apis/directory/v1/employees/search`；
   * 2) 该接口在没开通「员工数据」权限的租户上会返回 `code:0` + 空列表（实测本租户就是），
   *    所以为空时回退「部门遍历 + 本地匹配」，并在 mode 里如实标注走了哪条路。
   */
  async search(session, keyword, { limit = 30 } = {}) {
    const q = String(keyword ?? '').trim();
    if (!q) return { items: [], mode: 'empty', note: '请输入姓名 / 手机号 / 邮箱', fetchedAt: Date.now(), mock: this.isMock };
    if (this.isMock) {
      const needle = q.toLowerCase();
      const items = mockFeed().items.filter((u) =>
        [u.name, u.enName, u.email, u.mobile].some((v) => String(v ?? '').toLowerCase().includes(needle)),
      );
      return { items, mode: 'mock', fetchedAt: Date.now(), mock: true };
    }

    let nativeError = '';
    try {
      const res = await this.asApp('POST', '/open-apis/directory/v1/employees/search', {
        query: { employee_id_type: 'open_id', department_id_type: 'open_department_id' },
        body: {
          query: q,
          page_request: { page_size: Math.min(20, limit) },
          required_fields: ['name', 'mobile', 'email', 'departments'],
        },
      });
      const employees = res?.data?.employees ?? [];
      if (employees.length) {
        return {
          items: employees.map(normalizeEmployee).filter((u) => u.id).slice(0, limit),
          mode: 'directory',
          note: '飞书原生员工搜索（directory/v1/employees/search）',
          fetchedAt: Date.now(),
          mock: false,
        };
      }
      nativeError = '原生搜索返回 0 条';
    } catch (err) {
      nativeError = err?.message ?? String(err);
      log.warn(`原生员工搜索失败，回退本地匹配：${nativeError}`);
    }

    const { items: all, truncated, scanned } = await this.crawlMembers(session);
    const needle = q.toLowerCase();
    const hit = all
      .filter((u) =>
        [u.name, u.enName, u.email, u.mobile, u.jobTitle]
          .some((v) => String(v ?? '').toLowerCase().includes(needle)),
      )
      .slice(0, limit);
    return {
      items: hit,
      mode: 'crawl',
      note:
        `原生员工搜索不可用（${nativeError}），已回退遍历 ${scanned} 个部门做本地匹配；` +
        '租户未开通「员工数据」权限时 directory 接口会返回空列表而不报错。',
      truncated: truncated && hit.length >= limit,
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /** GET /contacts/users/:openId —— 用户详情（含头像、名片字段） */
  async user(session, openId) {
    if (!openId) throw new Error('缺少 open_id');
    if (this.isMock) {
      return { user: mockDetail(openId), fetchedAt: Date.now(), mock: true };
    }
    const path = `/open-apis/contact/v3/users/${enc(openId)}`;
    const options = { query: { user_id_type: 'open_id', department_id_type: 'open_department_id' } };
    let res;
    try {
      res = await this.asApp('GET', path, options);
    } catch (err) {
      if (err.code !== 41050) throw err;
      res = await this.authed(session, 'GET', path, options);
    }
    return { user: normalizeDetail(res?.data?.user ?? {}), fetchedAt: Date.now(), mock: false };
  }

  /**
   * POST /contacts/users/batch —— 按 open_id / 手机号 / 邮箱批量查人
   * body { open_ids?, mobiles?, emails? }
   * open_ids 直接走 users/batch；手机号/邮箱先 batch_get_id 换 open_id。
   */
  async batchUsers(session, input = {}) {
    const openIds = toArray(input.open_ids ?? input.openIds);
    const mobiles = toArray(input.mobiles);
    const emails = toArray(input.emails);
    if (!openIds.length && !mobiles.length && !emails.length) {
      throw new Error('open_ids / mobiles / emails 至少传一项');
    }
    if (this.isMock) {
      return {
        items: mockBatch(openIds, mobiles, emails),
        resolvedFrom: { open_ids: openIds, mobiles, emails },
        fetchedAt: Date.now(),
        mock: true,
      };
    }

    // 手机号/邮箱 -> open_id
    const lookedUp = [...openIds];
    let unresolved = [];
    if (mobiles.length || emails.length) {
      const res = await this.authed(session, 'POST', '/open-apis/contact/v3/users/batch_get_id', {
        query: { user_id_type: 'open_id' },
        body: { mobiles, emails },
      });
      for (const row of res?.data?.user_id_list ?? []) {
        if (row.user_id) lookedUp.push(row.user_id);
      }
      unresolved = res?.data?.no_user_id_list ?? [];
    }
    const uniqueIds = [...new Set(lookedUp)].filter(Boolean);
    if (!uniqueIds.length) {
      return { items: [], unresolved, fetchedAt: Date.now(), mock: false };
    }

    const idsQuery = new URLSearchParams(uniqueIds.map(id => ['user_ids', id]));
    const detailRes = await this.authed(session, 'GET', `/open-apis/contact/v3/users/batch?${idsQuery}`, {
      query: { user_id_type: 'open_id', department_id_type: 'open_department_id' },
    });
    const items = (detailRes?.data?.items ?? []).map(normalizeUser).filter((u) => u.id);
    return { items, unresolved, fetchedAt: Date.now(), mock: false };
  }

  /**
   * GET /contacts/departments —— 部门列表。
   *
   * 飞书的入参是 `parent_department_id`；原来传的 `parent_id` 会被**静默忽略**，
   * 接口于是永远返回「只有一个空名根部门」的结果（本模块修掉的真 bug）。
   * `fetch_child=true` 可以一次把整棵子树拿回来（分页），给组织架构树用。
   */
  async departments(session, parentId = '0', { fetchChild = false } = {}) {
    if (this.isMock) {
      const all = mockDepartments();
      const items = fetchChild ? all : all.filter((d) => d.parentId === (parentId || '0'));
      return { items, truncated: false, fetchedAt: Date.now(), mock: true };
    }

    const { items, truncated } = await listDepartments({
      authed: (method, path, opts) => this.authed(session, method, path, opts),
      asApp: (method, path, opts) => this.asApp(method, path, opts),
      parentId,
      fetchChild,
      maxPages: MAX_PAGES,
    });
    return { items, truncated, fetchedAt: Date.now(), mock: false };
  }

  /**
   * GET /contacts/org-tree —— 组织架构（扁平部门数组 + 根部门信息 + 层级）。
   *
   * 端侧拿扁平数组自己拼树（部门数量级最多几十个，前端算 hasChild/depth 更省事）。
   * 根部门名字在飞书里可能为空（本租户就是空串），端侧用企业名兜底。
   */
  async orgTree(session) {
    if (this.isMock) {
      const all = mockDepartments();
      return {
        root: { departmentId: '0', name: '测试企业 - 1', memberCount: all.reduce((n, d) => n + d.memberCount, 0) },
        items: withDepth(all),
        truncated: false,
        fetchedAt: Date.now(),
        mock: true,
      };
    }

    const flat = await this.departments(session, '0', { fetchChild: true });
    let root = { departmentId: '0', name: '', memberCount: 0 };
    try {
      // 同样必须走应用身份，user token 只回 {"open_department_id":"0"}
      const res = await this.asApp('GET', '/open-apis/contact/v3/departments/0', {
        query: { department_id_type: 'department_id', user_id_type: 'open_id' },
      });
      const d = res?.data?.department ?? {};
      root = {
        departmentId: '0',
        name: d.name ?? '',
        memberCount: Number(d.member_count ?? 0) || 0,
      };
    } catch (err) {
      log.debug(`根部门详情读取失败，降级为默认名：${err?.message ?? err}`);
    }

    return {
      root,
      items: withDepth(flat.items),
      truncated: flat.truncated,
      fetchedAt: Date.now(),
      mock: false,
    };
  }


  /** GET /contacts/departments/:departmentId/users */
  async departmentUsers(session, departmentId, { pageToken = '' } = {}) {
    if (!departmentId) throw new Error('缺少 department_id');
    if (this.isMock) {
      return {
        departmentId,
        items: mockFeed().items,
        nextPageToken: '',
        truncated: false,
        fetchedAt: Date.now(),
        mock: true,
      };
    }
    const res = await this.authed(session, 'GET', '/open-apis/contact/v3/users/find_by_department', {
      query: {
        department_id: departmentId,
        page_size: 50,
        user_id_type: 'open_id',
        department_id_type: 'open_department_id',
        ...(pageToken ? { page_token: pageToken } : {}),
      },
    });
    const items = (res?.data?.items ?? []).map(normalizeUser).filter((u) => u.id);
    const nextPageToken = res?.data?.page_token ?? '';
    return {
      departmentId,
      items,
      nextPageToken,
      truncated: Boolean(res?.data?.has_more) && Boolean(nextPageToken),
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /** GET /contacts/groups —— 用户组列表 */
  async groups(session) {
    if (this.isMock) {
      return { items: mockGroups(), truncated: false, fetchedAt: Date.now(), mock: true };
    }
    const res = await this.asApp('GET', '/open-apis/contact/v3/group/simplelist', {
      query: { page_size: 50, group_id_type: 'open_group_id' },
    });
    const items = (res?.data?.grouplist ?? res?.data?.group_list ?? res?.data?.items ?? []).map((g) => ({
      groupId: g.open_group_id ?? g.group_id ?? g.id ?? '',
      name: g.name ?? '',
      memberCount: Number(g.member_count ?? g.member_user_count ?? 0) || 0,
    }));
    return { items, truncated: Boolean(res?.data?.has_more), fetchedAt: Date.now(), mock: false };
  }

  /** GET /contacts/groups/:groupId/users */
  async groupUsers(session, groupId, { pageToken = '' } = {}) {
    if (!groupId) throw new Error('缺少 group_id');
    if (this.isMock) {
      return {
        groupId,
        items: mockFeed().items.slice(0, 3),
        nextPageToken: '',
        truncated: false,
        fetchedAt: Date.now(),
        mock: true,
      };
    }
    const res = await this.asApp(
      'GET',
      `/open-apis/contact/v3/group/${enc(groupId)}/member/simplelist`,
      {
        query: {
          page_size: 50,
          member_id_type: 'open_id',
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      },
    );
    const items = (res?.data?.memberlist ?? res?.data?.items ?? res?.data?.member_list ?? []).map((m) => ({
      openId: m.open_id ?? m.member_id ?? '',
      name: m.name ?? '',
    }));
    const nextPageToken = res?.data?.page_token ?? '';
    return {
      groupId,
      items,
      nextPageToken,
      truncated: Boolean(res?.data?.has_more) && Boolean(nextPageToken),
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /**
   * POST /contacts/users —— 添加企业成员。
   *
   * 用飞书新版人事（directory）接口 `POST /open-apis/directory/v1/employees`
   * ——注意路径没有 `/create` 后缀（写成 /create 会 404 page not found）。
   * 该接口只对自建应用开放，创建后飞书会给手机号 / 邮箱发加入邀请，被邀请人同意后才进企业，
   * 这点在返回里如实写明，端侧不要伪造成「已加入」。
   */
  async createUser(session, input = {}) {
    const name = String(input.name ?? '').trim();
    const mobile = String(input.mobile ?? '').trim();
    const email = String(input.email ?? '').trim();
    const departmentId = String(input.department_id ?? input.departmentId ?? '0').trim() || '0';
    const jobTitle = String(input.job_title ?? input.jobTitle ?? '').trim();

    if (!name) throw new Error('请填写成员姓名');
    if (!mobile && !email) throw new Error('手机号与邮箱至少填一个（飞书靠它发加入邀请）');

    if (this.isMock) {
      return {
        ok: true,
        employeeId: `mk-emp-${Date.now()}`,
        name,
        mobile,
        email,
        departmentId,
        inviteNote: '（mock）飞书会向该手机号/邮箱发送加入邀请',
        fetchedAt: Date.now(),
        mock: true,
      };
    }

    const body = {
      employee: {
        name: { name: { default_value: name } },
        ...(mobile ? { mobile } : {}),
        ...(email ? { email } : {}),
        ...(jobTitle ? { job_title: jobTitle } : {}),
        ...(departmentId
          ? { employee_order_in_departments: [{ department_id: departmentId, is_main_department: true }] }
          : {}),
      },
    };
    const res = await this.asApp('POST', '/open-apis/directory/v1/employees', {
      query: { employee_id_type: 'open_id', department_id_type: 'open_department_id' },
      body,
    });
    const emp = res?.data?.employee ?? {};
    return {
      ok: true,
      employeeId: emp.base_info?.employee_id ?? emp.employee_id ?? '',
      name,
      mobile,
      email,
      departmentId,
      inviteNote: '飞书已向该手机号/邮箱发送加入邀请，被邀请人同意后才会出现在通讯录里',
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /** GET /contacts/roles —— 角色列表 */
  async roles(session) {
    if (this.isMock) {
      return { items: mockRoles(), available: true, note: ROLE_NOTE, fetchedAt: Date.now(), mock: true };
    }
    // 实测：contact/v3/functional_roles 只有 POST（创建）和 DELETE（删除），没有 list，
    // GET 会直接返回 404 的纯文本（不是 JSON）。不去瞎打这个路径，直接如实说明。
    return {
      items: [],
      available: false,
      note: ROLE_NOTE_NO_LIST,
      fetchedAt: Date.now(),
      mock: false,
    };
  }
}

/* --------------------------------- helpers --------------------------------- */

function toArray(v) {
  if (v == null) return [];
  return (Array.isArray(v) ? v : [v]).map(String).filter(Boolean);
}

/** 飞书时间字段偶尔是字符串秒，统一转毫秒（解析不出来就返回 0，不抛） */
function toMs(v) {
  if (v == null || v === '') return 0;
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
  const s = String(v).trim();
  if (!s) return 0;
  if (/^\d+$/.test(s)) return Number(s) < 1e12 ? Number(s) * 1000 : Number(s);
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : 0;
}

function avatarOf(u) {
  const a = u.avatar ?? {};
  return a.avatar_240 ?? a.avatar_72 ?? a.avatar_origin ?? '';
}

/**
 * 给扁平部门数组补 depth（按 parentId 链算，父部门缺数据时按 0 处理）。
 * hasChild 用「有没有部门把我当 parent」推导，比接口偶尔缺失的 has_child 可靠。
 */
function withDepth(items) {
  const byId = new Map(items.map((d) => [d.departmentId, d]));
  const parents = new Set(items.map((d) => d.parentId).filter(Boolean));
  const depthOf = (d, guard = 0) => {
    if (!d.parentId || guard > 20) return 0;
    const parent = byId.get(d.parentId);
    if (!parent) return 0;
    return 1 + depthOf(parent, guard + 1);
  };
  return items.map((d) => ({
    ...d,
    hasChild: parents.has(d.departmentId),
    depth: depthOf(d),
  }));
}

/** directory/v1/employees/search 的返回结构 → 与 Member 对齐 */
function normalizeEmployee(e) {
  const base = e?.base_info ?? {};
  const nameObj = base?.name ?? {};
  const name =
    nameObj.name?.default_value ??
    [nameObj.last_name?.default_value, nameObj.first_name?.default_value].filter(Boolean).join('') ??
    '';
  const departments = base?.departments ?? e?.departments ?? [];
  return {
    id: base.employee_id ?? e?.employee_id ?? '',
    name: String(name || '').trim() || '（未命名）',
    enName: '',
    jobTitle: '',
    email: base.email ?? base.enterprise_email ?? '',
    mobile: base.mobile ?? '',
    avatar: '',
    activated: true,
    resigned: false,
    departmentIds: departments.map((d) => d.department_id).filter(Boolean),
  };
}

function normalizeUser(u) {
  return {
    id: u.open_id ?? u.user_id ?? '',
    name: (u.name ?? '').trim() || (u.en_name ?? '').trim() || '（未命名）',
    enName: u.en_name ?? '',
    jobTitle: u.job_title ?? '',
    email: u.email ?? u.enterprise_email ?? '',
    mobile: u.mobile ?? '',
    avatar: avatarOf(u),
    activated: u.status?.is_activated !== false,
    resigned: Boolean(u.status?.is_resigned),
  };
}

/** 用户详情：保留 members 的字段，另加名片相关（头像大图、直属上级、部门、工号等） */
function normalizeDetail(u) {
  const status = u.status ?? {};
  const st = String(status.is_resigned ?? '').toLowerCase();
  return {
    ...normalizeUser(u),
    unionId: u.union_id ?? '',
    nickname: u.nickname ?? '',
    avatarLarge: u.avatar?.avatar_640 ?? u.avatar?.avatar_origin ?? '',
    departments: u.department_ids ?? [],
    leaderOpenIds: u.leader_user_id ? [u.leader_user_id] : [],
    employeeNo: u.employee_no ?? '',
    jobTitle: u.job_title ?? '',
    workCity: u.city ?? u.work_city ?? '',
    workStation: u.work_station ?? '',
    joinTime: toMs(u.join_time) || 0,
    // 飞书把 employee_type 当数字返回（实测 1），端侧模型是字符串，
    // 直接透传会让 kotlinx.serialization 报 "Expected quotation mark" 整条详情解析失败
    employeeType: u.employee_type == null ? '' : String(u.employee_type),
    description: u.description ?? '',
    isAdmin: Boolean(u.is_tenant_manager),
    // 应用身份查详情时 status 才完整；resigned 用 is_resigned/is_exited 兜底，
    // 避免 normalizeUser 拿不到 status 时把离职成员显示成「在职」
    resigned: Boolean(status.is_resigned ?? status.is_exited ?? st === 'resigned'),
    activated: status.is_activated !== false,
    status,
    raw: u,
  };
}

/* --------------------------------- mock --------------------------------- */

function mockOrg() {
  return { name: '测试企业 - 1', avatar: '', displayId: 'FT0001', tenantTag: 0, isAdmin: true, fetchedAt: Date.now(), mock: true };
}

function mockFeed() {
  const items = [
    { id: 'mk-u1', name: '张瑾', enName: 'Zhang Jin', jobTitle: 'CEO', email: 'zhangjin@example.com', mobile: '138****0001' },
    { id: 'mk-u2', name: '李娜', enName: 'Li Na', jobTitle: '产品负责人', email: 'lina@example.com', mobile: '138****0002' },
    { id: 'mk-u3', name: '王磊', enName: 'Wang Lei', jobTitle: '研发负责人', email: 'wanglei@example.com', mobile: '138****0003' },
    { id: 'mk-u4', name: '陈曦', enName: 'Chen Xi', jobTitle: '财务', email: 'chenxi@example.com', mobile: '138****0004' },
  ].map((u) => ({ ...u, avatar: '', activated: true, resigned: false }));
  return { items, truncated: false, fetchedAt: Date.now(), mock: true };
}

function mockDetail(openId) {
  const base = mockFeed().items[0];
  return {
    ...base,
    id: openId || base.id,
    unionId: 'mk-union-1',
    nickname: '老张',
    avatarLarge: '',
    departments: ['od-0'],
    leaderOpenIds: [],
    employeeNo: 'E001',
    workCity: '深圳',
    mobileVisible: true,
    status: { is_activated: true, is_resigned: false },
    raw: {},
  };
}

function mockBatch(openIds, mobiles, emails) {
  const all = mockFeed().items;
  const hit = new Set([...openIds, ...mobiles, ...emails]);
  return all.filter((u) => hit.has(u.id) || hit.has(u.mobile) || hit.has(u.email));
}

function mockDepartments() {
  return [
    { departmentId: '0', name: '总公司', parentId: '', memberCount: 4, hasChild: true },
    { departmentId: 'od-1', name: '产品部', parentId: '0', memberCount: 2, hasChild: false },
    { departmentId: 'od-2', name: '研发部', parentId: '0', memberCount: 2, hasChild: false },
  ];
}

function mockGroups() {
  return [
    { groupId: 'og-1', name: '管理层', memberCount: 4 },
    { groupId: 'og-2', name: '项目组', memberCount: 8 },
  ];
}

function mockRoles() {
  return [
    { roleId: 'role-1', name: '审批管理员', memberCount: 2 },
    { roleId: 'role-2', name: '通讯录管理员', memberCount: 1 },
  ];
}
