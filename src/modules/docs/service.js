import { createLogger } from '../../lib/logger.js';
import { createStore } from '../../lib/store.js';
import { FeishuError, feishuRequest } from '../../feishu/http.js';

const log = createLogger('docs');

/**
 * 云文档子系统。
 *
 * 飞书路径/方法已对照本地 SDK @larksuiteoapi/node-sdk（types/index.d.ts + lib/index.js）核实：
 *  - 文档正文 GET    /open-apis/docx/v1/documents/:document_id/raw_content
 *  - 块列表   GET    /open-apis/docx/v1/documents/:document_id/blocks
 *  - 子块列表 GET    /open-apis/docx/v1/documents/:document_id/blocks/:block_id/children
 *  - 建块     POST   /open-apis/docx/v1/documents/:document_id/blocks/:block_id/children
 *  - 改块     PATCH  /open-apis/docx/v1/documents/:document_id/blocks/:block_id
 *  - 删块     DELETE /open-apis/docx/v1/documents/:document_id/blocks/:block_id/children/batch_delete
 *  - 表格区域 GET/PUT /open-apis/sheets/v2/spreadsheets/:spreadsheet_token/values[/:range]
 *      （v2 values 本地 SDK 未收录，仅含 sheets/v3，按飞书公开 v2 API 约定兜底）
 *  - 多维表   GET/POST/PUT/DELETE /open-apis/bitable/v1/apps/:app_token/tables/:table_id/records[...]
 *  - Wiki     GET /open-apis/wiki/v2/spaces、.../spaces/:space_id/nodes、.../spaces/get_node
 *  - Drive    GET/POST /open-apis/drive/v1/permissions/:token/members、import_tasks、export_tasks
 */

const TYPE_LABELS = {
  doc: '文档', docx: '文档', sheet: '表格', bitable: '多维表格', mindnote: '思维笔记',
  slides: '幻灯片', file: '文件', folder: '文件夹', wiki: '知识库', shortcut: '快捷方式',
};

/**
 * drive/v1/permissions/:token/members 的查询参数 type 是「云文档类型」，**必填**。
 * 实测（2026-11，真实租户 live session）：
 *  - 缺 type → 99992402 field validation failed
 *  - docx 文档必须传 docx，传 doc → 1063001 Invalid parameter
 *  - file / folder 分别传 file / folder；page_size=100 可用
 * 端侧 DocItem.type 就是这个值，原样透传即可；未知类型不改写，让飞书返回真实错误。
 */
const DRIVE_DOC_TYPES = new Set([
  'doc', 'docx', 'sheet', 'bitable', 'file', 'folder', 'wiki', 'slides', 'mindnote',
]);

function driveDocType(v) {
  const t = String(v ?? '').trim().toLowerCase();
  // 未知类型不改写、不兜底，原样透传给飞书，让真实错误暴露出来
  if (t && !DRIVE_DOC_TYPES.has(t)) log.debug(`未知云文档类型 ${t}，原样透传`);
  return t;
}

/**
 * 协作者 ID 类型（body.member_type）的合法值，来自飞书 field_violations 实测：
 * email / openid / unionid / openchat / opendepartmentid / userid / groupid / wikispaceid / appid
 * 由 ID 类型推导 body.type（协作者类型），避免让调用方分不清两个「type」。
 */
const MEMBER_ROLE_BY_TYPE = {
  email: 'user', openid: 'user', unionid: 'user', userid: 'user',
  openchat: 'chat', opendepartmentid: 'department', groupid: 'group',
  wikispaceid: 'wiki_space_member', appid: 'user',
};

const DRIVE_PERMS = new Set(['view', 'edit', 'full_access']);

/** 单块类型 -> 飞书 block_type 及承载字段 */
const BLOCK_TYPE_MAP = {
  text: { block_type: 2, field: 'text' },
  paragraph: { block_type: 2, field: 'text' },
  heading1: { block_type: 3, field: 'heading1' },
  heading2: { block_type: 4, field: 'heading2' },
  heading3: { block_type: 5, field: 'heading3' },
  heading4: { block_type: 6, field: 'heading4' },
  heading5: { block_type: 7, field: 'heading5' },
  heading6: { block_type: 8, field: 'heading6' },
  bullet: { block_type: 12, field: 'bullet' },
  ordered: { block_type: 13, field: 'ordered' },
  code: { block_type: 14, field: 'code' },
  quote: { block_type: 15, field: 'quote' },
};

const RICH_NOTE =
  '回传飞书原始文档块及纯文本摘要。';

const MAX_PAGES = 5;
const enc = (v) => encodeURIComponent(String(v ?? ''));

export class DocsService {
  constructor({ auth, cfg }) {
    this.auth = auth;
    this.cfg = cfg;
    /** 置顶是飞书客户端本地能力，开放接口不提供，只能中继自己存 */
    this.pins = createStore('docs-pins', { cfg });
    /** open_id -> 姓名，避免每行都打一次通讯录接口 */
    this.ownerCache = new Map();
  }

  get isMock() {
    return this.cfg.mock || this.cfg.mockModules?.has('docs');
  }

  /** 统一带 user_access_token 调飞书 */
  async uploadPart(session, uploadId, seq, bytes, resource = 'files') {
    const token = await this.auth.getFreshAccessToken(session);
    const form = new FormData();
    form.set('upload_id', uploadId);
    form.set('seq', String(seq));
    form.set('size', String(bytes.length));
    form.set('file', new Blob([bytes]), 'part');
    await feishuRequest(`${this.cfg.openBase}/open-apis/drive/v1/${resource}/upload_part`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
      bodyType: 'multipart',
      timeoutMs: 120_000,
    });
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

