import { createLogger } from '../../lib/logger.js';
import { feishuRequest } from '../../feishu/http.js';

const log = createLogger('approval');

/** 飞书的 topic 是数字枚举：1 待办、2 已办、3 我发起的 */
const TOPICS = { pending: '1', done: '2', mine: '3' };

/**
 * 审批 v4 的令牌矩阵（2026-11-19 对测试租户逐接口实测，user 与 tenant 各打一枪）：
 *  - 只认 tenant_access_token（user 报 99991668 user access token not support）：
 *    tasks/query、instance get/create/cancel、approve/reject/transfer、definition get、
 *    comments list/create/delete、add_sign、search_cc
 *  - 只认 user_access_token（tenant 报 99991663 Invalid access token for authorization）：
 *    remind、rollback、add_cc、recall
 * 这一分裂是飞书接口本身的约束，不是 scope 问题；按接口写死令牌，避免每次撞令牌错误。
 * app_secret 只在中继侧，端侧拿不到。
 */

/** 实例详情要一条一条查，列表只给前 20 条，再多就截断，避免一次刷新打几十个请求 */
const MAX_DETAILS = 20;
const DETAIL_TTL_MS = 5 * 60 * 1000;

export class ApprovalService {
  constructor({ auth, cfg }) {
    this.auth = auth;
    this.cfg = cfg;
    /** instance_code -> { at, detail }。审批状态会变，所以只缓存 5 分钟 */
    this.details = new Map();
    /** instance_code -> task_id。decide/transfer 必填，enrich 时顺手记下来 */
    this.taskIds = new Map();
  }

  isMock() {
    return this.cfg.mock || this.cfg.mockModules?.has('approval');
  }

