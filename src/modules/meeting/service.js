import { createLogger } from '../../lib/logger.js';
import { feishuRequest } from '../../feishu/http.js';
import { CalendarService } from '../calendar/service.js';

const log = createLogger('meeting');

/**
 * 会议（vc/v1）子系统。
 *
 * 飞书会议全部走开放接口，路径/方法来自本地 SDK：
 *   server/node_modules/@larksuiteoapi/node-sdk/lib/index.js（grep `open-apis/vc/v1/...`）
 *   - POST   /open-apis/vc/v1/reserves/apply                 预约会议（不生成日程，这里改用「带 vchat 的日程」）
 *   - GET    /open-apis/vc/v1/meetings/:meeting_id           会议详情（带 participants / note_id）
 *   - PATCH  /open-apis/vc/v1/meetings/:meeting_id/set_host  设置主持人
 *   - POST   /open-apis/vc/v1/meetings/:meeting_id/kickout   移出成员
 *   - GET    /open-apis/vc/v1/meetings/:meeting_id/recording  录制文件
 *   - GET    /open-apis/vc/v1/notes/:note_id                 纪要详情
 *   - GET    /open-apis/vc/v1/notes/:note_id/unified_note_transcript  妙记转写
 *   - POST   /open-apis/vc/v1/meetings/subscription          订阅会议事件
 *   - GET    /open-apis/vc/v1/rooms                          会议室列表（复用日历）
 *
 * 会议事件只能通过事件通道（webhook / 长连接 WS）推送，没有「拉最近事件」的开放接口，
 * 因此 GET /meeting/events 返回清晰的结构化订阅说明，而不是空数组。
 */
export class MeetingService {
  constructor({ auth, cfg }) {
    this.auth = auth;
    this.cfg = cfg;
    /** 复用日历的会议室列表 / 创建带视频会议的日程 */
    this.calendar = new CalendarService({ auth, cfg });
  }

  get isMock() {
    return this.cfg.mock || this.cfg.mockModules?.has('meeting');
  }