  /** 应用身份调飞书（租户令牌），只用于读通讯录里的所有者姓名 */
  async asApp(method, path, { query } = {}) {
    const token = await this.auth.getTenantAccessToken();
    return feishuRequest(`${this.cfg.openBase}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}` },
      ...(query ? { query } : {}),
    });
  }

  /** 批量解析所有者姓名；失败不抛错，前端显示「未知」 */
  async ownerNames(session, openIds) {
    const names = new Map();
    for (const id of new Set(openIds.filter(Boolean))) {
      if (id === session?.openId) {
        names.set(id, session?.name || '我');
        continue;
      }
      if (this.ownerCache.has(id)) {
        names.set(id, this.ownerCache.get(id));
        continue;
      }
      try {
        const res = await this.asApp('GET', `/open-apis/contact/v3/users/${enc(id)}`, {
          query: { user_id_type: 'open_id' },
        });
        const name = res?.data?.user?.name ?? '';
        this.ownerCache.set(id, name);
        names.set(id, name);
      } catch (err) {
        log.debug(`读取所有者 ${id} 失败：${err?.message ?? err}`);
        names.set(id, '');
      }
    }
    return names;
  }

  /* ------------------------- 保留端点：文件列表 / 正文 ------------------------- */

  /** GET /docs/files —— 我的空间文件列表，按最近修改倒序（保留） */
  async files(session, folderToken = '') {
    if (this.isMock) return mockFeed(this.cfg.tzOffsetMinutes);

    const raw = [];
    let pageToken;
    let hasMore = true;
    for (let page = 0; hasMore && page < MAX_PAGES; page++) {
      const res = await this.authed(session, 'GET', '/open-apis/drive/v1/files', {
        query: {
          ...(folderToken ? { folder_token: folderToken } : {}),
          page_size: 100,
          order_by: 'EditedTime',
          direction: 'DESC',
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      });
      raw.push(...(res?.data?.files ?? []));
      pageToken = res?.data?.page_token ?? '';
      hasMore = Boolean(res?.data?.has_more) && Boolean(pageToken);
    }

    const names = await this.ownerNames(session, raw.map((f) => f.owner_id));

    const items = raw.map((f) => {
      const type = f.shortcut_info?.target_type ?? f.type ?? 'file';
      const ownerId = f.owner_id ?? '';
      return {
        token: f.shortcut_info?.target_token || f.token || '',
        name: (f.name ?? '').trim() || '（无标题）',
        description: typeof f.description === 'string' ? f.description : '',
        type,
        typeLabel: TYPE_LABELS[type] ?? type,
        modifiedMs: toMs(f.modified_time),
        createdMs: toMs(f.created_time),
        ownerId,
        ownerName: ownerId === session?.openId ? (session?.name || '我') : (names.get(ownerId) || ''),
        // 飞书只在「我的空间 / 共享空间」两个位置下发；这里按所有者推断
        location: ownerId && ownerId !== session?.openId ? '与我共享' : '我的空间',
        isShortcut: Boolean(f.shortcut_info),
        ...(f.shortcut_info ? { shortcutToken: f.token ?? '' } : {}),
        url: f.url ?? '',
      };
    });

    log.debug(`云文档 ${items.length} 项（has_more=${hasMore}）`);
    return {
      timezoneMinutes: this.cfg.tzOffsetMinutes,
      items,
      truncated: hasMore,
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /** GET /docs/content?token= —— docx 纯文本正文（保留） */
  async content(session, docToken) {
    if (!docToken) throw new Error('缺少文档 token');
    if (this.isMock) {
      return {
        token: docToken,
        content:
          '（mock 正文）这是一份用于联调的示例文档。\n\n' +
          '第一段：Q4 经营分析的收入、成本与利润情况。\n\n' +
          '第二段：组织调整方案与预算明细见配套表格。',
        mock: true,
        fetchedAt: Date.now(),
      };
    }
    const res = await this.authed(
      session,
      'GET',
      `/open-apis/docx/v1/documents/${enc(docToken)}/raw_content`,
      // lang 要传数字枚举 0/1/2，传 'zh-CN' 会报 99992402 field validation failed
      { query: { lang: 0 } },
    );
    return { token: docToken, content: res?.data?.content ?? '', fetchedAt: Date.now(), mock: false };
  }

  /* ------------------------------ 置顶 ------------------------------ */

  /** GET /docs/pins —— 置顶的文档 token 列表（飞书无此接口，中继本地存） */
  pinnedTokens(session) {
    return this.pins.get(session?.openId ?? 'anon', []);
  }

  /** POST /docs/pins —— {token, pinned} 置顶 / 取消置顶，返回最新列表 */
  togglePin(session, token, pinned) {
    if (!token) throw new Error('缺少文档 token');
    const list = new Set(this.pinnedTokens(session));
    if (pinned === false) list.delete(token);
    else list.add(token);
    const tokens = [...list];
    this.pins.set(session?.openId ?? 'anon', tokens);
    return { tokens, fetchedAt: Date.now() };
  }

  /* ------------------------------ docx blocks ------------------------------ */

  /** 读取飞书素材，使用当前操作人的文档权限。 */
  async downloadMedia(session, fileToken) {
    if (!fileToken) throw new Error('缺少素材 token');
    if (this.isMock) {
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+lXK0AAAAASUVORK5CYII=';
      return { mime: 'image/png', buffer: Buffer.from(png, 'base64') };
    }
    const response = await this.remoteBinary(session, `/open-apis/drive/v1/medias/${enc(fileToken)}/download`, 15_000);
    const mime = response.headers.get('content-type') ?? 'application/octet-stream';
    const limit = 12 * 1024 * 1024;
    const chunks = [];
    let size = 0;
    for await (const bytes of response.body ?? []) {
      size += bytes.length;
      if (size > limit) throw new FeishuError('素材超过 12 MB 预览上限', { httpStatus: 413 });
      chunks.push(Buffer.from(bytes));
    }
    return { mime, buffer: Buffer.concat(chunks, size) };
  }

  async remoteBinary(session, path, timeout) {
    const token = await this.auth.getFreshAccessToken(session);
    const response = await fetch(`${this.cfg.openBase}${path}`, {
      headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeout),
    });
    const disposition = response.headers.get('content-disposition') ?? '';
    const isFile = /^(?:attachment|inline)(?:\s*;|$)/i.test(disposition);
    const isJson = response.headers.get('content-type')?.startsWith('application/json');
    if (!response.ok || (isJson && !isFile)) {
      const info = await response.json().catch(() => ({}));
      throw new FeishuError(info.msg ?? '下载失败', { httpStatus: response.status, code: info.code });
    }
    return response;
  }

  /**
   * GET /docs/:token/blocks?block_id=&page_token=
   * 不传 block_id 列整篇；传则只读该块的子节点（children 接口）。
   */
  async listBlocks(session, token, { blockId = '', pageToken = '' } = {}) {
    if (!token) throw new Error('缺少文档 token');
    if (this.isMock) return mockBlocks(token, blockId);

    const path = blockId
      ? `/open-apis/docx/v1/documents/${enc(token)}/blocks/${enc(blockId)}/children`
      : `/open-apis/docx/v1/documents/${enc(token)}/blocks`;
    const res = await this.authed(session, 'GET', path, {
      query: {
        page_size: 100,
        ...(pageToken ? { page_token: pageToken } : {}),
      },
    });
    const items = (res?.data?.items ?? []).map((b) => ({
      blockId: b.block_id ?? '',
      parentId: b.parent_id ?? '',
      blockType: b.block_type ?? 0,
      text: extractBlockText(b),
      raw: b,
    }));
    const nextPageToken = res?.data?.page_token ?? '';
    return {
      token,
      blockId: blockId || null,
      items,
      nextPageToken,
      truncated: Boolean(res?.data?.has_more) && Boolean(nextPageToken),
      note: RICH_NOTE,
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /** POST /docs/:token/blocks —— 插入块。body 可为原生飞书 block 或 {type,text,parent_block_id,index} */
  async insertBlock(session, token, input = {}) {
    if (!token) throw new Error('缺少文档 token');
    const parentId = String(input.parent_block_id ?? input.parentId ?? token);
    const index = input.index;
    const rawChildren = input.children ?? input.blocks ?? (isNativeBlock(input) || input.type ? [input] : []);
    const children = (Array.isArray(rawChildren) ? rawChildren : [rawChildren]).map(buildBlock);
    if (!children.length) throw new Error('缺少 block 内容');

    if (this.isMock) {
      return {
        token,
        parentId,
        blockIds: children.map((_, i) => `mk-block-${Date.now()}-${i}`),
        count: children.length,
        note: RICH_NOTE,
        fetchedAt: Date.now(),
        mock: true,
      };
    }

    const res = await this.authed(
      session,
      'POST',
      `/open-apis/docx/v1/documents/${enc(token)}/blocks/${enc(parentId)}/children`,
      {
        ...(input.client_token ? { query: { client_token: String(input.client_token) } } : {}),
        body: { children, ...(index !== undefined && index !== null ? { index: Number(index) } : {}) },
      },
    );
    const created = res?.data?.children ?? [];
    return {
      token,
      parentId,
      blockIds: created.map((b) => b.block_id ?? ''),
      blocks: created,
      count: created.length,
      note: RICH_NOTE,
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /** PATCH /docs/:token/blocks/:blockId —— 更新块。body 可原生或 {text} */
  async updateBlock(session, token, blockId, input = {}) {
    if (!token) throw new Error('缺少文档 token');
    if (!blockId) throw new Error('缺少 block_id');
    const body = buildUpdateBody(input);
    if (this.isMock) {
      return { token, blockId, ok: true, note: RICH_NOTE, fetchedAt: Date.now(), mock: true };
    }
    await this.authed(session, 'PATCH', `/open-apis/docx/v1/documents/${enc(token)}/blocks/${enc(blockId)}`, {
      body,
    });
    return { token, blockId, ok: true, note: RICH_NOTE, fetchedAt: Date.now(), mock: false };
  }

  /**
   * DELETE /docs/:token/blocks/:blockId —— 删除块。
   * 飞书没有「按 block_id 单删」接口，只有父块 children 的 batch_delete(start_index,end_index)。
   * 这里先 GET 该块拿 parent_id，再列父块 children 定位 index，最后 batch_delete。
   */
  async deleteBlock(session, token, blockId, opts = {}) {
    if (!token) throw new Error('缺少文档 token');
    if (!blockId) throw new Error('缺少 block_id');
    if (this.isMock) {
      return { token, blockId, ok: true, note: RICH_NOTE, fetchedAt: Date.now(), mock: true };
    }

    let parentId = opts.parent_block_id ?? '';
    let startIndex = opts.index === undefined || opts.index === '' ? NaN : Number(opts.index);
    let revision;
    if (!parentId || !Number.isFinite(startIndex)) {
      const meta = await this.authed(session, 'GET', `/open-apis/docx/v1/documents/${enc(token)}`);
      revision = meta?.data?.document?.revision_id;
      const query = revision === undefined ? {} : { document_revision_id: revision };
      const got = await this.authed(
        session,
        'GET',
        `/open-apis/docx/v1/documents/${enc(token)}/blocks/${enc(blockId)}`,
        { query },
      );
      parentId = parentId || got?.data?.block?.parent_id || token;
      if (!Number.isFinite(startIndex)) {
        let pageToken;
        let found = -1;
        let offset = 0;
        for (let page = 0; page < MAX_PAGES && found < 0; page++) {
          const list = await this.authed(
            session,
            'GET',
            `/open-apis/docx/v1/documents/${enc(token)}/blocks/${enc(parentId)}/children`,
            { query: { ...query, page_size: 100, ...(pageToken ? { page_token: pageToken } : {}) } },
          );
          const items = list?.data?.items ?? [];
          const localIndex = items.findIndex((b) => b.block_id === blockId);
          if (localIndex >= 0) found = offset + localIndex;
          offset += items.length;
          pageToken = list?.data?.page_token ?? '';
          if (!list?.data?.has_more || !pageToken) break;
        }
        if (found < 0) throw new Error('未能定位块在父节点中的 index，请显式传 parent_block_id 与 index');
        startIndex = found;
      }
    }

    await this.authed(
      session,
      'DELETE',
      `/open-apis/docx/v1/documents/${enc(token)}/blocks/${enc(parentId)}/children/batch_delete`,
      {
        query: revision === undefined ? undefined : { document_revision_id: revision },
        body: { start_index: startIndex, end_index: startIndex + 1 },
      },
    );
    return {
      token,
      blockId,
      ok: true,
      parentId,
      index: startIndex,
      note: '飞书仅提供按父块 index 区间的 batch_delete，已按 block_id 自动定位后删除。',
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /* ------------------------------ sheets 区域 ------------------------------ */

  async sheetResource(session, method, token, { version = 'v3', suffix = '', query, body } = {}) {
    if (this.isMock) return { mock: true };
    const spreadsheet = token ? '/' + enc(token) : '';
    const path = `/open-apis/sheets/${version}/spreadsheets${spreadsheet}${suffix}`;
    const { data } = await this.authed(session, method, path, { query, body });
    return { ...data, mock: false };
  }

  /** GET /sheets/:token/sheets */
  async listSheets(session, token) {
    if (!token) throw new Error('缺少表格 token');
    if (this.isMock) {
      return { items: [{ id: 'mock-sheet', title: '预算明细', rowCount: 120, columnCount: 20 }], mock: true };
    }
    const res = await this.authed(
      session, 'GET', `/open-apis/sheets/v3/spreadsheets/${enc(token)}/sheets/query`,
    );
    const items = (res?.data?.sheets ?? [])
      .filter(sheet => !sheet.hidden && sheet.grid_properties && sheet.sheet_id)
      .sort((a, b) => a.index - b.index)
      .map(sheet => ({
        id: sheet.sheet_id,
        title: sheet.title ?? '',
        rowCount: sheet.grid_properties.row_count ?? 0,
        columnCount: sheet.grid_properties.column_count ?? 0,
      }));
    return { items, mock: false };
  }

  /** GET /sheets/:token/values?range= —— 读单元格区域 */
  async readValues(session, token, range, opts = {}) {
    if (!token) throw new Error('缺少表格 token');
    if (!range) throw new Error('缺少 range（如 Sheet1!A1:B2）');
    if (this.isMock) {
      return {
        token,
        range,
        valueRange: { range, values: mockValues() },
        mock: true,
        fetchedAt: Date.now(),
        source: 'sheets/v2 values',
      };
    }
    const res = await this.authed(
      session,
      'GET',
      `/open-apis/sheets/v2/spreadsheets/${enc(token)}/values/${enc(range)}`,
      {
        query: {
          ...(opts.valueRenderOption ? { valueRenderOption: opts.valueRenderOption } : {}),
          ...(opts.dateTimeRenderOption ? { dateTimeRenderOption: opts.dateTimeRenderOption } : {}),
        },
      },
    );
    return {
      token,
      range,
      valueRange: res?.data?.valueRange ?? null,
      mock: false,
      fetchedAt: Date.now(),
      source: 'sheets/v2 values',
    };
  }

  /** POST /sheets/:token/values —— 写单元格区域 */
  async writeValues(session, token, input = {}) {
    if (!token) throw new Error('缺少表格 token');
    const range = input.range;
    if (!range) throw new Error('缺少 range');
    const valueRange = input.valueRange ?? { range, values: input.values ?? [] };
    if (this.isMock) {
      return {
        token,
        range,
        ok: true,
        updatedCells: countCells(valueRange.values),
        mock: true,
        fetchedAt: Date.now(),
        source: 'sheets/v2 values',
      };
    }
    await this.authed(session, 'PUT', `/open-apis/sheets/v2/spreadsheets/${enc(token)}/values`, {
      query: {
        ...(input.valueInputOption ? { valueInputOption: input.valueInputOption } : {}),
        ...(input.insertDataOption ? { insertDataOption: input.insertDataOption } : {}),
      },
      body: { valueRange },
    });
    return {
      token,
      range,
      ok: true,
      updatedCells: countCells(valueRange.values),
      mock: false,
      fetchedAt: Date.now(),
      source: 'sheets/v2 values',
    };
  }

  /* ------------------------------ 多维表格 ------------------------------ */

  async bitableResource(session, method, token, { suffix = '', query, body } = {}) {
    if (this.isMock) return { mock: true };
    const app = token ? '/' + enc(token) : '';
    const path = `/open-apis/bitable/v1/apps${app}${suffix}`;
    const { data } = await this.authed(session, method, path, { query, body });
    return { ...data, mock: false };
  }

  bitableBatchGet(session, token, tableId, recordIds) {
    const suffix = `/tables/${enc(tableId)}/records/batch_get`;
    return this.bitableResource(session, 'POST', token, {
      suffix,
      body: { record_ids: recordIds, user_id_type: 'open_id' },
    });
  }

  /** GET /bitable/:token/tables —— 多维表列表 */
  async bitableTables(session, token) {
    if (!token) throw new Error('缺少多维表 app token');
    if (this.isMock) {
      return {
        token,
        items: mockBitableTables(),
        truncated: false,
        fetchedAt: Date.now(),
        mock: true,
      };
    }
    const res = await this.authed(session, 'GET', `/open-apis/bitable/v1/apps/${enc(token)}/tables`, {
      query: { page_size: 100 },
    });
    const items = (res?.data?.items ?? []).map((t) => ({
      tableId: t.table_id ?? '',
      name: t.name ?? '',
      revision: t.revision ?? '',
    }));
    return { token, items, truncated: Boolean(res?.data?.has_more), fetchedAt: Date.now(), mock: false };
  }

  /** GET /bitable/:token/tables/:tableId/records?view_id=&page_token= */
  async bitableRecords(session, token, tableId, { viewId = '', pageToken = '' } = {}) {
    if (!token || !tableId) throw new Error('缺少 token 或 table_id');
    if (this.isMock) {
      return {
        token,
        tableId,
        viewId: viewId || null,
        items: mockRecords(),
        nextPageToken: '',
        truncated: false,
        fetchedAt: Date.now(),
        mock: true,
      };
    }
    const res = await this.authed(
      session,
      'GET',
      `/open-apis/bitable/v1/apps/${enc(token)}/tables/${enc(tableId)}/records`,
      {
        query: {
          page_size: 100,
          ...(viewId ? { view_id: viewId } : {}),
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      },
    );
    const items = (res?.data?.items ?? []).map((r) => ({
      recordId: r.record_id ?? '',
      fields: r.fields ?? {},
      createdMs: Number(r.created_time ?? 0) || 0,
      updatedMs: Number(r.last_modified_time ?? 0) || 0,
    }));
    const nextPageToken = res?.data?.page_token ?? '';
    return {
      token,
      tableId,
      viewId: viewId || null,
      items,
      nextPageToken,
      truncated: Boolean(res?.data?.has_more) && Boolean(nextPageToken),
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /** POST /bitable/:token/tables/:tableId/records */
  async createRecord(session, token, tableId, input = {}) {
    if (!token || !tableId) throw new Error('缺少 token 或 table_id');
    const body = { fields: input.fields ?? input };
    if (this.isMock) {
      return {
        token,
        tableId,
        recordId: `mk-rec-${Date.now()}`,
        ok: true,
        fetchedAt: Date.now(),
        mock: true,
      };
    }
    const res = await this.authed(
      session,
      'POST',
      `/open-apis/bitable/v1/apps/${enc(token)}/tables/${enc(tableId)}/records`,
      { body },
    );
    const rec = res?.data?.record ?? {};
    return {
      token,
      tableId,
      recordId: rec.record_id ?? '',
      record: rec,
      ok: true,
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /** PATCH /bitable/:token/tables/:tableId/records/:recordId —— 飞书内部用 PUT */
  async updateRecord(session, token, tableId, recordId, input = {}) {
    if (!token || !tableId || !recordId) throw new Error('缺少 token / table_id / record_id');
    const body = { fields: input.fields ?? input };
    if (this.isMock) {
      return { token, tableId, recordId, ok: true, fetchedAt: Date.now(), mock: true };
    }
    await this.authed(
      session,
      'PUT',
      `/open-apis/bitable/v1/apps/${enc(token)}/tables/${enc(tableId)}/records/${enc(recordId)}`,
      { body },
    );
    return { token, tableId, recordId, ok: true, fetchedAt: Date.now(), mock: false };
  }

  /** DELETE /bitable/:token/tables/:tableId/records/:recordId */
  async deleteRecord(session, token, tableId, recordId) {
    if (!token || !tableId || !recordId) throw new Error('缺少 token / table_id / record_id');
    if (this.isMock) {
      return { token, tableId, recordId, ok: true, fetchedAt: Date.now(), mock: true };
    }
    await this.authed(
      session,
      'DELETE',
      `/open-apis/bitable/v1/apps/${enc(token)}/tables/${enc(tableId)}/records/${enc(recordId)}`,
    );
    return { token, tableId, recordId, ok: true, fetchedAt: Date.now(), mock: false };
  }

  /** GET /bitable/:token/tables/:tableId/views */
  async bitableViews(session, token, tableId) {
    if (!token || !tableId) throw new Error('缺少 token 或 table_id');
    if (this.isMock) {
      return { token, tableId, items: mockViews(), truncated: false, fetchedAt: Date.now(), mock: true };
    }
    const res = await this.authed(
      session,
      'GET',
      `/open-apis/bitable/v1/apps/${enc(token)}/tables/${enc(tableId)}/views`,
      { query: { page_size: 100 } },
    );
    const items = (res?.data?.items ?? []).map((v) => ({
      viewId: v.view_id ?? '',
      name: v.view_name ?? '',
      type: v.view_type ?? '',
    }));
    return {
      token,
      tableId,
      items,
      truncated: Boolean(res?.data?.has_more),
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /** GET /bitable/:token/tables/:tableId/fields */
  async bitableFields(session, token, tableId) {
    if (!token || !tableId) throw new Error('缺少 token 或 table_id');
    const timezoneMinutes = this.cfg.tzOffsetMinutes;
    if (this.isMock) {
      const items = [
        { name: '名称', type: 1, dateFormat: '' },
        { name: '状态', type: 3, dateFormat: '', options: ['进行中', '已完成'] },
        { name: '负责人', type: 1, dateFormat: '' },
      ];
      return { items, timezoneMinutes, mock: true };
    }

    const items = [];
    const seen = new Set();
    let pageToken = '';
    do {
      seen.add(pageToken);
      const res = await this.authed(
        session,
        'GET',
        `/open-apis/bitable/v1/apps/${enc(token)}/tables/${enc(tableId)}/fields`,
        { query: { page_size: 100, ...(pageToken ? { page_token: pageToken } : {}) } },
      );
      for (const field of res?.data?.items ?? []) {
        items.push({
          fieldId: field.field_id ?? '',
          name: field.field_name,
          type: field.type,
          dateFormat: field.property?.date_formatter ?? '',
          options: (field.property?.options ?? []).map(option => option.name).filter(Boolean),
        });
      }
      pageToken = res?.data?.has_more ? res.data.page_token : '';
    } while (pageToken && !seen.has(pageToken));
    return { items, timezoneMinutes, mock: false };
  }

  /* -------------------------------- Wiki -------------------------------- */

  /** GET /wiki/spaces */
  async wikiSpaces(session) {
    if (this.isMock) {
      return { items: mockWikiSpaces(), truncated: false, fetchedAt: Date.now(), mock: true };
    }
    // wiki v2 列表接口 page_size 上限 50，传 100 会 99992402（与 search/service.js 实测一致）。
    // 降到 50 后逐页翻，避免只拿到前 50 个空间。
    const items = [];
    let pageToken;
    let hasMore = true;
    for (let page = 0; hasMore && page < MAX_PAGES; page++) {
      const res = await this.authed(session, 'GET', '/open-apis/wiki/v2/spaces', {
        query: { page_size: 50, ...(pageToken ? { page_token: pageToken } : {}) },
      });
      for (const s of res?.data?.items ?? res?.data?.spaces ?? []) {
        items.push({ spaceId: s.space_id ?? '', name: s.name ?? '', description: s.description ?? '' });
      }
      pageToken = res?.data?.page_token ?? '';
      hasMore = Boolean(res?.data?.has_more) && Boolean(pageToken);
    }
    return { items, truncated: hasMore, fetchedAt: Date.now(), mock: false };
  }

  async wikiResource(session, method, path, body, query) {
    if (this.isMock) return { mock: true };
    const { data } = await this.authed(session, method, `/open-apis/wiki/v2${path}`, { body, query });
    return { ...data, mock: false };
  }

  async docxResource(session, method, path, body, query) {
    if (this.isMock) return { mock: true };
    const { data } = await this.authed(session, method, `/open-apis/docx/v1/documents${path}`, { body, query });
    return { ...data, mock: false };
  }

  /** GET /wiki/spaces/:spaceId/nodes */
  async wikiNodes(session, spaceId, { pageToken = '', parentNodeToken = '' } = {}) {
    if (!spaceId) throw new Error('缺少 space_id');
    if (this.isMock) {
      return {
        spaceId,
        items: mockWikiNodes(spaceId),
        nextPageToken: '',
        truncated: false,
        fetchedAt: Date.now(),
        mock: true,
      };
    }
    const res = await this.authed(
      session,
      'GET',
      `/open-apis/wiki/v2/spaces/${enc(spaceId)}/nodes`,
      // wiki v2 列表接口 page_size 上限 50，传 100 会 99992402
      { query: {
        page_size: 50,
        ...(pageToken ? { page_token: pageToken } : {}),
        ...(parentNodeToken ? { parent_node_token: parentNodeToken } : {}),
      } },
    );
    const items = (res?.data?.items ?? res?.data?.nodes ?? []).map((n) => ({
      nodeToken: n.node_token ?? '',
      objToken: n.obj_token ?? '',
      objType: n.obj_type ?? '',
      title: n.title ?? '',
      parentNodeToken: n.parent_node_token ?? '',
      hasChild: Boolean(n.has_child),
    }));
    const nextPageToken = res?.data?.page_token ?? '';
    return {
      spaceId,
      items,
      nextPageToken,
      truncated: Boolean(res?.data?.has_more) && Boolean(nextPageToken),
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /** GET /wiki/nodes/:nodeToken —— get_node 按 token 查节点 */
  async wikiNode(session, nodeToken) {
    if (!nodeToken) throw new Error('缺少 node token');
    if (this.isMock) {
      return { node: mockWikiNode(nodeToken), fetchedAt: Date.now(), mock: true };
    }
    const res = await this.authed(session, 'GET', '/open-apis/wiki/v2/spaces/get_node', {
      query: { token: nodeToken, obj_type: 'wiki' },
    });
    return { node: res?.data?.node ?? null, fetchedAt: Date.now(), mock: false };
  }

  /* --------------------------- Drive 权限 / 导入导出 --------------------------- */

  /** GET /drive/files/:token/permissions —— 读取协作者列表（type 必填） */
  async fileComments(session, token, { type, whole, solved, pageToken }) {
    if (this.isMock) return { items: [], nextPageToken: '', mock: true };
    const path = this.commentPath(token, type);
    const result = await this.authed(session, 'GET', path, {
      query: {
        file_type: type, user_id_type: 'open_id', is_whole: whole, is_solved: solved, page_size: 20,
        ...(pageToken ? { page_token: pageToken } : {}),
      },
    });
    const data = result?.data ?? {};
    const raw = data.items ?? [];
    const replies = raw.flatMap(comment => comment.reply_list?.replies ?? []);
    const names = await this.ownerNames(session, replies.map(reply => reply.user_id));
    const items = raw.filter(comment => comment.comment_id).map(comment => ({
      id: comment.comment_id,
      quote: comment.quote ?? '',
      whole: comment.is_whole ?? whole,
      solved: Boolean(comment.is_solved),
      replies: (comment.reply_list?.replies ?? []).map(reply => formatDocReply(reply, names, session)),
      nextReplyToken: comment.has_more ? comment.page_token ?? '' : '',
    }));
    return { items, nextPageToken: data.has_more ? data.page_token ?? '' : '', mock: false };
  }

  async fileCommentReplies(session, token, commentId, { type, pageToken }) {
    if (this.isMock) return { items: [], nextPageToken: '', mock: true };
    const path = `${this.commentPath(token, type)}/${enc(commentId)}/replies`;
    const result = await this.authed(session, 'GET', path, {
      query: { file_type: type, user_id_type: 'open_id', page_size: 20, ...(pageToken ? { page_token: pageToken } : {}) },
    });
    const data = result?.data ?? {};
    const raw = data.items ?? [];
    const names = await this.ownerNames(session, raw.map(reply => reply.user_id));
    return {
      items: raw.map(reply => formatDocReply(reply, names, session)),
      nextPageToken: data.has_more ? data.page_token ?? '' : '',
      mock: false,
    };
  }

  async postFileComment(session, token, { type, text, commentId = '', blockId = '' }) {
    const input = String(text ?? '').trim();
    if (!input) throw new Error('评论不能为空');
    const base = this.commentPath(token, type);
    if (this.isMock) return { ok: true, id: 'mock-comment', mock: true };
    const plain = input.replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    if (blockId && !commentId) {
      if (type !== 'docx') throw new Error('段落评论需要新版云文档');
      const result = await this.authed(session, 'POST', `${base.slice(0, -'/comments'.length)}/new_comments`, {
        body: {
          file_type: type,
          anchor: { block_id: blockId },
          reply_elements: [{ type: 'text', text: plain }],
        },
      });
      return { ok: true, id: result?.data?.comment_id ?? result?.data?.comment?.comment_id ?? '' };
    }
    const content = { elements: [{ type: 'text_run', text_run: { text: plain } }] };
    const path = commentId ? `${base}/${enc(commentId)}/replies` : base;
    const result = await this.authed(session, 'POST', path, {
      query: { file_type: type, ...(commentId ? {} : { user_id_type: 'open_id' }) },
      body: commentId ? { content } : { reply_list: { replies: [{ content }] } },
    });
    return { ok: true, id: result?.data?.reply_id ?? result?.data?.comment_id ?? '' };
  }

  async changeFileCommentStatus(session, token, commentId, { type, solved }) {
    if (typeof solved !== 'boolean') throw new Error('缺少评论解决状态');
    const base = this.commentPath(token, type);
    if (this.isMock) return { ok: true, mock: true };
    await this.authed(session, 'PATCH', `${base}/${enc(commentId)}`, {
      query: { file_type: type }, body: { is_solved: solved },
    });
    return { ok: true };
  }

  commentPath(token, type) {
    if (!token || !['doc', 'docx'].includes(type)) throw new Error('请选择飞书文档');
    return `/open-apis/drive/v1/files/${enc(token)}/comments`;
  }

  async driveResource(session, method, path, { query, body } = {}) {
    if (this.isMock) return { mock: true };
    const { data } = await this.authed(session, method, `/open-apis/drive/v1${path}`, { query, body });
    return { ...data, mock: false };
  }

  async uploadDriveFile(session, resource, { fileName, parentNode, parentType, bytes, mime, extra }) {
    if (this.isMock) return { mock: true };
    const token = await this.auth.getFreshAccessToken(session);
    const form = new FormData();
    form.set('file_name', fileName);
    form.set('parent_type', parentType);
    form.set('parent_node', parentNode);
    form.set('size', String(bytes.length));
    form.set('file', new Blob([bytes], { type: mime }), fileName);
    if (extra !== undefined) form.set('extra', extra);
    const { data } = await feishuRequest(this.cfg.openBase + '/open-apis/drive/v1/' + resource + '/upload_all', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token },
      body: form,
      bodyType: 'multipart',
      timeoutMs: 120_000,
    });
    return { ...data, mock: false };
  }

  async driveFolderMetadata(session, token = '') {
    const directory = token ? `folder/${enc(token)}` : 'root_folder';
    if (this.isMock) {
      return { metadata: { token: token || 'mock-root', name: token ? '测试文件夹' : '' }, mock: true };
    }
    const { data } = await this.authed(session, 'GET', `/open-apis/drive/explorer/v2/${directory}/meta`);
    return { metadata: data ?? null, mock: false };
  }

  async driveFileMetadata(session, { requestDocs, withUrl }) {
    if (this.isMock) return { metas: [], failedList: [], mock: true };
    const { data } = await this.authed(session, 'POST', '/open-apis/drive/v1/metas/batch_query', {
      query: { user_id_type: 'open_id' },
      body: { request_docs: requestDocs, with_url: withUrl },
    });
    return { metas: data?.metas ?? [], failedList: data?.failed_list ?? [], mock: false };
  }

  async drivePublicPermissions(session, token, type) {
    if (this.isMock) return { permissionPublic: null, mock: true };
    const path = `/open-apis/drive/v2/permissions/${enc(token)}/public`;
    const { data } = await this.authed(session, 'GET', path, { query: { type } });
    return { token, type, permissionPublic: data?.permission_public ?? null, mock: false };
  }

  async driveFileStatistics(session, token, type) {
    if (this.isMock) return { statistics: null, mock: true };
    const path = `/open-apis/drive/v1/files/${enc(token)}/statistics`;
    const { data } = await this.authed(session, 'GET', path, { query: { file_type: type } });
    return { token, type, statistics: data?.statistics ?? null, mock: false };
  }

  async drivePermissions(session, token, docType = '') {
    if (!token) throw new Error('缺少文件 token');
    if (this.isMock) {
      return { token, items: mockPermissions(), truncated: false, fetchedAt: Date.now(), mock: true };
    }
    const type = driveDocType(docType);
    if (!type) throw new Error('缺少云文档类型 type（如 docx / sheet / file / folder）');
    const res = await this.authed(
      session,
      'GET',
      `/open-apis/drive/v1/permissions/${enc(token)}/members`,
      { query: { type, page_size: 100 } },
    );
    const items = (res?.data?.items ?? []).map((m) => ({
      memberId: m.member_id ?? '',
      memberType: m.member_type ?? '',
      perm: m.perm ?? '',
      permType: m.perm_type ?? '',
    }));
    return {
      token, type, items,
      truncated: Boolean(res?.data?.has_more),
      fetchedAt: Date.now(), mock: false,
    };
  }

  /**
   * POST /drive/files/:token/permissions —— 真添加协作者。
   *
   * 飞书这里有两个不同的「type」：query 的 type 是云文档类型（必填），
   * body 的 type 是协作者类型（user / chat / department / group）。
   * 旧实现把 body.member_type 写成非法的 openuser、perm_type 写成 user、
   * query.type 又没传，live 环境必然 99992402 field validation failed。
   * 现在按实测枚举组装；失败一律透出飞书真实错误，不伪造成功。
   */
  async addDrivePermission(session, token, input = {}) {
    if (!token) throw new Error('缺少文件 token');
    if (this.isMock) {
      return {
        token, ok: true,
        memberId: String(input.memberId ?? input.member_id ?? 'mk-member'),
        fetchedAt: Date.now(), mock: true,
      };
    }
    const type = driveDocType(input.docType ?? input.type);
    if (!type) throw new Error('缺少云文档类型 docType（如 docx / sheet / file / folder）');

    const memberType = String(input.memberType ?? input.member_type ?? 'openid').trim().toLowerCase();
    const memberId = String(input.memberId ?? input.member_id ?? '').trim();
    if (!memberId) throw new Error('缺少协作者 ID');

    const perm = String(input.perm ?? 'view').trim().toLowerCase();
    if (!DRIVE_PERMS.has(perm)) {
      throw new Error(`perm 只支持 ${[...DRIVE_PERMS].join(' / ')}，收到 ${perm}`);
    }

    const body = { member_type: memberType, member_id: memberId, perm };
    const role = String(input.memberRole ?? MEMBER_ROLE_BY_TYPE[memberType] ?? '').trim();
    if (role) body.type = role;
    // perm_type 仅知识库节点（wiki）有效：container / single_page
    if (type === 'wiki') {
      const permType = String(input.permType ?? 'container').trim();
      body.perm_type = permType;
    }

    const query = { type };
    if (input.needNotification === true) query.need_notification = true;

    await this.authed(session, 'POST', `/open-apis/drive/v1/permissions/${enc(token)}/members`, {
      query, body,
    });
    return {
      token, ok: true, memberId, memberType, perm, type,
      fetchedAt: Date.now(), mock: false,
    };
  }

  /**
   * POST /drive/import-tasks
   *
   * 飞书 import_tasks 不接收文件内容，只认先前 medias/upload_all 返回的 file_token，
   * 还必须要 type 与 point（实测缺这三个会报 99992402 field validation failed）。
   * 端侧把小文件转成 base64 放 JSON 里，中继先上传拿 token，再组装正确的导入任务。
   * 没有文件内容时照旧透传，让飞书返回真实字段校验错误，不伪造成功。
   */
  async createImportTask(session, input = {}) {
    if (this.isMock) {
      return { ticket: `mk-import-${Date.now()}`, ok: true, fetchedAt: Date.now(), mock: true };
    }

    const base64 = input.file_base64 ?? input.file;
    let fileToken = input.file_token ?? '';
    let uploaded = null;
    if (!fileToken && base64) {
      const buffer = Buffer.from(String(base64), 'base64');
      if (!buffer.length) throw new Error('文件内容为空');
      if (buffer.length > 20 * 1024 * 1024) throw new Error('文件超过 20MB，飞书不接受');
      const token = await this.auth.getFreshAccessToken(session);
      const name = input.file_name || 'file';
      const form = new FormData();
      form.append('file_name', name);
      form.append('parent_type', 'explorer');
      form.append('parent_node', '');
      form.append('size', String(buffer.length));
      form.append(
        'file',
        new Blob([buffer], { type: input.mime || 'application/octet-stream' }),
        name,
      );
      const up = await fetch(`${this.cfg.openBase}/open-apis/drive/v1/medias/upload_all`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      });
      const upText = await up.text();
      let upJson = {};
      try { upJson = upText ? JSON.parse(upText) : {}; } catch { upJson = {}; }
      if (!up.ok || (typeof upJson.code === 'number' && upJson.code !== 0)) {
        throw new Error(
          `上传文件到飞书失败：${upJson.msg ?? `HTTP ${up.status}`}（code ${upJson.code ?? '-'}）`,
        );
      }
      fileToken = upJson?.data?.file_token ?? '';
      if (!fileToken) throw new Error('飞书上传成功但没有返回 file_token');
      uploaded = { name, size: buffer.length, fileToken };
    }

    let payload;
    if (fileToken) {
      const ext = input.file_extension || (uploaded?.name?.split('.').pop() ?? '').toLowerCase() || 'txt';
      payload = {
        file_name: input.file_name || uploaded?.name || 'file',
        file_extension: ext,
        file_token: fileToken,
        type: input.type || 'docx',
        point: input.point ?? { mount_type: 1, mount_key: '' },
      };
      if (input.description) payload.description = input.description;
    } else {
      payload = { ...input };
      delete payload.file_base64;
      delete payload.file;
    }

    const res = await this.authed(session, 'POST', '/open-apis/drive/v1/import_tasks', { body: payload });
    // 飞书 v1 import_tasks 把 ticket 直接放在 data 下（不是 data.task），两种形态都兼容
    const d = res?.data ?? {};
    const t = d.task && typeof d.task === 'object' ? d.task : d;
    return {
      ticket: t.ticket ?? d.ticket ?? '',
      token: t.token ?? d.token ?? '',
      fileToken,
      ok: true,
      limitations: fileToken
        ? ['飞书导入需两步：先 medias/upload_all 拿 file_token，再 import_tasks 创建任务']
        : ['未提供文件内容，飞书要求 file_token / type / point'],
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /** GET /drive/import-tasks/:ticket */
  async getImportTask(session, ticket) {
    if (!ticket) throw new Error('缺少 ticket');
    if (this.isMock) {
      return { ticket, ticketInfo: mockTask(ticket, 'import'), fetchedAt: Date.now(), mock: true };
    }
    const res = await this.authed(
      session,
      'GET',
      `/open-apis/drive/v1/import_tasks/${enc(ticket)}`,
    );
    // 不同版本把任务详情放在 data.task / data.result / data 下，三处都兼容
    const d = res?.data ?? {};
    const info = d.task ?? d.result ?? d;
    return {
      ticket,
      ticketInfo: info && typeof info === 'object' && Object.keys(info).length ? info : null,
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /** POST /drive/export-tasks */
  async createExportTask(session, input = {}) {
    if (this.isMock) {
      return { ticket: `mk-export-${Date.now()}`, ok: true, fetchedAt: Date.now(), mock: true };
    }
    const res = await this.authed(session, 'POST', '/open-apis/drive/v1/export_tasks', { body: input });
    const ticket = res?.data?.ticket ?? res?.data?.task?.ticket ?? '';
    return { ticket, ok: Boolean(ticket), fetchedAt: Date.now(), mock: false };
  }

  /** GET /drive/export-tasks/:ticket */
  async getExportTask(session, ticket, token) {
    if (!ticket) throw new Error('缺少 ticket');
    if (this.isMock) {
      return {
        ticket, ticketInfo: { job_status: 0, file_name: '模拟导出', file_token: 'mock-export', file_size: 0 },
        fetchedAt: Date.now(), mock: true,
      };
    }
    if (!token) throw new Error('缺少导出源文档 token');
    const res = await this.authed(
      session,
      'GET',
      `/open-apis/drive/v1/export_tasks/${enc(ticket)}`,
      { query: { token } },
    );
    return { ticket, ticketInfo: res?.data?.result ?? res?.data?.task ?? null, fetchedAt: Date.now(), mock: false };
  }

  async exportFile(session, fileToken) {
    if (!fileToken) throw new Error('缺少导出文件 token');
    if (this.isMock) return new Response('模拟导出\n', { headers: { 'Content-Type': 'text/plain' } });
    return this.remoteBinary(
      session, `/open-apis/drive/v1/export_tasks/file/${enc(fileToken)}/download`, 120_000,
    );
  }
}

/* --------------------------------- helpers --------------------------------- */

function toMs(v) {
  if (!v) return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e12 ? n * 1000 : n;
}

function isNativeBlock(b) {
  return Boolean(b && typeof b === 'object' && b.block_type != null);
}

function textElements(text) {
  return [{ text_run: { content: String(text ?? '') } }];
}

/** 把 {type,text,...} 简化块转成飞书原生 block；原生块原样透传 */
function buildBlock(input) {
  if (isNativeBlock(input)) return input;
  const type = String(input?.type ?? 'text');
  const map = BLOCK_TYPE_MAP[type] ?? BLOCK_TYPE_MAP.text;
  return { block_type: map.block_type, [map.field]: { elements: textElements(input?.text ?? '') } };
}

function buildUpdateBody(input) {
  if (!input || typeof input !== 'object') return {};
  if (input.update_text_elements) return { update_text_elements: input.update_text_elements };
  if (isNativeBlock(input)) return input;
  if (input.text !== undefined) return { update_text_elements: { elements: textElements(input.text) } };
  return input;
}

function extractBlockText(b) {
  if (!b || typeof b !== 'object') return '';
  for (const [key, value] of Object.entries(b)) {
    if (value && typeof value === 'object' && Array.isArray(value.elements)) {
      return value.elements
        .map((e) => e?.text_run?.content ?? '')
        .join('')
        .slice(0, 500);
    }
  }
  return '';
}

function countCells(values) {
  if (!Array.isArray(values)) return 0;
  return values.reduce((n, row) => n + (Array.isArray(row) ? row.length : 0), 0);
}

function formatDocReply(reply, names, session) {
  const content = (reply.content?.elements ?? []).map((element) =>
    element.text_run?.text ?? element.docs_link?.url ?? (element.person ? '@成员' : ''),
  ).join('');
  return {
    id: reply.reply_id ?? '',
    author: names.get(reply.user_id) ?? '',
    mine: Boolean(session.openId && reply.user_id === session.openId),
    content,
    createdAt: (Number(reply.create_time) || 0) * 1000,
  };
}

/* --------------------------------- mock --------------------------------- */

function mockFeed(offsetMinutes) {
  const now = Date.now();
  const at = (hourAgo) => now - hourAgo * 3600 * 1000;
  const items = [
    { token: 'mk-doc-1', name: 'Q4 经营分析', type: 'docx', modifiedMs: at(2) },
    { token: 'mk-doc-2', name: '组织架构调整方案', type: 'docx', modifiedMs: at(20) },
    { token: 'mk-doc-3', name: '预算明细（11月）', type: 'sheet', modifiedMs: at(30) },
    { token: 'mk-doc-4', name: '空间版评审会纪要', type: 'docx', modifiedMs: at(52) },
    { token: 'mk-doc-5', name: '项目资料', type: 'folder', modifiedMs: at(96) },
    { token: 'mk-base-1', name: '项目进度台账', type: 'bitable', modifiedMs: at(3) },
  ].map((f) => ({
    ...f,
    typeLabel: TYPE_LABELS[f.type] ?? f.type,
    createdMs: f.modifiedMs - 86400000,
    ownerId: 'mock-me',
    ownerName: '我',
    location: '我的空间',
    isShortcut: false,
    url: '',
  }));
  return {
    timezoneMinutes: offsetMinutes,
    items,
    truncated: false,
    fetchedAt: Date.now(),
    mock: true,
  };
}

function mockBlocks(token, blockId) {
  const mk = (id, type, text, field = 'text') => ({
    block_id: id,
    parent_id: blockId || token,
    block_type: type,
    [field]: { elements: textElements(text) },
  });
  return {
    token,
    blockId: blockId || null,
    items: [
      { blockId: 'blk-1', parentId: blockId || token, blockType: 3, text: 'Q4 经营分析', raw: mk('blk-1', 3, 'Q4 经营分析', 'heading1') },
      { blockId: 'blk-2', parentId: blockId || token, blockType: 2, text: '第一段：收入与利润情况。', raw: mk('blk-2', 2, '第一段：收入与利润情况。') },
      { blockId: 'blk-3', parentId: blockId || token, blockType: 2, text: '第二段：预算明细见配套表格。', raw: mk('blk-3', 2, '第二段：预算明细见配套表格。') },
    ],
    nextPageToken: '',
    truncated: false,
    note: RICH_NOTE,
    fetchedAt: Date.now(),
    mock: true,
  };
}

function mockValues() {
  return [
    ['月份', '收入', '成本', '利润'],
    ['9月', '1200', '800', '400'],
    ['10月', '1500', '900', '600'],
    ['11月', '1800', '1000', '800'],
  ];
}

function mockBitableTables() {
  return [
    { tableId: 'tbl-1', name: '任务清单', revision: '12' },
    { tableId: 'tbl-2', name: '客户台账', revision: '8' },
  ];
}

function mockRecords() {
  return [
    { recordId: 'rec-1', fields: { 名称: '上线评审', 状态: '进行中', 负责人: '张瑾' }, createdMs: Date.now() - 3600e3, updatedMs: Date.now() },
    { recordId: 'rec-2', fields: { 名称: '文档补齐', 状态: '已完成', 负责人: '李娜' }, createdMs: Date.now() - 7200e3, updatedMs: Date.now() - 1800e3 },
  ];
}

function mockViews() {
  return [
    { viewId: 'vew-1', name: '全部任务', type: 'grid' },
    { viewId: 'vew-2', name: '我的待办', type: 'grid' },
    { viewId: 'vew-3', name: '看板', type: 'kanban' },
  ];
}

function mockWikiSpaces() {
  return [
    { spaceId: 'spc-1', name: '公司知识库', description: '制度与流程' },
    { spaceId: 'spc-2', name: '产品文档', description: '需求与设计' },
  ];
}

function mockWikiNodes(spaceId) {
  return [
    { nodeToken: 'nod-1', objToken: 'obj-1', objType: 'docx', title: '员工手册', parentNodeToken: spaceId, hasChild: false },
    { nodeToken: 'nod-2', objToken: 'obj-2', objType: 'docx', title: '入职指南', parentNodeToken: spaceId, hasChild: true },
  ];
}

function mockWikiNode(nodeToken) {
  return {
    space_id: 'spc-1',
    node_token: nodeToken,
    obj_token: 'obj-1',
    obj_type: 'docx',
    title: '员工手册',
    parent_node_token: '',
    has_child: false,
    url: '',
  };
}

function mockPermissions() {
  // 枚举与飞书 drive/v1 实测一致，mock 也不再伪造非法值
  return [
    { memberId: 'mk-u1', memberType: 'openid', perm: 'full_access', permType: 'container' },
    { memberId: 'mk-u2', memberType: 'openid', perm: 'edit', permType: 'container' },
  ];
}

function mockTask(ticket, kind) {
  return {
    ticket,
    status: 'success',
    type: kind,
    token: kind === 'import' ? 'mk-imported-doc' : '',
    file_name: kind === 'export' ? 'export.xlsx' : '',
    url: '',
  };
}