  async list(session, { topic = 'pending' } = {}) {
    const topicValue = TOPICS[topic];
    if (!topicValue) throw new Error(`topic 只能是 ${Object.keys(TOPICS).join(' / ')}，收到 ${topic}`);

    if (this.isMock()) return mockFeed(topic, this.cfg.tzOffsetMinutes);

    const token = await this.auth.getTenantAccessToken();
    const res = await feishuRequest(`${this.cfg.openBase}/open-apis/approval/v4/tasks/query`, {
      headers: { Authorization: `Bearer ${token}` },
      query: {
        page_size: 100,
        topic: topicValue,
        user_id: session.openId,
        user_id_type: 'open_id',
      },
    });

    const tasks = res?.data?.tasks ?? [];
    const sliced = tasks.slice(0, MAX_DETAILS);

    // 任务里没有审批名称和发起人，只有 instance_code；详情必须补一枪，但并发别开太大
    const items = await mapLimit(sliced, 4, (task) => this.enrich(session, task));

    log.debug(`审批 ${topic} ${items.length} 条（原始 ${tasks.length} 条）`);

    return {
      topic,
      timezoneMinutes: this.cfg.tzOffsetMinutes,
      items,
      truncated: tasks.length > sliced.length,
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  async enrich(session, task) {
    // tasks/query 返回体实测没有 instance_code，只有 process_code（飞书内置示例与正式实例都一样）。
    // process_code 直接传给 /instances/:code 详情接口可取到完整实例，故用它作为列表的 code。
    const instanceCode = task.instance_code ?? task.process_code ?? '';
    let detail = null;

    // task_id 列表接口每条都带，decide/transfer 时要用，先记下
    this.taskIds.set(instanceCode, task.task_id ?? this.taskIds.get(instanceCode) ?? '');

    const cached = this.details.get(instanceCode);
    if (cached && Date.now() - cached.at < DETAIL_TTL_MS) {
      detail = cached.detail;
    } else {
      const token = await this.auth.getTenantAccessToken();
      try {
        const res = await feishuRequest(
          `${this.cfg.openBase}/open-apis/approval/v4/instances/${encodeURIComponent(instanceCode)}`,
          { headers: { Authorization: `Bearer ${token}` }, query: { locale: 'zh-CN' } },
        );
        detail = res?.data ?? null;
        this.details.set(instanceCode, { at: Date.now(), detail });
      } catch (err) {
        // 单条详情失败不能拖垮整个列表
        log.warn(`审批实例 ${instanceCode} 详情失败：${err.message}`);
      }
    }

    // task.status 实测是数字（1/2/17/18/33/34），detail.status 是 PENDING/APPROVED 字符串。
    // 优先用详情的字符串状态；只有详情取不到时才把数字状态如实转成字符串，绝不 .toUpperCase() 崩。
    const status = detail?.status
      ? String(detail.status).toUpperCase()
      : String(task.status ?? '');
    return {
      instanceCode,
      taskId: task.task_id ?? '',
      /** approve/reject/transfer 必填，详情里才有 */
      approvalId: detail?.approval_id ?? task.approval?.id ?? '',
      approvalCode: detail?.approval_code ?? task.definition_code ?? '',
      title: cleanTitle(task.title ?? detail?.title ?? detail?.approval_name ?? ''),
      approvalName: detail?.approval_name ?? task.definition_name ?? '',
      serialNumber: detail?.serial_number ?? '',
      status,
      statusLabel: STATUS_LABELS[status] ?? status,
      startMs: toMs(detail?.start_time ?? task.create_time),
      endMs: toMs(detail?.end_time),
      /** 发起人 open_id，端侧暂时不展示名字，先用它去重/提示 */
      applicantId: detail?.open_id ?? detail?.user_id ?? '',
    };
  }

  /**
   * 单个审批实例详情（含表单字段）。
   * GET /approval/v4/instances/:instance_code
   * 飞书的 form 是「字符串化的 JSON」，端侧无法自动渲染时给原始结构并注明限制。
   */
  async getDetail(session, instanceCode) {
    if (!instanceCode) throw new Error('缺少 instance_code');
    if (this.isMock()) return mockDetail(instanceCode);

    const token = await this.auth.getTenantAccessToken();
    const res = await feishuRequest(
      `${this.cfg.openBase}/open-apis/approval/v4/instances/${encodeURIComponent(instanceCode)}`,
      { headers: { Authorization: `Bearer ${token}` }, query: { locale: 'zh-CN' } },
    );
    const detail = res?.data ?? {};
    // 顺手缓存，decide/transfer/cancel 要用 approval_code / task_id
    this.details.set(instanceCode, { at: Date.now(), detail });
    // 真实详情里任务节点字段叫 task_list（不是 tasks），节点 id 是 id / task_id；兼容两种
    const nodes = detail?.task_list ?? detail?.tasks ?? [];
    const firstTask = nodes[0];
    if (firstTask?.id || firstTask?.task_id) {
      this.taskIds.set(instanceCode, String(firstTask.task_id ?? firstTask.id));
    }

    const form = parseForm(detail?.form);
    const status = String(detail?.status ?? '').toUpperCase();
    return {
      // 详情返回体带真正的 instance_code（写操作要求用这个，而不是列表里的 process_code）
      instanceCode: detail?.instance_code ?? instanceCode,
      approvalCode: detail?.approval_code ?? '',
      approvalId: detail?.approval_id ?? '',
      title: cleanTitle(detail?.title ?? detail?.approval_name ?? ''),
      approvalName: detail?.approval_name ?? '',
      serialNumber: detail?.serial_number ?? '',
      status,
      statusLabel: STATUS_LABELS[status] ?? status,
      startMs: toMs(detail?.start_time),
      endMs: toMs(detail?.end_time),
      applicantId: detail?.open_id ?? detail?.user_id ?? '',
      /** 原始表单（飞书只给控件值，不含可渲染 schema） */
      formSchema: form.value,
      formSchemaRaw: detail?.form ?? null,
      formSchemaNote:
        '飞书审批实例详情的 form 是控件值 JSON，不含控件布局/校验规则；端侧无法自动渲染时按原始结构自定义展示。',
      tasks: nodes.map((t) => ({
        taskId: String(t.task_id ?? t.id ?? ''),
        status: String(t.status ?? '').toUpperCase(),
        approverId: t.user_id ?? t.open_id ?? '',
      })),
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /**
   * 审批定义。飞书审批 v4 没有「定义列表」接口，只支持按 code 查单个
   * （SDK: GET /approval/v4/approvals/:approval_code）；不传 code 时返回空列表并注明限制。
   * GET /approval/definitions?approval_code=
   */
  async definitions(session, { approvalCode = '' } = {}) {
    if (this.isMock()) return mockDefinitions(approvalCode);
    if (!approvalCode) {
      return {
        items: [],
        note: '飞书审批 v4 无「审批定义列表」接口，仅支持按 approval_code 查询单个定义；请用 ?approval_code= 指定。',
        fetchedAt: Date.now(),
        mock: false,
      };
    }

    const token = await this.auth.getTenantAccessToken();
    const res = await feishuRequest(
      `${this.cfg.openBase}/open-apis/approval/v4/approvals/${encodeURIComponent(approvalCode)}`,
      { headers: { Authorization: `Bearer ${token}` }, query: { locale: 'zh-CN' } },
    );
    const def = res?.data?.approval ?? res?.data ?? {};
    const form = parseForm(def?.form);
    return {
      items: [
        {
          approvalCode: def?.approval_code ?? approvalCode,
          name: def?.name ?? '',
          description: def?.description ?? '',
          status: def?.status ?? '',
          formSchema: form.value,
          formSchemaRaw: def?.form ?? null,
          formSchemaNote: 'form 为审批定义的控件配置 JSON；端侧需自行解析控件类型才能渲染动态表单。',
        },
      ],
      note: '',
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /** 发起审批。POST /approval/v4/instances。form 允许对象或已字符串化的 JSON。 */
  async createInstance(session, { approvalCode, form, ...rest } = {}) {
    if (!approvalCode) throw new Error('缺少 approval_code');
    if (this.isMock()) {
      return { ok: true, instanceCode: `mk-inst-${Date.now()}`, mock: true, fetchedAt: Date.now() };
    }

    const token = await this.auth.getTenantAccessToken();
    const res = await feishuRequest(`${this.cfg.openBase}/open-apis/approval/v4/instances`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      query: { user_id_type: 'open_id' },
      body: {
        approval_code: approvalCode,
        form: stringifyForm(form),
        open_id: session.openId,
        ...rest,
      },
    });
    const instanceCode = res?.data?.instance_code ?? '';
    log.debug(`发起审批 ${approvalCode} instanceCode=${instanceCode}`);
    return {
      ok: res?.code === 0 && Boolean(instanceCode),
      instanceCode,
      mock: false,
      fetchedAt: Date.now(),
    };
  }

  /**
   * 同意 / 拒绝一条审批。action: 'approve' | 'reject'
   * POST /approval/v4/tasks/approve | /tasks/reject
   * 字段用 approval_code / instance_code / task_id / user_id / comment（SDK 已确认）。
   */
  async decide(session, { instanceCode, action, comment = '' }) {
    if (!instanceCode) throw new Error('缺少 instance_code');
    if (action !== 'approve' && action !== 'reject') throw new Error(`action 只能是 approve / reject，收到 ${action}`);

    if (this.isMock()) {
      log.debug(`mock 审批 ${instanceCode} ${action}`);
      return { ok: true, mock: true, fetchedAt: Date.now() };
    }

    const detail = this.details.get(instanceCode)?.detail;
    const approvalCode = detail?.approval_code ?? '';
    const taskId = this.taskIds.get(instanceCode) ?? '';
    if (!approvalCode || !taskId) {
      throw new Error('缺少 approval_code / task_id，先刷新审批列表或详情再操作');
    }
    const token = await this.auth.getTenantAccessToken();
    const res = await feishuRequest(`${this.cfg.openBase}/open-apis/approval/v4/tasks/${action}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      query: { user_id_type: 'open_id' },
      body: {
        approval_code: approvalCode,
        instance_code: instanceCode,
        task_id: taskId,
        user_id: session.openId,
        ...(comment ? { comment: String(comment).slice(0, 500) } : {}),
      },
    });
    log.debug(`审批 ${instanceCode} ${action} result code=${res?.code}`);
    return { ok: res?.code === 0, mock: false, fetchedAt: Date.now() };
  }

  /** 转交审批任务。POST /approval/v4/tasks/transfer */
  async transfer(session, { instanceCode, taskId, userId }) {
    if (!instanceCode) throw new Error('缺少 instance_code');
    if (!userId) throw new Error('缺少转交人 user_id');
    if (this.isMock()) return { ok: true, mock: true, fetchedAt: Date.now() };

    const detail = this.details.get(instanceCode)?.detail;
    const approvalCode = detail?.approval_code ?? '';
    // router 在 task_id 缺失时传 '' 而非 null，用 || 才能回退到详情缓存的 task_id
    const resolvedTaskId = taskId || this.taskIds.get(instanceCode) || '';
    if (!approvalCode || !resolvedTaskId) {
      throw new Error('缺少 approval_code / task_id，先刷新审批列表或详情再操作');
    }

    const token = await this.auth.getTenantAccessToken();
    const res = await feishuRequest(`${this.cfg.openBase}/open-apis/approval/v4/tasks/transfer`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      query: { user_id_type: 'open_id' },
      body: {
        approval_code: approvalCode,
        instance_code: instanceCode,
        task_id: resolvedTaskId,
        user_id: session.openId,
        transfer_user_id: userId,
      },
    });
    log.debug(`转交审批 ${instanceCode} result code=${res?.code}`);
    return { ok: res?.code === 0, mock: false, fetchedAt: Date.now() };
  }

  /** 撤回审批实例。POST /approval/v4/instances/cancel（按提交人撤回） */
  async cancel(session, { instanceCode, approvalCode = '' }) {
    if (!instanceCode) throw new Error('缺少 instance_code');
    if (this.isMock()) return { ok: true, mock: true, fetchedAt: Date.now() };

    const detail = this.details.get(instanceCode)?.detail;
    const code = approvalCode || detail?.approval_code || '';
    if (!code) throw new Error('缺少 approval_code，先刷新详情或显式传入 approval_code');

    const token = await this.auth.getTenantAccessToken();
    const res = await feishuRequest(`${this.cfg.openBase}/open-apis/approval/v4/instances/cancel`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      query: { user_id_type: 'open_id' },
      body: { approval_code: code, instance_code: instanceCode, user_id: session.openId },
    });
    log.debug(`撤回审批 ${instanceCode} result code=${res?.code}`);
    return { ok: res?.code === 0, mock: false, fetchedAt: Date.now() };
  }

  /**
   * 审批评论列表。GET /open-apis/approval/v4/instances/:instance_code/comments。
   * SDK 确认：user_id 是必填 query；返回 data.comments[]，字段是 id / commentator /
   * content / create_time（不是 comment_id / user_id）。旧实现两处都错，会 400 + 空列表。
   */
  async comments(session, { instanceCode } = {}) {
    if (!instanceCode) throw new Error('缺少 instance_code');
    if (this.isMock()) {
      return {
        items: [
          { commentId: 'mk-comment-1', userId: 'ou_mock', content: 'mock 评论：请补充预算明细', createMs: Date.now() - 3600_000 },
          { commentId: 'mk-comment-2', userId: 'ou_mock2', content: 'mock 评论：已收到，尽快处理', createMs: Date.now() - 1800_000 },
        ],
        fetchedAt: Date.now(),
        mock: true,
      };
    }

    const res = await approvalCall(this.cfg, this.auth, session, 'GET',
      `instances/${encodeURIComponent(instanceCode)}/comments`, {
        query: { page_size: 50, user_id: session.openId },
        tenant: true,
      });
    const items = (res?.data?.comments ?? res?.data?.items ?? []).map((c) => ({
      commentId: c.id ?? c.comment_id ?? '',
      userId: c.commentator ?? c.user_id ?? c.open_id ?? '',
      content: commentText(c.content),
      createMs: toMs(c.create_time),
    }));
    return { items, fetchedAt: Date.now(), mock: false };
  }

  /** 发表评论。POST /open-apis/approval/v4/instances/:instance_code/comments */
  async createComment(session, { instanceCode, content, parentCommentId = '' } = {}) {
    if (!instanceCode) throw new Error('缺少 instance_code');
    const text = String(content ?? '').trim();
    if (!text) throw new Error('评论内容不能为空');
    if (this.isMock()) return mockAction('commentId', `mk-comment-${Date.now()}`);

    // 实测：content 必须是「字符串化的 JSON 对象 {text}」，纯文本/数组都报 60001 content invalid
    const res = await approvalCall(this.cfg, this.auth, session, 'POST',
      `instances/${encodeURIComponent(instanceCode)}/comments`, {
        query: { user_id: session.openId },
        body: {
          content: JSON.stringify({ text: text.slice(0, 2000) }),
          ...(parentCommentId ? { parent_comment_id: parentCommentId } : {}),
        },
        tenant: true,
      });
    return { ok: res?.code === 0, commentId: res?.data?.comment_id ?? '', mock: false, fetchedAt: Date.now() };
  }

  /** 删除评论。DELETE /open-apis/approval/v4/instances/:code/comments/:comment_id */
  async deleteComment(session, { instanceCode, commentId } = {}) {
    if (!instanceCode) throw new Error('缺少 instance_code');
    if (!commentId) throw new Error('缺少 comment_id');
    if (this.isMock()) return mockAction();

    const res = await approvalCall(this.cfg, this.auth, session, 'DELETE',
      `instances/${encodeURIComponent(instanceCode)}/comments/${encodeURIComponent(commentId)}`, {
        query: { user_id: session.openId },
        tenant: true,
      });
    return { ok: res?.code === 0, mock: false, fetchedAt: Date.now() };
  }

  /** 催办。POST /open-apis/approval/v4/instances/remind，task_ids 用本实例缓存的任务 */
  async remind(session, { instanceCode, comment = '' } = {}) {
    if (!instanceCode) throw new Error('缺少 instance_code');
    if (this.isMock()) return mockAction();
    const taskId = this.taskIds.get(instanceCode) ?? '';

    const res = await approvalCall(this.cfg, this.auth, session, 'POST', 'instances/remind', {
      body: {
        instance_code: instanceCode,
        task_ids: taskId ? [taskId] : [],
        ...(comment ? { comment: String(comment).slice(0, 500) } : {}),
      },
    });
    return { ok: res?.code === 0, mock: false, fetchedAt: Date.now() };
  }

  /** 加签。POST /open-apis/approval/v4/instances/add_sign（SDK 无独立减签路径，靠 add_sign_type 数值区分） */
  async addSign(session, { instanceCode, userIds, addSignType = 1, comment = '', approvalMethod } = {}) {
    if (!instanceCode) throw new Error('缺少 instance_code');
    const ids = (Array.isArray(userIds) ? userIds : []).map(String).filter(Boolean);
    if (!ids.length) throw new Error('缺少加签人 user_ids');
    if (this.isMock()) return mockAction();

    const detail = this.details.get(instanceCode)?.detail;
    const approvalCode = detail?.approval_code ?? '';
    const taskId = this.taskIds.get(instanceCode) ?? '';
    if (!approvalCode || !taskId) throw new Error('缺少 approval_code / task_id，先刷新详情再操作');

    const res = await approvalCall(this.cfg, this.auth, session, 'POST', 'instances/add_sign', {
      body: {
        user_id: session.openId,
        approval_code: approvalCode,
        instance_code: instanceCode,
        task_id: taskId,
        comment: String(comment).slice(0, 500),
        add_sign_user_ids: ids,
        add_sign_type: Number(addSignType) || 1,
        ...(approvalMethod !== undefined && approvalMethod !== '' ? { approval_method: Number(approvalMethod) } : {}),
      },
      tenant: true,
    });
    return { ok: res?.code === 0, mock: false, fetchedAt: Date.now() };
  }

  /** 退回。POST /open-apis/approval/v4/tasks/rollback，node_ids 可选（不传由飞书按默认退回点处理） */
  async rollback(session, { instanceCode, comment = '', nodeIds } = {}) {
    if (!instanceCode) throw new Error('缺少 instance_code');
    if (this.isMock()) return mockAction();
    const taskId = this.taskIds.get(instanceCode) ?? '';
    if (!taskId) throw new Error('缺少 task_id，先刷新详情再退回');

    const body = {
      instance_code: instanceCode,
      task_id: taskId,
      comment: String(comment).slice(0, 500),
    };
    const nodes = (Array.isArray(nodeIds) ? nodeIds : []).map(String).filter(Boolean);
    if (nodes.length) body.node_ids = nodes;

    const res = await approvalCall(this.cfg, this.auth, session, 'POST', 'tasks/rollback', { body });
    return { ok: res?.code === 0, mock: false, fetchedAt: Date.now() };
  }

  /** 抄送他人。POST /open-apis/approval/v4/instances/add_cc */
  async addCc(session, { instanceCode, userIds, comment = '' } = {}) {
    if (!instanceCode) throw new Error('缺少 instance_code');
    const ids = (Array.isArray(userIds) ? userIds : []).map(String).filter(Boolean);
    if (!ids.length) throw new Error('缺少抄送人 user_ids');
    if (this.isMock()) return mockAction();

    const res = await approvalCall(this.cfg, this.auth, session, 'POST', 'instances/add_cc', {
      body: {
        instance_code: instanceCode,
        cc_user_ids: ids,
        ...(comment ? { comment: String(comment).slice(0, 500) } : {}),
      },
    });
    return { ok: res?.code === 0, mock: false, fetchedAt: Date.now() };
  }

  /** 撤回（recall，与 cancel 不同：按当前用户提交身份，可把已通过实例退回审批中）。POST /instances/recall */
  async recall(session, { instanceCode } = {}) {
    if (!instanceCode) throw new Error('缺少 instance_code');
    if (this.isMock()) return mockAction();

    const res = await approvalCall(this.cfg, this.auth, session, 'POST', 'instances/recall', {
      body: { instance_code: instanceCode },
    });
    return { ok: res?.code === 0, mock: false, fetchedAt: Date.now() };
  }

  /**
   * 抄送我的。POST /open-apis/approval/v4/instances/search_cc → data.cc_list[]。
   * 与 vc/v1/rooms 同坑：user_access_token 报 99991668 not support，必须用 tenant token。
   * tenant 身份下仍需带 user_id 作为查询条件（否则 1390001 all required query criteria is empty）。
   */
  async listCc(session, { readStatus = 'ALL' } = {}) {
    if (this.isMock()) return mockFeed('cc', this.cfg.tzOffsetMinutes);

    const res = await approvalCall(this.cfg, this.auth, session, 'POST', 'instances/search_cc', {
      query: { page_size: 100 },
      body: { user_id: session.openId, read_status: readStatus },
      tenant: true,
    });
    const list = res?.data?.cc_list ?? [];
    const items = list.map((c) => {
      const inst = c.instance ?? {};
      const status = String(inst.status ?? '').toUpperCase();
      return {
        instanceCode: inst.code ?? '',
        taskId: '',
        title: cleanTitle(inst.title ?? c.cc?.title ?? ''),
        approvalName: c.approval?.name ?? '',
        serialNumber: inst.serial_id ?? '',
        status,
        statusLabel: STATUS_LABELS[status] ?? status,
        startMs: toMs(inst.start_time),
        endMs: toMs(inst.end_time),
        applicantId: inst.user_id ?? '',
        ccReadStatus: c.cc?.read_status ?? '',
      };
    });
    log.debug(`抄送我的 ${items.length} 条（原始 ${list.length} 条）`);
    return {
      topic: 'cc',
      timezoneMinutes: this.cfg.tzOffsetMinutes,
      items,
      truncated: Boolean(res?.data?.has_more),
      fetchedAt: Date.now(),
      mock: false,
    };
  }
}

/**
 * 审批 v4 统一请求：默认 user token + user_id_type=open_id，path 是 /approval/v4 之后的相对路径。
 * tenant=true 时改用租户令牌（search_cc 等只认应用身份的接口），app_secret 只在中继侧。
 */
async function approvalCall(cfg, auth, session, method, subPath, { query = {}, body, tenant = false } = {}) {
  const token = tenant
    ? await auth.getTenantAccessToken()
    : await auth.getFreshAccessToken(session);
  return feishuRequest(`${cfg.openBase}/open-apis/approval/v4/${subPath}`, {
    method,
    headers: { Authorization: `Bearer ${token}` },
    query: { user_id_type: 'open_id', ...query },
    ...(body !== undefined ? { body } : {}),
  });
}

/** 写操作统一 mock 返回：ok:true + 可选的一个 id 字段 */
function mockAction(idKey, idValue) {
  return {
    ok: true,
    ...(idKey ? { [idKey]: idValue } : {}),
    mock: true,
    fetchedAt: Date.now(),
  };
}

const STATUS_LABELS = {
  PENDING: '审批中',
  APPROVED: '已通过',
  REJECTED: '已拒绝',
  CANCELED: '已撤回',
  RECALL: '已撤回',
  DELETED: '已删除',
  // tasks/query 的 status 是数字/数字字符串，详情取不到时的兜底标签（飞书枚举）
  '1': '待审批',
  '2': '已同意',
  '17': '已拒绝',
  '18': '已转交',
  '33': '已通过',
  '34': '已拒绝',
};

/** 标题里常带「张三的请假申请」这种前缀，去掉多余空白即可，不做业务改写 */
function cleanTitle(s) {
  return String(s).replace(/\s+/g, ' ').trim() || '（无标题审批）';
}

/** 评论 content 是字符串化的 {"text":"...","files":null}，取出可读文本；解析失败就当纯文本 */
function commentText(content) {
  if (content === null || content === undefined) return '';
  if (typeof content === 'object') return String(content.text ?? '');
  const raw = String(content);
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return String(parsed.text ?? '');
    return raw;
  } catch {
    return raw;
  }
}

function toMs(v) {
  if (v === undefined || v === null || v === '') return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e12 ? n * 1000 : n;
}

/** 飞书的 form 是字符串化 JSON：解析成功给对象，失败保留原始字符串 */
function parseForm(form) {
  if (form === undefined || form === null) return { value: null };
  if (typeof form !== 'string') return { value: form };
  try {
    return { value: JSON.parse(form) };
  } catch {
    return { value: form };
  }
}

/** 发起审批时 form 字段必须是字符串 */
function stringifyForm(form) {
  if (form === undefined || form === null) return '{}';
  return typeof form === 'string' ? form : JSON.stringify(form);
}

/** 小并发映射：飞书按应用限流，4 路足够，不要 Promise.all 打满 */
async function mapLimit(list, limit, fn) {
  const out = new Array(list.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (cursor < list.length) {
      const i = cursor++;
      out[i] = await fn(list[i]);
    }
  });
  await Promise.all(workers);
  return out.filter(Boolean);
}

function mockFeed(topic, offsetMinutes) {
  const now = Date.now();
  const at = (dayOffset, hour) => {
    const d = new Date(now + dayOffset * 86400000);
    // 保留小时信息，方便看「今天/昨天」的时间是否正确
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour) -
      offsetMinutes * 60 * 1000;
  };
  const base = [
    { instanceCode: 'MK-1', title: '张瑾的采购申请', approvalName: '采购申请', status: 'PENDING', startMs: at(0, 9) },
    { instanceCode: 'MK-2', title: '王磊的差旅报销', approvalName: '差旅报销', status: 'PENDING', startMs: at(0, 11) },
    { instanceCode: 'MK-3', title: '李娜的转正申请', approvalName: '转正申请', status: 'PENDING', startMs: at(-1, 16) },
    { instanceCode: 'MK-4', title: 'Q4 市场预算追加', approvalName: '预算审批', status: 'APPROVED', startMs: at(-2, 10) },
  ].map((x, i) => ({
    ...x,
    taskId: `mk-task-${i}`,
    approvalId: `mk-approval-${i}`,
    approvalCode: `mk-approval-code-${i}`,
    serialNumber: `MK2026${i}`,
    statusLabel: STATUS_LABELS[x.status] ?? x.status,
    endMs: 0,
    applicantId: 'ou_mock',
  }));

  const items = topic === 'mine' ? base.slice(1) : topic === 'done' ? base.slice(3) : base.slice(0, 3);

  return {
    topic,
    timezoneMinutes: offsetMinutes,
    items,
    truncated: false,
    fetchedAt: Date.now(),
    mock: true,
  };
}

function mockDetail(instanceCode) {
  const formSchema = { 采购事由: 'mock 事由', 金额: '1000' };
  return {
    instanceCode,
    approvalCode: 'mk-approval-code',
    approvalId: 'mk-approval-id',
    title: '张瑾的采购申请',
    approvalName: '采购申请',
    serialNumber: 'MK20260001',
    status: 'PENDING',
    statusLabel: '审批中',
    startMs: Date.now() - 3600_000,
    endMs: 0,
    applicantId: 'ou_mock',
    formSchema,
    formSchemaRaw: JSON.stringify(formSchema),
    formSchemaNote: 'mock 数据：真实接口只给控件值 JSON，不含可渲染 schema。',
    tasks: [{ taskId: 'mk-task-0', status: 'PENDING', approverId: 'ou_mock' }],
    fetchedAt: Date.now(),
    mock: true,
  };
}

function mockDefinitions(approvalCode) {
  const formSchema = [{ id: 'field_1', type: 'input', name: '事由' }];
  return {
    items: [
      {
        approvalCode: approvalCode || 'mk-approval-code',
        name: '采购申请',
        description: 'mock 审批定义',
        status: 'ACTIVE',
        formSchema,
        formSchemaRaw: JSON.stringify(formSchema),
        formSchemaNote: 'mock 数据：端侧需自行解析控件类型才能渲染动态表单。',
      },
    ],
    note: '',
    fetchedAt: Date.now(),
    mock: true,
  };
}
