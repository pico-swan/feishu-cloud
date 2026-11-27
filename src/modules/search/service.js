import { createLogger } from '../../lib/logger.js';
import { feishuRequest } from '../../feishu/http.js';
import { scanMembers } from '../../lib/contact-scan.js';

const log = createLogger('search');

/**
 * 聚合搜索：按类别分别调用飞书**原生全文检索接口**，通讯录因无开放搜索接口走列表过滤。
 *
 * 实测路径（2026-11-19，真实租户 live session 逐个验证通过）：
 *  - 消息   POST /open-apis/im/v1/messages/search        body {query} query {page_size, page_token}
 *  - 文档   POST /open-apis/search/v2/doc_wiki/search    body {query, doc_filter:{}, page_size<=20}
 *           → data.res_units[]（entity_type=DOC，result_meta.token/url，title/summary 带高亮标签）
 *  - 知识库 POST /open-apis/search/v2/doc_wiki/search    body {query, wiki_filter:{}, ...}
 *           → 同一接口的 WIKI 实体；doc_filter 与 wiki_filter 二选一必填
 *  - 文档兜底 POST /open-apis/suite/docs-api/search/object  body {search_key, count<=50, offset}
 *           → data.docs_entities[]（docs_token/docs_type/title），doc_wiki 失败时回退
 *  - 通讯录 GET  /open-apis/contact/v3/users/find_by_department（确实没有按姓名搜索的开放接口）
 *  - 待办   POST /open-apis/task/v2/tasks/search          body {query} query {page_size, page_token}
 *           → data.items[]（display_info 带 <h>/<b> 高亮，meta_data.app_link 可跳客户端）
 *  - 日程   POST /open-apis/calendar/v4/calendars/:calendar_id/events/search  body {query}
 *           → data.items[]（summary/start_time.timestamp 秒级/app_link）；calendar_id 取
 *             POST /open-apis/calendar/v4/calendars/primary 的主日历
 *  - 审批   POST /open-apis/approval/v4/tasks/search      body {user_id=open_id, page_size}
 *           → data.task_list[]。**只认 tenant_access_token**（user 报 99991668），
 *             `user_id` 必须传 open_id（传 user_id 报 99992351）；接口本身没有文本检索参数，
 *             关键词在本地过滤（审批名 / 流水号 / 实例标题），来源标 recent_filter 不冒充全文
 *  - 群聊   POST /open-apis/im/v2/chats/search            body {query} query {page_size}
 *           → data.items[]（meta_data.chat_id/name，display_info 的第二行是命中的成员名）
 *             `im/v1/chats/search` 在本租户 404，只有 v2
 *
 * 视频会议 `vc/v1/meetings/search` 需要 user scope `vc:meeting.search:read`，本应用未开通
 * （实测 99991679），所以**不建会议类型**——不做必然报错的空壳标签。
 *
 * 注意：本模块用裸 HTTP feishuRequest，不依赖 node-sdk 是否收录某个路径——早期注释里
 * 「SDK 未收录 /open-apis/suite/* 所以降级」的理由不成立，已改为真调用。
 *
 * 飞书没有跨消息/文档/知识库/通讯录的单一统一搜索接口，因此这里仍是「按类别调原生接口后聚合」，
 * 但每类（除通讯录）都是真正的全文检索，能命中正文、带高亮摘要与文档 url。
 *
 * 结果统一形状：{ type, id, title, snippet, url, raw }。
 * 搜索结果通常只是摘要，端侧要做「首屏」应二次拉详情（能力地图已注明）。
 */

const DOC_WIKI_PAGE_SIZE = 20; // 实测 30 会 99992402 field validation failed
const ALL_TYPES = ['message', 'doc', 'wiki', 'contact', 'task', 'event', 'approval', 'chat'];

/** 审批任务状态：飞书返回小写英文枚举，列表里直接显示中文 */
const APPROVAL_STATUS = {
  pending: '待审批',
  approved: '已通过',
  rejected: '已拒绝',
  transferred: '已转交',
  done: '已完成',
};

/**
 * page_tokens 支持两种入参：JSON 字符串（URL 查询参数的真实形态）或对象（内部调用）。
 * 解析失败按「没有 token」处理，宁可从头搜也不要 500。
 */
function parsePageTokens(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') {
    return Object.fromEntries(
      Object.entries(raw).filter(([, v]) => typeof v === 'string' && v),
    );
  }
  try {
    const obj = JSON.parse(String(raw));
    return obj && typeof obj === 'object'
      ? Object.fromEntries(Object.entries(obj).filter(([, v]) => typeof v === 'string' && v))
      : {};
  } catch {
    return {};
  }
}

