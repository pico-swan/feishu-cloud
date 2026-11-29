/**
 * 通讯录扫描的公共逻辑（contacts 与 search 两个模块共用）。
 *
 * 飞书没有「一次拉全员」的接口，`contact/v3/users/find_by_department` 也没有 fetch_child，
 * 所以「全员列表」和「按姓名搜人」都只能：先取部门树，再部门 × 分页地拉直属成员去重。
 *
 * 两个实测坑（2026-11-19 live 验证）：
 *  - 部门列表的入参是 `parent_department_id`；写 `parent_id` 会被静默忽略，
 *    接口只回一个空名根部门。
 *  - 部门/用户详情的读取必须用 **应用身份**：user_access_token 下部门只回
 *    `{"open_department_id":"0"}`，用户详情只回 8 个基础字段（无 job_title/department_ids/status）。
 */

const MAX_DEPT_PAGES = 5;

/**
 * 拉部门列表。
 * @param {{asApp: Function, authed?: Function, parentId?: string, fetchChild?: boolean, maxPages?: number}} opts
 * @returns {Promise<{items: Array, truncated: boolean}>}
 */
export async function listDepartments({ asApp, authed, parentId = '0', fetchChild = false, maxPages = MAX_DEPT_PAGES } = {}) {
  const raw = [];
  let pageToken;
  let hasMore = true;
  let truncated = false;
  for (let page = 0; hasMore && page < maxPages; page++) {
    const path = '/open-apis/contact/v3/departments';
    const options = {
      query: {
        parent_department_id: parentId || '0',
        page_size: 50,
        department_id_type: 'open_department_id',
        user_id_type: 'open_id',
        ...(fetchChild ? { fetch_child: true } : {}),
        ...(pageToken ? { page_token: pageToken } : {}),
      },
    };
    let res;
    try {
      res = await asApp('GET', path, options);
    } catch (err) {
      if (err.code !== 40004 || !authed) throw err;
      return listDepartments({ asApp: authed, parentId, fetchChild, maxPages });
    }
    raw.push(...(res?.data?.items ?? []));
    pageToken = res?.data?.page_token ?? '';
    hasMore = Boolean(res?.data?.has_more) && Boolean(pageToken);
    if (hasMore && page === maxPages - 1) truncated = true;
  }
  const items = raw
    .map((d) => ({
      departmentId: d.open_department_id ?? d.department_id ?? '',
      name: d.name ?? '',
      parentId: d.parent_open_department_id ?? d.parent_department_id ?? '',
      memberCount: Number(d.member_count ?? 0) || 0,
      hasChild: Boolean(d.has_child ?? d.has_children),
      leaderId: d.leader_user_id ?? '',
    }))
    .filter((d) => d.departmentId);
  return { items, truncated };
}

/**
 * 遍历「根部门 + 子部门」的直属成员。
 * @param {{authed: Function, asApp: Function, maxDepartments?: number,
 *          maxPagesPerDept?: number, log?: object}} deps
 * @returns {Promise<{users: Array, truncated: boolean, scanned: number}>}
 */
export async function scanMembers({
  authed,
  asApp,
  maxDepartments = 30,
  maxPagesPerDept = 2,
  log,
} = {}) {
  const depts = await listDepartments({ asApp, authed, parentId: '0', fetchChild: true });
  const ids = [...new Set(['0', ...depts.items.map((d) => d.departmentId)].filter(Boolean))];
  const targets = ids.slice(0, maxDepartments);
  const truncated = depts.truncated || ids.length > targets.length;

  const seen = new Set();
  const users = [];
  for (const departmentId of targets) {
    let pageToken;
    for (let page = 0; page < maxPagesPerDept; page++) {
      const res = await authed('GET', '/open-apis/contact/v3/users/find_by_department', {
        query: {
          department_id: departmentId,
          page_size: 50,
          user_id_type: 'open_id',
          department_id_type: 'open_department_id',
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      });
      for (const u of res?.data?.items ?? []) {
        const id = u.open_id ?? u.user_id ?? '';
        if (!id || seen.has(id)) continue;
        seen.add(id);
        users.push(u);
      }
      pageToken = res?.data?.page_token ?? '';
      if (!res?.data?.has_more || !pageToken) break;
    }
  }
  if (truncated) log?.warn?.(`通讯录只扫了 ${targets.length}/${ids.length} 个部门`);
  return { users, truncated, scanned: targets.length };
}