  async authedGet(session, path, query) {
    const token = await this.auth.getFreshAccessToken(session);
    return feishuRequest(`${this.cfg.openBase}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
      query,
    });
  }

  async authedPost(session, path, body = {}) {
    const token = await this.auth.getFreshAccessToken(session);
    return feishuRequest(`${this.cfg.openBase}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body,
    });
  }

  async authedPatch(session, path, body = {}) {
    const token = await this.auth.getFreshAccessToken(session);
    return feishuRequest(`${this.cfg.openBase}${path}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}` },
      body,
    });
  }

  // ---------------------------------------------------------------- 会议室

  /** GET /meeting/rooms —— 复用日历会议室接口 */
  async rooms(session, { pageToken, keyword, roomLevelId } = {}) {
    return this.calendar.listRooms(session, { pageToken, keyword, roomLevelId });
  }

  // ---------------------------------------------------------------- 预约

  /**
   * POST /meeting/reserve —— 预约会议（创建带视频会议的日程）。
   *
   * 说明：SDK 有 `POST /vc/v1/reserves/apply`（预约一个会议号），但它「不会生成日程、不会显示在日历中」。
   * 用户要的是「预约会议」，端侧要靠日历时间轴呈现，因此这里用日历创建接口 + vchat 字段：
   *   POST /open-apis/calendar/v4/calendars/:calendar_id/events
   *   data.vchat.vc_type = 'vc'，并带 meeting_settings（依据 SDK create event 类型定义）。
   * 这样既拿到会议链接/会议号，又能在日历里看到。
   */
  async reserve(session, body = {}) {
    if (this.isMock) return mockReserve(body);

    const startMs = Number(body.start_ms);
    const endMs = Number(body.end_ms);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) throw new Error('预约会议需要 start_ms 与 end_ms');

    const meetingSettings = {
      topic: body.topic ?? body.summary ?? '视频会议',
      ...(body.auto_record != null ? { auto_record: Boolean(body.auto_record) } : {}),
      ...(body.password ? { password: body.password } : {}),
      ...(Array.isArray(body.assign_host_ids) ? { assign_hosts: body.assign_host_ids } : {}),
      ...(body.open_lobby != null ? { open_lobby: Boolean(body.open_lobby) } : {}),
      ...(body.join_permission ? { join_meeting_permission: body.join_permission } : {}),
    };
    const payload = {
      summary: body.summary ?? body.topic ?? '视频会议',
      description: body.description ?? '',
      start_time: { timestamp: String(Math.floor(startMs / 1000)) },
      end_time: { timestamp: String(Math.floor(endMs / 1000)) },
      vchat: { vc_type: 'vc', icon_type: 'vc', meeting_settings: meetingSettings },
      ...(body.calendar_id ? { calendar_id: body.calendar_id } : {}),
      ...(body.location ? { location: typeof body.location === 'string' ? { name: body.location } : body.location } : {}),
      ...(Array.isArray(body.attendee_ids) ? { attendee_ids: body.attendee_ids } : {}),
      ...(body.reminders ? { reminders: body.reminders } : {}),
    };
    const created = await this.calendar.createEvent(session, payload);
    return {
      reserved: true,
      meeting: created.event,
      eventId: created.eventId,
      calendarId: created.calendarId,
      limitations: MEETING_LIMITATIONS,
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  // ---------------------------------------------------------------- 会中管理

  /** GET /meeting/instances/:meetingId —— 会议实例详情 */
  /**
   * GET /meeting/instances/by-no —— 用 9 位会议号换取长 meeting_id。
   *
   * 飞书 VC 的详情 / 参会人 / 设主持人 / 移出成员全部用「会议开始后才产生」的长
   * meeting_id，不是 9 位会议号（官方文档明确要求不要把会议号当 meeting_id 传）。
   * vc/v1/meetings/list_by_no 是唯一的换取接口，且只认租户令牌：user_access_token
   * 实测缺 vc:meeting:readonly（99991679），tenant token 实测 code:0。
   */
  async listByNo(session, { meetingNo, startMs, endMs, pageToken } = {}) {
    const no = String(meetingNo ?? '').replace(/\D/g, '');
    if (!no) throw new Error('缺少会议号');
    if (this.isMock) return mockInstancesByNo(no);

    // list_by_no 只能查最近 90 天，时间单位是 unix 秒。
    // 没给窗口 / 窗口落在 90 天外 / 窗口倒置（历史会议）时，退回「最近 90 天」这个
    // 合法且最有用的窗口。早先压成 60 秒会让飞书直接报 121003 param error。
    const nowSec = Math.floor(Date.now() / 1000);
    const minStart = nowSec - 89 * 86400;
    const maxEnd = nowSec + 86400;
    let start = Math.floor((Number(startMs) || 0) / 1000);
    let end = Math.floor((Number(endMs) || 0) / 1000);
    if (!start || start < minStart || start > nowSec) start = minStart;
    if (!end || end <= start || end > maxEnd) end = maxEnd;

    const tenantToken = await this.auth.getTenantAccessToken();
    const res = await feishuRequest(`${this.cfg.openBase}/open-apis/vc/v1/meetings/list_by_no`, {
      headers: { Authorization: `Bearer ${tenantToken}` },
      query: {
        meeting_no: no,
        start_time: String(start),
        end_time: String(end),
        page_size: 50,
        ...(pageToken ? { page_token: pageToken } : {}),
      },
    });
    const briefs = (res?.data?.meeting_briefs ?? []).map((b) => ({
      id: b.id ?? '',
      meetingNo: b.meeting_no ?? no,
      topic: b.topic ?? '',
    }));
    return {
      meetingNo: no,
      briefs,
      hasMore: Boolean(res?.data?.has_more),
      nextPageToken: res?.data?.page_token ?? null,
      note: 'meeting_id 是会议开始后才产生的长标识，用会议号换取后供会中管理使用',
      limitations: MEETING_LIMITATIONS,
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  async instance(session, { meetingId } = {}) {
    if (!meetingId) throw new Error('缺少 meetingId');
    if (this.isMock) return mockInstance(meetingId);

    const res = await this.authedGet(
      session,
      `/open-apis/vc/v1/meetings/${encodeURIComponent(meetingId)}`,
      { with_participants: true, with_meeting_ability: true },
    );
    const meeting = normalizeMeeting(res?.data?.meeting ?? {});
    return {
      meeting,
      relatedArtifacts: {
        noteDocToken: res?.data?.related_artifacts?.note_doc_token ?? '',
        verbatimDocToken: res?.data?.related_artifacts?.verbatim_doc_token ?? '',
      },
      limitations: ['会议详情只能查本人归属的会议，且仅支持最近 90 天'],
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /**
   * GET /meeting/instances/:meetingId/participants —— 参会成员。
   * 会议详情（with_participants=true）已带参会人列表，直接取用最稳；
   * SDK 另有 `GET /vc/v1/participant_list`，但需 meeting_no + 起止时间窗，适合更细的网络/设备明细。
   */
  async participants(session, { meetingId, pageToken } = {}) {
    if (!meetingId) throw new Error('缺少 meetingId');
    if (this.isMock) return mockParticipants(meetingId);

    const res = await this.authedGet(
      session,
      `/open-apis/vc/v1/meetings/${encodeURIComponent(meetingId)}`,
      { with_participants: true },
    );
    const meeting = res?.data?.meeting ?? {};
    const participants = (meeting.participants ?? []).map(normalizeParticipant);
    return {
      meetingId,
      participants,
      nextPageToken: null,
      truncated: false,
      note: '数据来自会议详情 with_participants；更细的参会人网络/设备明细需 vc/v1/participant_list（需会议号与时间窗）',
      limitations: MEETING_LIMITATIONS,
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /** PATCH /meeting/instances/:meetingId/host —— 设置主持人 */
  async setHost(session, { meetingId, hostUserId, oldHostUserId, userType = 1 } = {}) {
    if (!meetingId) throw new Error('缺少 meetingId');
    if (!hostUserId) throw new Error('缺少 hostUserId');
    if (this.isMock) {
      return { meetingId, hostUser: { id: hostUserId, userType }, fetchedAt: Date.now(), mock: true };
    }

    const body = {
      host_user: { id: hostUserId, user_type: userType },
      ...(oldHostUserId ? { old_host_user: { id: oldHostUserId, user_type: userType } } : {}),
    };
    const res = await this.authedPatch(
      session,
      `/open-apis/vc/v1/meetings/${encodeURIComponent(meetingId)}/set_host`,
      body,
    );
    return {
      meetingId,
      hostUser: {
        id: res?.data?.host_user?.id ?? hostUserId,
        userType: res?.data?.host_user?.user_type ?? userType,
      },
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /**
   * DELETE /meeting/instances/:meetingId/participants/:participantId —— 移出成员。
   * 飞书对应接口是 POST /vc/v1/meetings/:meeting_id/kickout，body 为 kickout_users 数组。
   */
  async kickout(session, { meetingId, participantId, userType = 1 } = {}) {
    if (!meetingId) throw new Error('缺少 meetingId');
    if (!participantId) throw new Error('缺少 participantId');
    if (this.isMock) {
      return { meetingId, kickedOut: [{ id: participantId, result: 0 }], fetchedAt: Date.now(), mock: true };
    }

    const res = await this.authedPost(
      session,
      `/open-apis/vc/v1/meetings/${encodeURIComponent(meetingId)}/kickout`,
      { kickout_users: [{ id: participantId, user_type: userType }] },
    );
    return {
      meetingId,
      kickedOut: res?.data?.kickout_results ?? [{ id: participantId }],
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  // ---------------------------------------------------------------- 录制 / 纪要 / 直播

  /** GET /meeting/instances/:meetingId/recording —— 录制列表 */
  async recording(session, { meetingId } = {}) {
    if (!meetingId) throw new Error('缺少 meetingId');
    if (this.isMock) return mockRecording(meetingId);

    const res = await this.authedGet(
      session,
      `/open-apis/vc/v1/meetings/${encodeURIComponent(meetingId)}/recording`,
    );
    const r = res?.data?.recording;
    const recordings = r
      ? [{ id: r.id ?? '', meetingId: r.meeting_id ?? meetingId, url: r.url ?? '', durationSec: toSec(r.duration) }]
      : [];
    return {
      meetingId,
      recordings,
      nextPageToken: null,
      truncated: false,
      note: 'SDK 的 meeting.recording/get 返回单条录制；如需历史录制请用妙记/导出接口',
      limitations: MEETING_LIMITATIONS,
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /**
   * GET /meeting/instances/:meetingId/minutes —— 会议纪要 / 妙记。
   * 先从会议详情拿 note_id，再读纪要详情 + 原始转写（分页，上限 5 页）。
   */
  async minutes(session, { meetingId } = {}) {
    if (!meetingId) throw new Error('缺少 meetingId');
    if (this.isMock) return mockMinutes(meetingId);

    const detail = await this.authedGet(
      session,
      `/open-apis/vc/v1/meetings/${encodeURIComponent(meetingId)}`,
    );
    const noteId = detail?.data?.meeting?.note_id ?? '';
    if (!noteId) {
      return {
        meetingId,
        noteId: null,
        note: null,
        transcript: null,
        artifacts: [],
        minutes: null,
        limitations: ['该会议没有关联纪要（note_id）。仅归属本人的会议支持读取纪要，且需在 90 天内'],
        fetchedAt: Date.now(),
        mock: false,
      };
    }

    const noteRes = await this.authedGet(
      session,
      `/open-apis/vc/v1/notes/${encodeURIComponent(noteId)}`,
    );
    const note = noteRes?.data?.note ?? null;

    // 转写分页：cursor_id -> next_cursor_id，最多 5 页
    const texts = [];
    const paragraphs = [];
    let cursor;
    let hasMore = true;
    let pages = 0;
    while (hasMore && pages < 5) {
      const res = await this.authedGet(
        session,
        `/open-apis/vc/v1/notes/${encodeURIComponent(noteId)}/unified_note_transcript`,
        { format: 'plaintext', page_size: 100, ...(cursor ? { cursor_id: cursor } : {}) },
      );
      const t = res?.data?.transcript ?? {};
      if (t.plain_text) texts.push(t.plain_text);
      if (t.markdown) texts.push(t.markdown);
      paragraphs.push(...(t.structured_transcript_content?.paragraphs ?? []));
      cursor = res?.data?.next_cursor_id ?? '';
      hasMore = Boolean(res?.data?.has_more) && Boolean(cursor);
      pages += 1;
    }

    const artifacts = (note?.artifacts ?? []).map((a) => ({
      type: a.artifact_type,
      docToken: a.doc_token,
      createdMs: toMs(a.create_time),
    }));

    return {
      meetingId,
      noteId,
      note: note
        ? {
            creatorId: note.creator_id ?? '',
            createdMs: toMs(note.create_time),
            sourceType: note.note_source?.source_type ?? '',
          }
        : null,
      transcript: {
        text: texts.join('\n'),
        paragraphs: paragraphs.map((p) => ({
          speaker: p.speaker?.speaker_name ?? '',
          speakMs: p.speak_ms ?? 0,
          sentences: (p.sentences ?? []).map((s) => ({
            text: s.content,
            startMs: s.start_ms ?? 0,
            endMs: s.stop_ms ?? 0,
          })),
        })),
        truncated: hasMore,
      },
      artifacts,
      nextPageToken: hasMore ? cursor : null,
      truncated: hasMore,
      minutes: texts.join('\n') || null,
      limitations: MEETING_LIMITATIONS,
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /**
   * POST /meeting/instances/:meetingId/live —— 设置直播，生成观看入口与邀请信息。
   *
   * 开放平台（含本地 SDK）没有「开启直播 / 推流」接口，会议画面由飞书会议承载。
   * 按飞书 Web 版「直播设置」的交互，把端侧能做的部分做成真功能：主持人配置
   * 直播主题、观看范围、直播密码、是否允许评论，服务端据此产出一份结构化的
   * 观看入口 + 可直接复制/分享的邀请文本，而不是回一句「去客户端开」。
   */
  async live(session, { meetingId, body = {} } = {}) {
    if (!meetingId) throw new Error('缺少 meetingId');

    const topic = String(body.topic ?? body.title ?? '').trim() || '视频会议直播';
    const audience = normalizeAudience(body.audience ?? body.join_permission);
    const password = String(body.password ?? '').trim();
    const allowComment = body.allow_comment != null ? Boolean(body.allow_comment) : true;
    let meetingNo = String(body.meeting_no ?? body.meetingNo ?? '').trim();
    let watchUrl = String(body.meeting_url ?? body.meetingUrl ?? body.watch_url ?? '').trim();
    const eventTopic = String(body.event_title ?? body.eventTitle ?? '').trim();

    // 端上没带会议号/链接时，尽量从会议详情补一次（只读，失败不影响产出）
    if (!meetingNo || !watchUrl) {
      try {
        const detail = this.isMock
          ? null
          : await this.authedGet(session, `/open-apis/vc/v1/meetings/${encodeURIComponent(meetingId)}`);
        const m = detail?.data?.meeting ?? {};
        if (!meetingNo) meetingNo = String(m.meeting_no ?? '').trim();
        if (!watchUrl) watchUrl = String(m.url ?? '').trim();
      } catch (err) {
        log.warn('读取会议详情补足直播信息失败，使用端上带入的数据', err?.message ?? err);
      }
    }
    if (this.isMock) {
      if (!meetingNo) meetingNo = '123456789';
      if (!watchUrl) watchUrl = 'https://example.mock/meet';
    }

    const audienceLabel = AUDIENCE_LABELS[audience];
    const shareText = buildLiveInvite({
      topic, eventTopic, audienceLabel, password, allowComment, meetingNo, watchUrl,
    });

    return {
      meetingId,
      configured: true,
      action: 'invite-generated',
      live: {
        topic,
        audience,
        audienceLabel,
        password,
        allowComment,
        meetingNo,
        watchUrl,
        shareText,
        generatedAt: Date.now(),
      },
      hint: '直播设置已保存并生成观看邀请，复制或分享给观众即可入会观看',
      limitations: LIVE_NOTES,
      fetchedAt: Date.now(),
      mock: this.isMock,
    };
  }

  /**
   * GET /meeting/events —— 可订阅的会议事件类型清单。
   *
   * 事件是推送模型：用 POST /meeting/events/subscribe 真订阅、/unsubscribe 真取消，
   * 之后经事件通道（webhook / WS）扇出到端侧。这里返回可选项与端点，不再回「无历史拉取」的说明。
   */
  async events(session) {
    return {
      eventTypes: MEETING_EVENT_TYPES,
      subscribe: { method: 'POST', path: '/meeting/events/subscribe', body: { event_type: MEETING_EVENT_TYPES[0].type } },
      unsubscribe: { method: 'POST', path: '/meeting/events/unsubscribe', body: { event_type: MEETING_EVENT_TYPES[0].type } },
      receive: {
        webhook: 'POST /events/webhook（公网 HTTPS 回调，3 秒内 ACK，按 event_id 去重）',
        websocket: 'GET /events/ws（本服务事件通道订阅端侧 WS）',
      },
      note: '订阅后由事件通道推送到端侧；取消订阅后停止推送该类事件',
      limitations: MEETING_LIMITATIONS,
      fetchedAt: Date.now(),
      mock: this.isMock,
    };
  }

  /**
   * POST /meeting/events/subscribe|unsubscribe —— 真调用 vc/v1 的会议事件订阅接口。
   * SDK：POST /open-apis/vc/v1/meetings/subscription（data.event_type），
   *      POST /open-apis/vc/v1/meetings/unsubscription（同体）。
   */
  async subscribe(session, { eventType, unsubscribe = false } = {}) {
    const type = String(eventType ?? '').trim();
    if (!type) throw new Error('缺少 event_type');
    if (!MEETING_EVENT_TYPES.some((e) => e.type === type)) throw new Error(`不支持的事件类型：${type}`);
    const hint = unsubscribe
      ? '已取消订阅，后续不再推送该类事件'
      : '订阅成功，后续事件将经事件通道推送到端侧';
    if (this.isMock) {
      return {
        eventType: type,
        label: MEETING_EVENT_TYPES.find((e) => e.type === type)?.label ?? type,
        subscribed: !unsubscribe,
        unsubscribed: unsubscribe,
        hint,
        fetchedAt: Date.now(),
        mock: true,
      };
    }
    const path = unsubscribe
      ? '/open-apis/vc/v1/meetings/unsubscription'
      : '/open-apis/vc/v1/meetings/subscription';
    const res = await this.authedPost(session, path, { event_type: type });
    return {
      eventType: type,
      label: MEETING_EVENT_TYPES.find((e) => e.type === type)?.label ?? type,
      subscribed: !unsubscribe,
      unsubscribed: unsubscribe,
      code: res?.code ?? 0,
      msg: res?.msg ?? '',
      hint,
      fetchedAt: Date.now(),
      mock: false,
    };
  }
}

/** 会议事件：SDK types/index.d.ts 里 vc.meeting.* 可订阅的事件类型 */
const MEETING_EVENT_TYPES = [
  { type: 'vc.meeting.meeting_started_v1', label: '会议开始' },
  { type: 'vc.meeting.meeting_ended_v1', label: '会议结束' },
  { type: 'vc.meeting.participant_meeting_joined_v1', label: '成员入会' },
  { type: 'vc.meeting.participant_meeting_left_v1', label: '成员离会' },
  { type: 'vc.meeting.recording_started_v1', label: '开始录制' },
  { type: 'vc.meeting.recording_ended_v1', label: '结束录制' },
  { type: 'vc.meeting.share_started_v1', label: '开始共享' },
  { type: 'vc.meeting.share_ended_v1', label: '结束共享' },
];

/** 开放能力的真实边界：会议画面由飞书会议承载，接口覆盖预约、会中管理与纪要读取 */
const MEETING_LIMITATIONS = [
  '开放接口覆盖预约、会中管理与纪要读取；会议画面与推流由飞书会议承载',
  '直播以「观看入口 + 邀请信息」形式提供，主持人配置在本端完成',
];

/** 直播：观看范围与说明 */
const AUDIENCE_LABELS = {
  open: '所有人',
  organization: '仅组织内',
  invited: '仅受邀',
};
const LIVE_NOTES = [
  '开放平台没有「开启直播 / 推流」接口，本端不假装已经开播',
  '直播设置与观看邀请真实生成；推流与画面由飞书会议侧完成',
];

function normalizeAudience(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (s === 'organization' || s === 'only_organization' || s === '仅组织内') return 'organization';
  if (s === 'invited' || s === 'only_invited' || s === '仅受邀') return 'invited';
  return 'open';
}

/** 生成可直接复制/分享的直播邀请文本（照飞书 Web 版直播邀请的信息项） */
function buildLiveInvite({ topic, eventTopic, audienceLabel, password, allowComment, meetingNo, watchUrl }) {
  const lines = [`【直播邀请】${topic}`];
  if (eventTopic) lines.push(`关联会议：${eventTopic}`);
  if (meetingNo) lines.push(`会议号：${meetingNo}`);
  if (watchUrl) lines.push(`观看链接：${watchUrl}`);
  lines.push(`观看范围：${audienceLabel}`);
  if (password) lines.push(`直播密码：${password}`);
  lines.push(`允许评论：${allowComment ? '是' : '否'}`);
  lines.push('—— 由飞书空间版生成');
  return lines.join('\n');
}

// ---------------------------------------------------------------- 工具

function normalizeMeeting(m) {
  return {
    id: m.id ?? '',
    topic: m.topic ?? '',
    url: m.url ?? '',
    meetingNo: m.meeting_no ?? '',
    password: m.password ?? '',
    status: m.status ?? 0,
    createdMs: toMs(m.create_time),
    startMs: toMs(m.start_time),
    endMs: toMs(m.end_time),
    host: m.host_user ? { id: m.host_user.id ?? '', userType: m.host_user.user_type ?? 0 } : null,
    participantCount: Number(m.participant_count ?? 0),
    participantCountAccumulated: Number(m.participant_count_accumulated ?? 0),
    participants: (m.participants ?? []).map(normalizeParticipant),
    ability: m.ability
      ? {
          video: Boolean(m.ability.use_video),
          audio: Boolean(m.ability.use_audio),
          shareScreen: Boolean(m.ability.use_share_screen),
          recording: Boolean(m.ability.use_recording),
        }
      : null,
    noteId: m.note_id ?? '',
  };
}

function normalizeParticipant(p) {
  return {
    id: p.id ?? '',
    userType: p.user_type ?? 0,
    isHost: Boolean(p.is_host),
    isCohost: Boolean(p.is_cohost),
    isExternal: Boolean(p.is_external),
    status: p.status ?? 0,
    firstJoinMs: toMs(p.first_join_time),
    finalLeaveMs: toMs(p.final_leave_time),
    durationSec: toSec(p.in_meeting_duration),
  };
}

function toSec(v) {
  if (v == null || v === '') return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function toMs(v) {
  if (v == null || v === '') return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e12 ? n * 1000 : n;
}

// ------------------------------------------------------------------ mock

function mockReserve(body) {
  const startMs = Number(body.start_ms ?? Date.now());
  const endMs = Number(body.end_ms ?? startMs + 3600 * 1000);
  return {
    reserved: true,
    meeting: {
      id: 'mock-meeting-1',
      title: body.summary ?? body.topic ?? '视频会议（mock）',
      startMs,
      endMs,
      allDay: false,
      location: '',
      organizer: '张瑾',
      status: 'confirmed',
      description: body.description ?? '',
      reminders: [],
      recurrence: '',
      attendees: [],
      vchat: { vcType: 'vc', meetingUrl: 'https://example.mock/meet', meetingNo: '987654321' },
      meetingNo: '987654321',
      meetingUrl: 'https://example.mock/meet',
    },
    eventId: 'mock-reserve-event',
    calendarId: 'mock-primary',
    limitations: MEETING_LIMITATIONS,
    fetchedAt: Date.now(),
    mock: true,
  };
}

function mockInstancesByNo(meetingNo) {
  return {
    meetingNo,
    // 长 meeting_id 与 9 位会议号是两种东西，mock 里也照真结构给出，端侧才能练完整链路。
    briefs: [
      { id: '6911188411932033028', meetingNo, topic: '空间版需求评审（mock）' },
      { id: '7011031045899354115', meetingNo, topic: '项目例会（mock · 历史场）' },
    ],
    hasMore: false,
    nextPageToken: null,
    note: 'mock：两场可管理的会议实例',
    limitations: MEETING_LIMITATIONS,
    fetchedAt: Date.now(),
    mock: true,
  };
}

function mockInstance(meetingId) {
  const now = Date.now();
  return {
    meeting: {
      id: meetingId,
      topic: '空间版需求评审（mock）',
      url: 'https://example.mock/meet',
      meetingNo: '123456789',
      password: '',
      status: 1,
      createdMs: now - 7200_000,
      startMs: now - 3600_000,
      endMs: now - 1800_000,
      host: { id: 'ou_mock_1', userType: 1 },
      participantCount: 3,
      participantCountAccumulated: 3,
      participants: [
        { id: 'ou_mock_1', userType: 1, isHost: true, isCohost: false, isExternal: false, status: 1, firstJoinMs: now - 3550_000, finalLeaveMs: now - 1820_000, durationSec: 1730 },
        { id: 'ou_mock_2', userType: 1, isHost: false, isCohost: false, isExternal: false, status: 1, firstJoinMs: now - 3500_000, finalLeaveMs: now - 1850_000, durationSec: 1650 },
      ],
      ability: { video: true, audio: true, shareScreen: true, recording: true },
      noteId: 'mock-note-1',
    },
    relatedArtifacts: { noteDocToken: 'mock-doc-token', verbatimDocToken: 'mock-verbatim-token' },
    limitations: ['mock 模式：会议详情只能查本人归属的会议，且仅支持最近 90 天'],
    fetchedAt: Date.now(),
    mock: true,
  };
}

function mockParticipants(meetingId) {
  const now = Date.now();
  return {
    meetingId,
    participants: [
      { id: 'ou_mock_1', userType: 1, isHost: true, isCohost: false, isExternal: false, status: 1, firstJoinMs: now - 3550_000, finalLeaveMs: now - 1820_000, durationSec: 1730 },
      { id: 'ou_mock_2', userType: 1, isHost: false, isCohost: false, isExternal: false, status: 1, firstJoinMs: now - 3500_000, finalLeaveMs: now - 1850_000, durationSec: 1650 },
      { id: 'ou_mock_3', userType: 1, isHost: false, isCohost: true, isExternal: false, status: 1, firstJoinMs: now - 3400_000, finalLeaveMs: now - 1900_000, durationSec: 1500 },
    ],
    nextPageToken: null,
    truncated: false,
    note: 'mock 模式：数据来自会议详情 with_participants',
    limitations: MEETING_LIMITATIONS,
    fetchedAt: Date.now(),
    mock: true,
  };
}

function mockRecording(meetingId) {
  return {
    meetingId,
    recordings: [
      { id: 'mock-rec-1', meetingId, url: 'https://example.mock/recording', durationSec: 1800 },
    ],
    nextPageToken: null,
    truncated: false,
    note: 'mock 模式：SDK 的 meeting.recording/get 返回单条录制',
    limitations: MEETING_LIMITATIONS,
    fetchedAt: Date.now(),
    mock: true,
  };
}

function mockMinutes(meetingId) {
  const now = Date.now();
  return {
    meetingId,
    noteId: 'mock-note-1',
    note: { creatorId: 'ou_mock_1', createdMs: now - 1800_000, sourceType: 'meeting' },
    transcript: {
      text: '（mock 妙记转写）\n张瑾：我们先过一下空间版的日程展示方案。\n李娜：日历接口已经打通，会议预约也能在日历里看到。',
      paragraphs: [
        {
          speaker: '张瑾',
          speakMs: 12000,
          sentences: [
            { text: '我们先过一下空间版的日程展示方案。', startMs: 0, endMs: 8000 },
          ],
        },
        {
          speaker: '李娜',
          speakMs: 15000,
          sentences: [
            { text: '日历接口已经打通，会议预约也能在日历里看到。', startMs: 9000, endMs: 20000 },
          ],
        },
      ],
      truncated: false,
    },
    artifacts: [{ type: 1, docToken: 'mock-doc-token', createdMs: now - 1800_000 }],
    nextPageToken: null,
    truncated: false,
    minutes: '（mock 妙记转写）\n张瑾：我们先过一下空间版的日程展示方案。\n李娜：日历接口已经打通，会议预约也能在日历里看到。',
    limitations: MEETING_LIMITATIONS,
    fetchedAt: Date.now(),
    mock: true,
  };
}