function parseTypes(raw) {
  if (!raw) return [...ALL_TYPES];
  const set = new Set(
    String(raw)
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  const picked = ALL_TYPES.filter((t) => set.has(t));
  return picked.length ? picked : [...ALL_TYPES];
}

/**
 * 高级筛选。
 *
 * 实测过的「哪些是接口级、哪些只能页内过滤」（2026-11-19，live 真调）：
 *  - 文档/知识库 `only_title`：**接口级真参数**（`doc_filter.only_title`，20 条 → 11 条），
 *    `wiki_filter.only_title` 也被接受（本租户标题命中 0 条，是内容分布不是参数错误）。
 *  - 消息 `from_ids` / `message_type` / `start_time`：接口**静默忽略**（传假 open_id 也是
 *    同样 6 条，start_time 无任何变化），所以发送人与时间只能在已拉取的这一页上本地过滤。
 *  - 待办 `completed` / `creator_ids`：传了也没变化（本租户 3 条都未完成、创建人都是自己，
 *    无法判断是否真生效），不依赖它，仍然本地过滤。
 *  - 文档 `doc_filter.doc_types` / `exclude_from_types`：无效（20 条不变），
 *    文档类型只能按 `result_meta.doc_types` 本地过滤。
 *
 * 因此：`only_title` 标 interface，其余标 page_local；任务/通讯录的返回体里**没有时间字段**，
 * 不参与时间筛选（不是被过滤掉，是不适用），在响应 filters 里如实列出 untimedTypes。
 */
const DOC_TYPE_LABELS = {
  DOCX: '文档',
  SHEET: '表格',
  BITABLE: '多维表格',
  MINDNOTE: '思维笔记',
  SLIDES: '幻灯片',
  FILE: '文件',
  FOLDER: '文件夹',
};

const UNTIMED_TYPES = ['task', 'contact'];

/** days / since / until -> { sinceMs, untilMs }；非法值按「不设限」处理，不 500 */
function parseFilters({ days, since, until, sender, docType, titleOnly } = {}) {
  const num = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  // 支持 "7"（天）、"2026-11-01"、"2026-11-01T10:00:00Z"、毫秒时间戳
  const asMs = (v) => {
    const s = String(v ?? '').trim();
    if (!s) return 0;
    if (/^\d{1,6}$/.test(s)) return num(s) * 864e5;
    if (/^\d{10}$/.test(s)) return Number(s) * 1000;
    if (/^\d{13}$/.test(s)) return Number(s);
    const t = Date.parse(s);
    return Number.isFinite(t) ? t : 0;
  };
  const daysMs = num(days) ? num(days) * 864e5 : 0;
  const sinceMs = asMs(since) || (daysMs ? Date.now() - daysMs : 0);
  const untilMs = asMs(until);
  const type = String(docType ?? '').trim().toUpperCase();
  return {
    sinceMs,
    untilMs,
    days: num(days) || 0,
    sender: String(sender ?? '').trim(),
    docType: DOC_TYPE_LABELS[type] ? type : '',
    titleOnly: titleOnly === true || titleOnly === '1' || titleOnly === 'true',
    active: Boolean(sinceMs || untilMs || sender || docType || titleOnly),
  };
}

/**
 * 页内过滤：只作用于本次拉到的这一页，不回溯更早的页（飞书没有对应的服务端过滤参数）。
 * 没有 ts 的类型（任务/通讯录）原样保留，避免「筛了时间就什么都搜不到」的误导。
 */
function applyPageFilters(r, f) {
  if (!f.active || !r.items?.length) return r;
  let items = r.items;
  const before = items.length;

  if (f.docType) {
    // 只对云文档/知识库有意义：待办、消息的 raw 里没有 doc_types，若一并过滤会被全部筛掉
    if (r.type === 'doc' || r.type === 'wiki') {
      items = items.filter((i) => {
        const t = String(i.raw?.doc_types ?? '').toUpperCase();
        return t === f.docType;
      });
    }
  }
  if (f.sender) {
    // 发送人只对消息生效（群聊结果里的 owner_id 是群主，语义不同，不混用）
    if (r.type === 'message') {
      items = items.filter((i) => String(i.raw?.from_id ?? '') === f.sender);
    }
  }
  if (f.sinceMs || f.untilMs) {
    items = items.filter((i) => {
      if (i.ts == null) return true; // 该类型无时间字段：不参与，而不是被筛掉
      if (f.sinceMs && i.ts < f.sinceMs) return false;
      if (f.untilMs && i.ts > f.untilMs) return false;
      return true;
    });
  }

  return {
    ...r,
    items,
    filteredOut: before - items.length,
    // 本页被筛空但还有下一页时，端侧应当继续翻页而不是显示「没有结果」
    pageExhausted: items.length === 0 && Boolean(r.nextPageToken),
  };
}

/** 每类结果来源说明：透明告知端侧哪些是真全文检索、哪些是列表过滤 */
function buildSources(types) {
  const map = {
    message: {
      type: 'message',
      api: 'POST /open-apis/im/v1/messages/search',
      mode: 'native_search',
      note: '飞书消息原生搜索，命中正文，可分页。',
    },
    doc: {
      type: 'doc',
      api: 'POST /open-apis/search/v2/doc_wiki/search',
      mode: 'native_search',
      note: '全文检索（标题 + 正文），返回高亮摘要与文档 url；失败时回退 suite/docs-api/search/object。',
    },
    wiki: {
      type: 'wiki',
      api: 'POST /open-apis/search/v2/doc_wiki/search',
      mode: 'native_search',
      note: '用 wiki_filter 调同一全文检索接口取知识库实体；租户无 Wiki 内容时结果为 0，不是降级。',
    },
    contact: {
      type: 'contact',
      api: 'GET /open-apis/contact/v3/users/find_by_department',
      mode: 'list_filter',
      note:
        '飞书没有按姓名搜索人员的开放接口（directory/v1/employees/search 在本租户返回空），' +
        '改为遍历全公司部门（根 + 子部门）的直属成员后本地过滤，子部门成员不再漏搜。',
    },
    task: {
      type: 'task',
      api: 'POST /open-apis/task/v2/tasks/search',
      mode: 'native_search',
      note: '待办原生搜索，命中标题与描述；必须用户身份（应用身份搜个人待办为 0 条）。',
    },
    event: {
      type: 'event',
      api: 'POST /open-apis/calendar/v4/calendars/:calendar_id/events/search',
      mode: 'native_search',
      note: '日程原生搜索，只搜主日历（calendar_id 来自 calendars/primary），命中标题/描述/参与人。',
    },
    approval: {
      type: 'approval',
      api: 'POST /open-apis/approval/v4/tasks/search',
      mode: 'recent_filter',
      note:
        '审批任务没有文本检索参数（只按 user_id/approval_code/实例/时间过滤），' +
        '这里拉我经手的审批任务后本地按审批名/流水号/实例标题过滤，取最近 50 条。',
    },
    chat: {
      type: 'chat',
      api: 'POST /open-apis/im/v2/chats/search',
      mode: 'native_search',
      note: '群聊搜索，命中群名与群成员名（display_info 第二行是命中的成员）；im/v1 版本在本租户 404。',
    },
  };
  return {
    suiteUnifiedSearch: {
      available: false,
      reason:
        '飞书未提供跨消息/文档/知识库/通讯录/待办/日程/审批/群聊的单一统一搜索接口；' +
        '本模块按类别分别调用各类原生检索接口后聚合，通讯录走列表过滤、审批走最近任务本地过滤。',
    },
    perType: types.map((t) => map[t]),
    filters: {
      // 端侧据此决定「筛选」面板里显示哪些项、以及怎么解释筛选后的空结果
      interfaceLevel: ['titleOnly'],
      pageLocal: ['since', 'until', 'days', 'sender', 'docType'],
      untimedTypes: UNTIMED_TYPES,
      timedTypes: ['message', 'doc', 'wiki', 'event', 'approval', 'chat'],
      docTypes: DOC_TYPE_LABELS,
      note:
        '只有 titleOnly 是飞书接口级参数（doc_filter/wiki_filter.only_title，实测生效）；' +
        '时间范围/发送人/文档类型在已拉取的这一页上本地过滤——消息搜索接口会静默忽略 ' +
        'from_ids/start_time，文档搜索忽略 doc_types。所以筛选后再翻页仍能翻到更多命中。',
    },
    detailHint: '搜索结果为摘要，展示详情请二次调用对应详情接口；不适合做首屏全量渲染。',
  };
}

export class SearchService {
  constructor({ auth, cfg }) {
    this.auth = auth;
    this.cfg = cfg;
  }

  get isMock() {
    return this.cfg.mock || this.cfg.mockModules?.has('search');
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

  /** 应用身份请求：部门列表在 user token 下只回 id（无 name/member_count） */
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
   * GET /search?q=&types=...&page_token=&page_tokens={"message":"..."}
   *
   * 聚合各类型命中；byType 为本次各类型条数，sources 说明数据来源与降级。
   *
   * `page_tokens` 是「按类型分别翻页」的入口：飞书每类的 page_token 互不通用，
   * 一个 token 喂给所有类型只会翻错页。端侧把上次返回的 perTypeNext 原样回传，
   * 只对还有下一页的类型继续翻。旧的单值 page_token 仍兼容（所有类型共用，仅做兜底）。
   */
  async search(
    session,
    { q = '', types: rawTypes, pageToken = '', pageTokens, ...rawFilters } = {},
  ) {
    const keyword = String(q ?? '').trim();
    if (!keyword) throw new Error('缺少搜索关键词 q');
    const types = parseTypes(rawTypes);
    const tokenMap = parsePageTokens(pageTokens);
    const filters = parseFilters(rawFilters);

    if (this.isMock) return mockSearch(keyword, types, tokenMap, pageToken, filters);

    const results = await Promise.all(
      types.map((type) => {
        const token = tokenMap[type] ?? pageToken;
        return this.searchOne(session, type, keyword, token, filters).catch((err) => {
          log.debug(`搜索 ${type} 失败，按空结果降级：${err?.message ?? err}`);
          return { type, items: [], nextPageToken: '', error: err?.message ?? String(err) };
        });
      }),
    );

    const filtered = results.map((r) => applyPageFilters(r, filters));
    const byType = {};
    const allItems = [];
    for (const r of filtered) {
      byType[r.type] = r.items.length;
      allItems.push(...r.items);
    }

    const perTypeNext = Object.fromEntries(filtered.map((r) => [r.type, r.nextPageToken ?? '']));
    return {
      q: keyword,
      types,
      items: allItems,
      byType,
      nextPageToken: '',
      truncated: Object.values(perTypeNext).some(Boolean),
      perTypeNext,
      // 本页被筛掉的条数：端侧可用它提示「筛选只作用于已拉取的这一页」
      filteredOut: filtered.reduce((sum, r) => sum + (r.filteredOut ?? 0), 0),
      // 某个类型本页被筛空但还有下一页 → 端侧应自动继续翻页
      pageExhausted: filtered.some((r) => r.pageExhausted),
      filters: {
        applied: {
          days: filters.days,
          since: filters.sinceMs ? new Date(filters.sinceMs).toISOString() : '',
          until: filters.untilMs ? new Date(filters.untilMs).toISOString() : '',
          sender: filters.sender,
          docType: filters.docType,
          titleOnly: filters.titleOnly,
        },
        active: filters.active,
        untimedTypes: UNTIMED_TYPES,
      },
      errors: Object.fromEntries(
        filtered.filter((r) => r.error).map((r) => [r.type, r.error]),
      ),
      sources: buildSources(types),
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /** 单类型搜索分派；filters 只用于 titleOnly 这类真·接口参数，其余在 search() 里页内过滤 */
  async searchOne(session, type, keyword, pageToken, filters) {
    if (type === 'message') return this.searchMessages(session, keyword, pageToken);
    if (type === 'doc') return this.searchDocs(session, keyword, pageToken, filters);
    if (type === 'wiki') return this.searchWiki(session, keyword, pageToken, filters);
    if (type === 'contact') return this.searchContacts(session, keyword);
    if (type === 'task') return this.searchTasks(session, keyword, pageToken);
    if (type === 'event') return this.searchEvents(session, keyword, pageToken);
    if (type === 'approval') return this.searchApprovals(session, keyword, pageToken);
    if (type === 'chat') return this.searchChats(session, keyword, pageToken);
    return { type, items: [], nextPageToken: '' };
  }

  /** 消息：原生搜索接口 */
  async searchMessages(session, keyword, pageToken) {
    const res = await this.authed(session, 'POST', '/open-apis/im/v1/messages/search', {
      query: {
        page_size: 20,
        ...(pageToken ? { page_token: pageToken } : {}),
      },
      body: { query: keyword },
    });
    // 实测：/im/v1/messages/search 返回的不是消息对象，而是
    //   { display_info: "群名\n发送者: 正文(带 <h> 高亮)", id, meta_data: { chat_id, message_id, create_time, ... } }
    // 旧代码按 body.content 解析，结果永远是空字符串（列表里只显示「[消息]」）。
    const items = (res?.data?.items ?? []).map((m) => {
      const meta = m.meta_data ?? {};
      // 第一行是会话名，第二行才是「发送者: 正文」。原来整段压成一行，
      // 列表里看起来就是「审批 审批: ... 待处理 小张 测试企业 - 1」这种糊在一起的串。
      const lines = String(m.display_info ?? '').split('\n').filter((s) => s.trim());
      const chatName = cleanDisplayInfo(lines[0] ?? '');
      const body = cleanDisplayInfo(lines.slice(1).join(' '));
      const display = body || chatName;
      // create_time 实测是 ISO 字符串（"2026-11-19T03:29:30Z"），不是毫秒
      const ts = meta.create_time ? Date.parse(meta.create_time) : NaN;
      return {
        type: 'message',
        id: m.id ?? meta.message_id ?? '',
        title: (display || '[消息]').slice(0, 120),
        snippet: [
          chatName && body ? `会话 ${chatName}` : '',
          meta.create_time ? `时间 ${formatCnTime(ts)}` : '',
          meta.is_p2p_chat === false ? '群聊' : '单聊',
        ].filter(Boolean).join(' · '),
        url: m.url ?? '',
        // 页内时间/发送人筛选用；from_id 是发送者 open_id
        ts: Number.isFinite(ts) ? ts : null,
        // chat_id 放顶层，端侧 SearchItem.chatIdOrNull() 才能跳回会话
        raw: { ...meta, chat_id: meta.chat_id ?? '', display_info: display },
      };
    });
    const nextPageToken = res?.data?.page_token ?? '';
    return {
      type: 'message',
      items,
      nextPageToken,
      truncated: Boolean(res?.data?.has_more) && Boolean(nextPageToken),
    };
  }

  /**
   * 文档全文检索：优先 /search/v2/doc_wiki/search（命中正文、带高亮摘要与 url），
   * 失败回退 /suite/docs-api/search/object（标题检索）。两条都是真实飞书 API。
   */
  async searchDocs(session, keyword, pageToken, filters) {
    try {
      return await this.searchByDocWiki(session, keyword, pageToken, 'doc_filter', 'doc', filters);
    } catch (err) {
      log.debug(`doc_wiki 全文检索失败，回退 suite 文档搜索：${err?.message ?? err}`);
      return this.searchDocsBySuite(session, keyword, pageToken);
    }
  }

  /** 知识库：同一全文检索接口的 wiki_filter 分支 */
  async searchWiki(session, keyword, pageToken, filters) {
    return this.searchByDocWiki(session, keyword, pageToken, 'wiki_filter', 'wiki', filters);
  }

  /**
   * /search/v2/doc_wiki/search 公共调用。
   * - doc_filter / wiki_filter 二选一必填，空对象表示不过滤
   * - page_size 上限 20（实测 30 会 99992402）
   * - page_token 是接口回传的 JSON 字符串，原样透传，不能解析后重组
   */
  async searchByDocWiki(session, keyword, pageToken, filterKey, resultType, filters) {
    const body = {
      query: String(keyword).slice(0, 50),
      // only_title 是这里唯一被飞书真正支持的筛选参数（实测 20 条 → 11 条）
      [filterKey]: filters?.titleOnly ? { only_title: true } : {},
      page_size: DOC_WIKI_PAGE_SIZE,
      ...(pageToken ? { page_token: pageToken } : {}),
    };
    const res = await this.authed(session, 'POST', '/open-apis/search/v2/doc_wiki/search', { body });
    const data = res?.data ?? {};
    const items = (data.res_units ?? []).map((u) => {
      const meta = u.result_meta ?? {};
      const title = cleanHighlight(u.title_highlighted) || '（无标题）';
      const summary = cleanHighlight(u.summary_highlighted);
      const fallback = [
        meta.doc_types ? `类型：${DOC_TYPE_LABELS[meta.doc_types] ?? meta.doc_types}` : '',
        meta.owner_name ? `所有者 ${meta.owner_name}` : '',
      ].filter(Boolean).join(' · ');
      return {
        type: resultType,
        id: meta.token ?? '',
        title: title.slice(0, 120),
        snippet: (summary || fallback || u.entity_type || '').slice(0, 200),
        url: meta.url ?? '',
        // create_time/update_time 实测是**秒级** unix
        ts: meta.update_time ? Number(meta.update_time) * 1000 : null,
        raw: { ...meta, entity_type: u.entity_type ?? '' },
      };
    });
    const nextPageToken = data.has_more ? String(data.page_token ?? '') : '';
    return {
      type: resultType,
      items,
      nextPageToken,
      truncated: Boolean(nextPageToken),
    };
  }

  /** 文档兜底：/suite/docs-api/search/object，offset 编码进 pageToken（offset + count < 200） */
  async searchDocsBySuite(session, keyword, pageToken) {
    const count = 20;
    const offset = Math.max(0, Math.min(180, Number(pageToken) || 0));
    const res = await this.authed(session, 'POST', '/open-apis/suite/docs-api/search/object', {
      body: {
        search_key: keyword,
        count,
        offset,
        docs_types: ['doc', 'sheet', 'slides', 'bitable', 'mindnote', 'file'],
      },
    });
    const data = res?.data ?? {};
    const items = (data.docs_entities ?? []).map((d) => ({
      type: 'doc',
      id: d.docs_token ?? '',
      title: d.title ?? '（无标题）',
      snippet: `类型：${d.docs_type ?? ''} · 标题检索`,
      url: '',
      raw: d,
    }));
    const nextOffset = offset + count;
    const nextPageToken = data.has_more && nextOffset + count < 200 ? String(nextOffset) : '';
    return { type: 'doc', items, nextPageToken, truncated: Boolean(nextPageToken) };
  }

  /**
   * 待办：原生搜索。用户身份才有个人待办（应用身份同关键词实测 0 条）。
   * 返回体与消息搜索同构：display_info（带 <h>/<b>）+ meta_data.app_link。
   */
  async searchTasks(session, keyword, pageToken) {
    const res = await this.authed(session, 'POST', '/open-apis/task/v2/tasks/search', {
      query: { page_size: 20, ...(pageToken ? { page_token: pageToken } : {}) },
      body: { query: keyword },
    });
    const items = (res?.data?.items ?? []).map((t) => {
      const meta = t.meta_data ?? {};
      const lines = String(t.display_info ?? '').split('\n');
      const title = cleanHighlight(lines[0]) || '（无标题待办）';
      // 第二行是飞书预格式化的 "Creator:xxx | Due Time:xxx"，压成一行做摘要
      const metaLine = cleanHighlight(lines.slice(1).join(' '));
      return {
        type: 'task',
        id: t.id ?? '',
        title: title.slice(0, 120),
        snippet: metaLine.slice(0, 200),
        url: meta.app_link ?? '',
        raw: { ...meta, guid: t.id ?? '', display_info: title },
      };
    });
    const nextPageToken = res?.data?.has_more ? String(res?.data?.page_token ?? '') : '';
    return { type: 'task', items, nextPageToken, truncated: Boolean(nextPageToken) };
  }

  /**
   * 日程：原生搜索，但**必须带 calendar_id**。先取主日历，再搜它的事件。
   * start_time/end_time 是 { timestamp: 秒字符串, timezone }，端侧按秒解析。
   */
  async searchEvents(session, keyword, pageToken) {
    const calendarId = await this.primaryCalendarId(session);
    if (!calendarId) return { type: 'event', items: [], nextPageToken: '' };

    const res = await this.authed(
      session,
      'POST',
      `/open-apis/calendar/v4/calendars/${encodeURIComponent(calendarId)}/events/search`,
      {
        query: { page_size: 20, ...(pageToken ? { page_token: pageToken } : {}) },
        body: { query: keyword },
      },
    );
    const items = (res?.data?.items ?? []).map((e) => {
      const startSec = Number(e.start_time?.timestamp ?? 0);
      const dateText = startSec ? formatCnTime(startSec * 1000) : '';
      return {
        type: 'event',
        id: e.event_id ?? '',
        title: (e.summary || '（无主题日程）').slice(0, 120),
        snippet: [
          dateText ? `时间 ${dateText}` : '',
          e.event_organizer?.display_name ? `组织者 ${e.event_organizer.display_name}` : '',
          e.description ? String(e.description).slice(0, 80) : '',
        ]
          .filter(Boolean)
          .join(' · '),
        url: e.app_link ?? '',
        ts: startSec ? startSec * 1000 : null,
        // start_time 秒值放顶层，端侧据此把日历跳到那一天
        raw: {
          event_id: e.event_id ?? '',
          calendar_id: calendarId,
          start_time: startSec,
          start_timezone: e.start_time?.timezone ?? '',
          status: e.status ?? '',
        },
      };
    });
    const nextPageToken = String(res?.data?.page_token ?? '');
    return { type: 'event', items, nextPageToken, truncated: Boolean(nextPageToken) };
  }

  /** 主日历 id：日程搜索的必填路径参数，取不到就按空结果返回（不编造） */
  async primaryCalendarId(session) {
    const res = await this.authed(session, 'POST', '/open-apis/calendar/v4/calendars/primary', {});
    return res?.data?.calendars?.[0]?.calendar?.calendar_id ?? '';
  }

  /**
   * 审批：**只认 tenant_access_token**（user 报 99991668），且 user_id 必须是 open_id。
   * 该接口没有文本检索参数，只能按我经手的任务拉最近 50 条后本地过滤。
   */
  async searchApprovals(session, keyword, pageToken) {
    const openId = session?.openId ?? '';
    if (!openId) return { type: 'approval', items: [], nextPageToken: '' };

    const res = await this.asApp('POST', '/open-apis/approval/v4/tasks/search', {
      body: {
        user_id: openId,
        page_size: 50,
        ...(pageToken ? { page_token: pageToken } : {}),
      },
    });
    const needle = keyword.toLowerCase();
    const items = (res?.data?.task_list ?? [])
      .map((t) => {
        const approvalName = t.approval?.name || '审批';
        const serial = t.instance?.serial_id ?? '';
        const instanceTitle = t.instance?.title ?? '';
        const status = APPROVAL_STATUS[t.task?.status] ?? t.task?.status ?? '';
        return {
          type: 'approval',
          id: t.instance?.code ?? '',
          title: `${approvalName}${instanceTitle ? ` · ${instanceTitle}` : ''}`.slice(0, 120),
          snippet: [
            status,
            serial ? `流水号 ${serial}` : '',
            t.group?.name ?? '',
            t.task?.start_time && t.task.start_time !== '0'
              ? `时间 ${formatCnTime(Number(t.task.start_time))}`
              : '',
          ]
            .filter(Boolean)
            .join(' · '),
          url: t.instance?.link?.pc_link ?? '',
          // 审批任务的 start_time 实测是毫秒时间戳字符串（'0' 表示没有）
          ts: Number(t.task?.start_time) > 0 ? Number(t.task.start_time) : null,
          raw: {
            instance_code: t.instance?.code ?? '',
            approval_code: t.approval?.code ?? '',
            task_id: t.task?.task_id ?? '',
            status: t.task?.status ?? '',
            serial_id: serial,
          },
        };
      })
      .filter((x) =>
        [x.title, x.snippet].some((v) => String(v).toLowerCase().includes(needle)),
      );
    const nextPageToken = res?.data?.has_more ? String(res?.data?.page_token ?? '') : '';
    return { type: 'approval', items, nextPageToken, truncated: Boolean(nextPageToken) };
  }

  /**
   * 群聊：im/v2 的 chats/search（im/v1 在本租户 404）。
   * display_info 第一行是群名、第二行是命中的成员，标题取 meta_data.name 更稳。
   */
  async searchChats(session, keyword, pageToken) {
    const res = await this.authed(session, 'POST', '/open-apis/im/v2/chats/search', {
      query: { page_size: 20, ...(pageToken ? { page_token: pageToken } : {}) },
      body: { query: keyword },
    });
    const items = (res?.data?.items ?? []).map((c) => {
      const meta = c.meta_data ?? {};
      const display = String(c.display_info ?? '').split('\n');
      const name = meta.name || cleanDisplayInfo(display[0]) || '（未命名群）';
      const includes = cleanDisplayInfo(display.slice(1).join(' '));
      return {
        type: 'chat',
        id: meta.chat_id || c.id || '',
        title: name.slice(0, 120),
        snippet: [
          meta.chat_mode === 'P2P' ? '单聊' : '群聊',
          includes,
          meta.description ? String(meta.description).slice(0, 60) : '',
        ]
          .filter(Boolean)
          .join(' · '),
        url: '',
        ts: meta.create_time ? Date.parse(meta.create_time) || null : null,
        // chat_id 放顶层，端侧才能直接跳回会话
        raw: { ...meta, chat_id: meta.chat_id ?? '', display_info: cleanDisplayInfo(c.display_info) },
      };
    });
    // 该接口不返回 page_token（实测只有 has_more/items），所以只能给一页
    return { type: 'chat', items, nextPageToken: '' };
  }

  /**
   * 通讯录：遍历全公司（根部门 + 子部门）成员，按姓名/邮箱/手机号本地过滤。
   *
   * 原来只拉根部门直属成员，子部门的人整片搜不到（README 登记的落差）。
   * directory/v1/employees/search 在本租户实测返回 code:0 + 空列表（未开通「员工数据」），
   * 所以这里仍以扫描 + 本地匹配为准，扫描逻辑与 contacts 模块共用 lib/contact-scan.js。
   */
  async searchContacts(session, keyword) {
    const { users, truncated } = await scanMembers({
      authed: (method, path, opts) => this.authed(session, method, path, opts),
      asApp: (method, path, opts) => this.asApp(method, path, opts),
      maxDepartments: 30,
      log,
    });
    const needle = keyword.toLowerCase();
    const items = users
      .filter((u) =>
        [u.name, u.en_name, u.email, u.enterprise_email, u.mobile]
          .some((v) => String(v ?? '').toLowerCase().includes(needle)),
      )
      .slice(0, 20)
      .map((u) => ({
        type: 'contact',
        id: u.open_id ?? u.user_id ?? '',
        title: u.name ?? u.en_name ?? '（未命名）',
        snippet: [u.job_title, u.email].filter(Boolean).join(' · '),
        url: '',
        raw: u,
      }));
    return { type: 'contact', items, nextPageToken: '', truncated };
  }
}

/* --------------------------------- helpers --------------------------------- */

/**
 * 毫秒 -> "2026-11-17 14:30"（租户时区 +08:00）。
 *
 * 搜索摘要里的时间给用户看，不能直接甩 UTC（日程接口返回的 UTC 秒会让 14:30 显示成 06:30）。
 * 时区偏移与 calendar 模块的默认值保持一致，租户是 Asia/Shanghai。
 */
function formatCnTime(ms, tzOffsetMinutes = 480) {
  if (!Number.isFinite(Number(ms)) || Number(ms) <= 0) return '';
  const shifted = new Date(Number(ms) + tzOffsetMinutes * 60 * 1000);
  return shifted.toISOString().slice(0, 16).replace('T', ' ');
}

/**
 * 消息搜索接口把正文预格式化进 display_info（含群名、发送者、<h> 高亮标签）。
 * 去掉高亮标签和换行，压成一行可直接展示的文本。
 */
function cleanDisplayInfo(v) {
  return String(v ?? '')
    .replace(/<\/?h>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

/**
 * doc_wiki 全文检索的 title_highlighted / summary_highlighted 混用
 * <h></h>、<hb></hb>、<b></b> 三种高亮标签（实测样本如此），统一剥掉并压成一行纯文本。
 * 端侧 ResultRow 直接渲染 snippet，不做 HTML 解析，所以必须在服务端清洗干净。
 */
function cleanHighlight(v) {
  return String(v ?? '')
    .replace(/<\/?(?:hb|h|b)>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/* --------------------------------- mock --------------------------------- */

/**
 * mock 搜索：结构与 live 一致（含 ts / from_id / doc_types），并且**真的走页内筛选**，
 * 这样端侧「筛选后结果变少 / 本页被筛空但仍可翻页」两条分支都能在自检里跑到。
 */
function mockSearch(keyword, types, tokenMap = {}, pageToken = '', filters = parseFilters({})) {
  const now = Date.now();
  const HOUR = 3600e3;
  const DAY = 864e5;
  const SELF = 'ou_mock_self';
  const LI = 'ou_mock_li';

  const pool = {
    message: [
      { id: 'm1', title: '登录和三块面板跑通了', snippet: '会话 测试企业 - 1 · 单聊', ts: now - 1 * HOUR, raw: { msg_type: 'text', message_id: 'm1', chat_id: 'oc_mock_1', from_id: SELF } },
      { id: 'm2', title: '中继那边看下待办接口', snippet: '会话 研发例会 · 群聊', ts: now - 2 * DAY, raw: { msg_type: 'text', message_id: 'm2', chat_id: 'oc_mock_1', from_id: LI } },
      { id: 'm3', title: '评审会改到周四', snippet: '会话 研发例会 · 群聊', ts: now - 10 * DAY, raw: { msg_type: 'text', message_id: 'm3', chat_id: 'oc_mock_2', from_id: SELF } },
    ],
    doc: [
      { id: 'mk-doc-1', title: 'Q4 经营分析', snippet: '类型：文档 · 所有者 张先生', ts: now - 2 * HOUR, raw: { token: 'mk-doc-1', doc_types: 'DOCX', owner_id: SELF } },
      { id: 'mk-doc-3', title: '预算明细（11月）', snippet: '类型：表格 · 所有者 李娜', ts: now - 30 * DAY, raw: { token: 'mk-doc-3', doc_types: 'SHEET', owner_id: LI } },
    ],
    wiki: [
      { id: 'nod-1', title: '员工手册', snippet: '类型：文档 · 所有者 张先生', ts: now - 3 * DAY, raw: { node_token: 'nod-1', doc_types: 'DOCX', owner_id: SELF } },
      { id: 'nod-2', title: '入职指南', snippet: '类型：文档 · 所有者 李娜', ts: now - 40 * DAY, raw: { node_token: 'nod-2', doc_types: 'DOCX', owner_id: LI } },
    ],
    contact: [
      { id: 'mk-u1', title: '张瑾', snippet: 'CEO · zhangjin@example.com', raw: { open_id: 'mk-u1' } },
      { id: 'mk-u2', title: '李娜', snippet: '产品负责人 · lina@example.com', raw: { open_id: 'mk-u2' } },
    ],
    // 任务返回体里没有时间字段（live 实测 meta_data 只有 app_link/description），mock 保持一致
    task: [
      { id: 'mk-task-1', title: '整理本周会议纪要并同步给团队', snippet: 'Creator:张先生 | Due Time:2026-11-17 18:00', raw: { guid: 'mk-task-1' } },
      { id: 'mk-task-2', title: '补中继的限流说明', snippet: 'Creator:李娜 | Due Time:2026-11-20 12:00', raw: { guid: 'mk-task-2' } },
    ],
    event: [
      { id: 'mk-ev-1', title: '【测试】项目例会 · 日历样例', snippet: '时间 2026-11-17 10:30 · 组织者 张先生', ts: now - 2 * DAY, raw: { event_id: 'mk-ev-1', start_time: Math.floor((now - 2 * DAY) / 1000) } },
      { id: 'mk-ev-2', title: 'Q4 评审', snippet: '时间 2026-11-20 14:00 · 组织者 李娜', ts: now + 1 * DAY, raw: { event_id: 'mk-ev-2', start_time: Math.floor((now + DAY) / 1000) } },
    ],
    approval: [
      { id: 'mk-ap-1', title: '通用审批 · 采购显示器', snippet: '待审批 · 流水号 202611180001', ts: now - 1 * DAY, raw: { instance_code: 'mk-ap-1', status: 'pending' } },
      { id: 'mk-ap-2', title: '通用审批 · 差旅报销', snippet: '已通过 · 流水号 202611170003', ts: now - 20 * DAY, raw: { instance_code: 'mk-ap-2', status: 'approved' } },
    ],
    chat: [
      { id: 'oc_mock_1', title: '测试企业 - 1', snippet: '群聊 · Includes: 张先生,小李', ts: now - 2 * DAY, raw: { chat_id: 'oc_mock_1', name: '测试企业 - 1' } },
      { id: 'oc_mock_2', title: '研发例会', snippet: '群聊 · 每周一 10:00', ts: now - 90 * DAY, raw: { chat_id: 'oc_mock_2', name: '研发例会' } },
    ],
  };

  const byType = {};
  const items = [];
  const perTypeNext = {};
  let filteredOut = 0;
  let pageExhausted = false;
  const PAGE = 1; // mock 每类只回 1 条，专门用来演练端侧「加载更多」

  for (const t of types) {
    const needle = keyword.toLowerCase();
    const all = pool[t] ?? [];
    let list = all.filter(
      (x) => x.title.toLowerCase().includes(needle) || x.snippet.toLowerCase().includes(needle),
    );
    if (!list.length) list = all.map((x) => ({ ...x, snippet: `[mock 未命中关键词，示例] ${x.snippet}` }));

    const token = tokenMap[t] ?? pageToken ?? '';
    const offset = Math.max(0, Number(String(token).split(':').pop()) || 0);
    const page = list.slice(offset, offset + PAGE);
    const nextOffset = offset + PAGE;
    const next = nextOffset < list.length ? `${t}:${nextOffset}` : '';

    // 和 live 一样：先拿到「这一页」，再在页内筛选
    const r = applyPageFilters({ type: t, items: page, nextPageToken: next }, filters);
    perTypeNext[t] = next;
    filteredOut += r.filteredOut ?? 0;
    if (r.pageExhausted) pageExhausted = true;

    byType[t] = r.items.length;
    for (const x of r.items) items.push({ type: t, ...x });
  }

  return {
    q: keyword,
    types,
    items,
    byType,
    nextPageToken: '',
    // mock 也如实反映「还有下一页」，端侧分页逻辑才能被自检验到
    truncated: Object.values(perTypeNext).some(Boolean),
    perTypeNext,
    filteredOut,
    pageExhausted,
    filters: {
      applied: {
        days: filters.days,
        since: filters.sinceMs ? new Date(filters.sinceMs).toISOString() : '',
        until: filters.untilMs ? new Date(filters.untilMs).toISOString() : '',
        sender: filters.sender,
        docType: filters.docType,
        titleOnly: filters.titleOnly,
      },
      active: filters.active,
      untimedTypes: UNTIMED_TYPES,
    },
    errors: {},
    sources: buildSources(types),
    fetchedAt: Date.now(),
    mock: true,
  };
}
