import { createLogger } from '../../lib/logger.js';
import { FeishuError, feishuRequest } from '../../feishu/http.js';
import { createStore } from '../../lib/store.js';

const log = createLogger('im');

/** 群列表最多翻 5 页 = 500 个，超过就 truncated 标记 */
const MAX_PAGES = 5;
const enc = (v) => encodeURIComponent(String(v));

/** 受限并发遍历：补数据时不要一次打几十个接口 */
async function mapLimited(list, limit, fn) {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (cursor < list.length) {
      const item = list[cursor++];
      await fn(item);
    }
  });
  await Promise.all(workers);
}

/** 把 content 统一成对象：对象直接用，JSON 字符串解析，普通文本包成 { text } */
function normalizeContent(content, msgType = 'text') {
  let value = content;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      value = { text: value };
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    value = { text: String(value ?? '') };
  }
  return value;
}

/** 解析 body.content（JSON 字符串）成对象，失败给空对象 */
function parseContent(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

/** text 的 body.content 是 JSON 字符串；post（富文本）要多层拼，取不到就退回类型名 */
function extractText(m) {
  const type = m.msg_type ?? 'text';
  let content = m.body?.content ?? '';
  try {
    content = JSON.parse(content);
  } catch {
    return String(content).slice(0, 200);
  }

  if (type === 'text') return content?.text ?? '';
  if (type === 'post') {
    const blocks = content?.content ?? content?.zh_cn?.content ?? [];
    return blocks
      // 一行一段：飞书桌面端富文本就是按行分段，flat 会把所有段落连成一行
      .map((row) =>
        (row ?? [])
          .map((n) => {
            // @ 节点没有 text，真名在 user_name 里
            if (n?.tag === 'at') return `@${n?.user_name ?? ''}`;
            // emotion 节点没有 text，只有 emoji_type，翻成 [SMILE] 交给端侧查表
            if (n?.tag === 'emotion') return `[${n?.emoji_type ?? '表情'}]`;
            return n?.text ?? '';
          })
          .join(''),
      )
      .join('\n')
      .slice(0, 1000);
  }
  if (type === 'image') return '[图片]';
  if (type === 'file') return `[文件] ${content?.file_name ?? ''}`.trim();
  if (type === 'audio') return '[语音]';
  if (type === 'media') return '[视频]';
  if (type === 'sticker') return '[表情]';
  // 名片消息 content 里只有一个 user_id / chat_id，名字由端侧用通讯录补
  if (type === 'share_user') return '[个人名片]';
  if (type === 'share_chat') return '[群名片]';
  // 交互卡片：会话列表预览用真实标题 + 正文摘要，不再是一个 `[interactive]` 类型名
  if (type === 'interactive') {
    const card = extractCard(m);
    const summary = [
      card?.title,
      ...(card?.blocks ?? [])
        .filter((b) => ['text', 'field', 'note'].includes(b.kind))
        .map((b) => [b.label, b.text].filter(Boolean).join(' ')),
    ]
      .filter(Boolean)
      .join(' · ');
    return summary ? summary.slice(0, 200) : '[卡片]';
  }
  // 系统提示（入群/退群/撤回）飞书给的是 { template, to_chatters, from_user }，
  // 直接翻成人话，端侧居中灰字显示；字段本身仍然原样透传
  if (type === 'system') {
    const template = String(content?.template ?? '');
    const names = [...(content?.from_user ?? []), ...(content?.to_chatters ?? [])]
      .filter(Boolean)
      .join('、');
    if (!template) return '[系统消息]';
    if (/joined/i.test(template)) return names ? `${names} 加入了群聊` : '有成员加入了群聊';
    if (/left|quit|removed/i.test(template)) return names ? `${names} 退出了群聊` : '有成员退出了群聊';
    if (/recall|revoke/i.test(template)) return '这条消息已被撤回';
    return names ? `${names} ${template}` : template;
  }
  return `[${type}]`;
}

/** 卡片里的文本节点：可能是字符串、{ tag: plain_text|lark_md, content|text }，或节点数组 */
function plainText(node) {
  if (node == null) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(plainText).filter(Boolean).join('');
  return String(node.content ?? node.text ?? '');
}

/**
 * lark_md / markdown 的轻量扁平化。
 * 卡片正文里的 `**加粗**`、`[文字](url)` 在纯 Text 里只是一串符号，飞书桌面端会渲染成
 * 加粗与可点链接。这里去掉标记但保留文字，并把第一个链接抽出来交给端侧挂回锚文本。
 */
function flattenMd(raw) {
  let text = String(raw ?? '');
  let href = '';
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => {
    if (!href) href = url;
    return label;
  });
  text = text.replace(/\*\*(.+?)\*\*/g, '$1').replace(/(^|\s)\*(.+?)\*/g, '$1$2');
  text = text.replace(/^\s*#{1,6}\s+/gm, '');
  return { text: text.trim(), href };
}

/**
 * 交互卡片（msg_type=interactive）结构化成一张扁平的块列表。
 *
 * 实测（2026-11-20 live）：飞书开放接口**回读**卡片时，body.content 已经不是发送时的
 * JSON DSL，而是被拍平成类似 post 的结构：
 *   { title: "标题\n副标题",
 *     elements: [[{tag:text|a|at|emotion|hr|note|button|img}, ...], ...] }
 *  · `a` 节点仍带 href，跟 post 一样由 extractLinks 抽成锚点；
 *  · `button` 只回 text/type，**跳转 url 不返回**，所以按钮如实做成不可点的标签；
 *  · 2.0 卡片（schema:2.0）回读只给一张 img_v3 占位图 +「请升级至最新版本客户端」，
 *    原始元素拿不到，这是开放接口的限制，不是端侧没解析；
 *  · 图片键字段回读是 `image_key`（发送时是 img_key）。
 * 下面同时兼容少数仍返回原始 DSL（header + elements:[{tag:div,...}]）的来源，
 * 不认识的 tag 原样透出 kind=unknown，不把卡片伪装成一条空消息。
 */
function extractCard(m) {
  if ((m.msg_type ?? 'text') !== 'interactive') return null;
  const raw = parseContent(m.body?.content);
  // 少数来源会把整张卡片再包一层 { card: {...} }
  const card = raw?.card && typeof raw.card === 'object' ? raw.card : raw;
  if (!card || typeof card !== 'object') return null;

  const titleLine = String(card.title ?? plainText(card.header?.title) ?? '');
  const nl = titleLine.indexOf('\n');
  const title = (nl >= 0 ? titleLine.slice(0, nl) : titleLine).trim();
  const subtitle = (nl >= 0 ? titleLine.slice(nl + 1) : plainText(card.header?.subtitle)).trim();
  const template = String(card.header?.template ?? card.template ?? '');

  let elements = card.elements ?? card.body?.elements;
  if (!Array.isArray(elements)) {
    const i18n = card.i18n_elements ?? card.body?.i18n_elements ?? {};
    elements = i18n.zh_cn ?? i18n.zh_CN ?? i18n.en_us ?? (Array.isArray(i18n) ? i18n : []);
  }
  if (!Array.isArray(elements)) elements = [];

  const blocks = [];
  let pending = '';
  const flush = () => {
    const flat = flattenMd(pending);
    if (flat.text) blocks.push({ kind: 'text', text: flat.text, href: flat.href });
    pending = '';
  };

  const handleNode = (n, depth = 0) => {
    if (!n || typeof n !== 'object' || depth > 4 || blocks.length >= 60) return;
    const tag = String(n.tag ?? '');
    switch (tag) {
      case 'text':
      case 'plain_text':
      case 'lark_md':
      case 'markdown':
        pending += String(n.text ?? n.content ?? '');
        break;
      case 'a':
        pending += String(n.text ?? n.content ?? ''); // href 由 extractLinks 抽走
        break;
      case 'at':
        pending += `@${String(n.user_name ?? n.text ?? '')}`;
        break;
      case 'emotion':
        pending += `[${String(n.emoji_type ?? '表情')}]`;
        break;
      case 'hr':
        flush();
        blocks.push({ kind: 'divider', text: '' });
        break;
      case 'note': {
        flush();
        const t = flattenMd(plainText(n.elements ?? n.text ?? n.content)).text;
        if (t) blocks.push({ kind: 'note', text: t });
        break;
      }
      case 'button': {
        flush();
        const label = plainText(n.text ?? n.content) || String(n.text ?? '');
        // 回读不含跳转地址，不做「点了没反应」的假按钮
        if (label) blocks.push({ kind: 'button', text: label });
        break;
      }
      case 'img': {
        flush();
        blocks.push({
          kind: 'image',
          text: plainText(n.alt ?? n.title),
          imageKey: String(n.image_key ?? n.img_key ?? n.imgKey ?? ''),
        });
        break;
      }
      // —— 以下为原始卡片 DSL 的兜底 ——
      case 'div': {
        flush();
        if (Array.isArray(n.fields) && n.fields.length) {
          for (const f of n.fields) {
            const lines = flattenMd(plainText(f?.text ?? f?.content)).text.split('\n').filter(Boolean);
            blocks.push({ kind: 'field', label: lines[0] ?? '', text: lines.slice(1).join(' ') });
          }
        } else {
          pending += plainText(n.text ?? n.content);
          flush();
        }
        break;
      }
      case 'action':
        flush();
        for (const a of n.actions ?? []) handleNode(a, depth + 1);
        break;
      case 'column_set':
      case 'columns':
        flush();
        for (const col of n.columns ?? []) handleNode(col, depth + 1);
        break;
      case 'column':
        flush();
        for (const el of n.elements ?? []) handleNode(el, depth + 1);
        break;
      default:
        flush();
        blocks.push({ kind: 'unknown', tag, text: '' });
    }
  };

  for (const row of elements) {
    if (Array.isArray(row)) {
      // 回读结构：一行由多个节点拼成一段文字
      for (const n of row) handleNode(n);
      flush();
    } else {
      handleNode(row);
      flush();
    }
  }
  return { title, subtitle, template, blocks };
}

/** post 的标题：飞书桌面端是加粗单独一行，正文另起 */
function extractTitle(m) {
  if ((m.msg_type ?? 'text') !== 'post') return '';
  const content = parseContent(m.body?.content);
  return String(content?.title ?? content?.zh_cn?.title ?? '');
}

/**
 * post 里带 href 的锚点。正文已经拍平成纯文本，href 只能按「锚文本」挂回去，
 * 所以这里把 text 一起给端侧，端侧在正文里找这段文字加可点链接。
 */
function extractLinks(m) {
  const type = m.msg_type ?? 'text';
  if (type !== 'post' && type !== 'interactive') return [];
  const content = parseContent(m.body?.content);
  // post 是 content.content，卡片回读是 elements（拍平后同样是「行 → 节点」）
  const blocks = content?.content ?? content?.zh_cn?.content ?? content?.elements ?? [];
  const out = [];
  const visit = (node, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 4) return;
    const href = String(node?.href ?? '');
    if (href) {
      const text = String(node?.text ?? '');
      if (!out.some((x) => x.href === href && x.text === text)) out.push({ text, href });
    }
    // note 里的链接也要能点
    for (const child of node?.elements ?? []) visit(child, depth + 1);
  };
  for (const row of blocks) {
    if (Array.isArray(row)) for (const node of row) visit(node);
    else visit(row);
  }
  return out;
}

/**
 * @ 的人名表。
 *
 * 文本消息的正文里是 `@_user_1` 占位符（@所有人是 `@_all`），真名在 `mentions` 里；
 * 富文本（post）正文里已经是 `@真名`，所以 key 直接给 `@真名`，端侧按字面量高亮。
 * 端侧拿到这张表才能把占位符换成真名，否则气泡里会直接显示 `@_user_1`。
 */
function extractMentions(m) {
  const type = m.msg_type ?? 'text';
  const content = parseContent(m.body?.content);
  if (type === 'text') {
    const list = Array.isArray(content?.mentions) ? content.mentions : [];
    return list
      .map((x) => ({
        key: String(x?.key ?? ''),
        name: String(x?.name ?? ''),
        // id 有时是字符串，有时是 { open_id, user_id, union_id } 对象
        openId: String(x?.id?.open_id ?? (typeof x?.id === 'string' ? x.id : '')),
      }))
      .filter((x) => x.key);
  }
  if (type === 'post' || type === 'interactive') {
    const blocks = content?.content ?? content?.zh_cn?.content ?? content?.elements ?? [];
    const out = [];
    for (const row of blocks) {
      for (const node of Array.isArray(row) ? row : [row]) {
        if (node?.tag !== 'at') continue;
        const name = String(node?.user_name ?? '');
        if (!name) continue;
        const key = `@${name}`;
        if (out.some((x) => x.key === key)) continue;
        out.push({ key, name, openId: String(node?.user_id ?? '') });
      }
    }
    return out;
  }
  return [];
}

/**
 * 即时消息子系统。
 *
 * API 路径与 HTTP 方法均已对照本地 SDK @larksuiteoapi/node-sdk 核实：
 *  - 群列表 GET    /open-apis/im/v1/chats
 *  - 群详情 GET    /open-apis/im/v1/chats/:chat_id
 *  - 群公告 GET    /open-apis/im/v1/chats/:chat_id/announcement
 *  - 群成员 GET    /open-apis/im/v1/chats/:chat_id/members
 *  - 消息列表 GET  /open-apis/im/v1/messages?container_id_type=chat
 *  - 发消息 POST   /open-apis/im/v1/messages?receive_id_type=...
 *  - 回复 POST     /open-apis/im/v1/messages/:message_id/reply
 *  - 已读 GET      /open-apis/im/v1/messages/:message_id/read_users
 *  - 表情列表 GET  /open-apis/im/v1/messages/:message_id/reactions
 *  - 加表情 POST   /open-apis/im/v1/messages/:message_id/reactions
 *  - 撤回 DELETE   /open-apis/im/v1/messages/:message_id
 *  - 加急 PATCH    /open-apis/im/v1/messages/:message_id/urgent_{app|phone|sms}
 */
export class ImService {
  constructor({ auth, cfg }) {
    this.auth = auth;
    this.cfg = cfg;
    // 已读标记：飞书开放接口不提供「会话未读数」，只能自己记「读到哪了」，
    // 再按时间区间统计之后有多少条别人发的消息。{ openId: { chatId: ms } }
    this.read = createStore('im-read', { cfg });
    // 定时消息：飞书没有「定时发送」开放接口，只能在中继里排队，到点用当前登录态发。
    // 键是 jobId，值是 { token, chatId, text, sendAt, createdAt }。
    this.scheduled = createStore('im-scheduled', { cfg });
    this.schedTimer = setInterval(() => {
      this.flushScheduled().catch((err) => log.warn(`定时消息扫描失败：${err.message}`));
    }, 10_000);
    // 不因为这条定时器让进程挂住（测试脚本里 require 后能自己退出）
    this.schedTimer.unref?.();
  }

  /** 定时消息列表：只给 chatId / 时间 / 文本，token 不出中继 */
  scheduledList(chatId) {
    const items = this.scheduled
      .entries()
      .map(([id, job]) => ({ id, ...job }))
      .filter((job) => (chatId ? job.chatId === chatId : true))
      .sort((a, b) => a.sendAt - b.sendAt)
      .map(({ token, ...rest }) => rest);
    return { items, fetchedAt: Date.now() };
  }

  /**
   * 排一条定时消息。POST /im/scheduled {chat_id, text, send_at}
   * send_at 是毫秒时间戳，必须比现在至少晚 1 秒，否则调用方的时间算错了。
   */
  scheduleMessage(session, input) {
    const opts = input ?? {};
    const chatId = String(opts.chat_id ?? opts.chatId ?? '');
    const text = String(opts.text ?? '').trim();
    const sendAt = Number(opts.send_at ?? opts.sendAt ?? 0);
    if (!chatId) throw new Error('缺少 chat_id');
    if (!text) throw new Error('缺少 text');
    if (!Number.isFinite(sendAt) || sendAt < Date.now() + 1000) {
      throw new Error('发送时间必须晚于当前时间');
    }

    const id = `sch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    this.scheduled.set(id, {
      token: session.token,
      chatId,
      text,
      sendAt,
      createdAt: Date.now(),
    });
    log.debug(`排定定时消息 id=${id} chat=${chatId} at=${new Date(sendAt).toISOString()}`);
    return { ok: true, id, chatId, sendAt };
  }

  /** 取消一条还没发出的定时消息 */
  cancelScheduled(id) {
    if (!id) throw new Error('缺少 id');
    const job = this.scheduled.get(id);
    if (!job) return { ok: false, id, reason: 'not_found' };
    this.scheduled.delete(id);
    return { ok: true, id };
  }

  /**
   * 扫一遍队列，把到点的发出去。
   * 登录态已过期就没法发了——直接把任务丢掉并记录，避免每次扫描都重试。
   */
  async flushScheduled() {
    const now = Date.now();
    for (const [id, job] of this.scheduled.entries()) {
      if (Number(job.sendAt) > now) continue;
      const session = this.auth.getSessionByToken(job.token);
      if (!session) {
        this.scheduled.delete(id);
        log.warn(`定时消息放弃 id=${id}：登录态已失效`);
        continue;
      }
      try {
        await this.send(session, { chat_id: job.chatId, text: job.text });
        log.info(`定时消息已发出 id=${id} chat=${job.chatId}`);
      } catch (err) {
        log.warn(`定时消息发送失败 id=${id}：${err.message}`);
      }
      this.scheduled.delete(id);
    }
  }

  /** 读标记按 openId 分键；拿不到 openId 时退化成一个固定桶 */
  readKey(session) {
    return session?.openId || session?.userId || 'anon';
  }

  lastReadMs(session, chatId) {
    const all = this.read.get(this.readKey(session), {}) ?? {};
    return Number(all[chatId] ?? 0) || 0;
  }

  /** POST /im/chats/:chatId/read —— 打开会话时把读标记推到 now */
  markRead(session, chatId, atMs) {
    if (!chatId) throw new Error('缺少 chat_id');
    const key = this.readKey(session);
    const all = { ...(this.read.get(key, {}) ?? {}) };
    const now = Date.now();
    const at = Math.max(Number(all[chatId]) || 0, Math.min(Number(atMs) > 0 ? Number(atMs) : now, now));
    all[chatId] = at;
    this.read.set(key, all);
    return { ok: true, chatId, lastReadMs: at, fetchedAt: Date.now() };
  }

  get isMock() {
    return this.cfg.mock || this.cfg.mockModules?.has('im');
  }

  /** 统一带用户 access token 调飞书 */
  async authed(session, method, path, { query, body } = {}) {
    const token = await this.auth.getFreshAccessToken(session);
    return feishuRequest(`${this.cfg.openBase}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}` },
      ...(query ? { query } : {}),
      ...(body !== undefined ? { body } : {}),
    });
  }

  async groupBotToken(session, chatId) {
    if (!session?.tenantKey || !/^oc_[a-zA-Z0-9]+$/.test(chatId)) {
      throw new FeishuError('机器人聊天仅支持飞书群聊');
    }

    const path = `/open-apis/im/v1/chats/${enc(chatId)}`;
    const membership = `${path}/members/is_in_chat`;
    const user = await this.authed(session, 'GET', membership);
    if (user.data?.is_in_chat !== true) {
      throw new FeishuError('你需要先加入该群，才能使用机器人聊天');
    }

    const chat = await this.authed(session, 'GET', path, { query: { user_id_type: 'open_id' } });
    if (!['group', 'topic'].includes(chat.data?.chat_mode)) {
      throw new FeishuError('机器人聊天仅支持飞书群聊');
    }

    const token = await this.auth.storeTokens.getTenantToken(session.tenantKey);
    const bot = await feishuRequest(`${this.cfg.openBase}${membership}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (bot.data?.is_in_chat !== true) {
      throw new FeishuError('请先在飞书中将飞书空间版机器人添加到该群');
    }
    return token;
  }

  /** 创建群使用飞书应用身份，群主取当前会话身份。 */
  async createChat(session, input = {}) {
    const owner = session?.openId;
    const name = String(input.name ?? '').trim();
    const description = String(input.description ?? '').trim();
    const visibility = input.visibility ?? 'private';
    const messageType = input.messageType ?? 'chat';
    const requestId = String(input.requestId ?? '').trim();
    if (!owner || !name) throw new Error('缺少登录用户或群名称');
    if (!['private', 'public'].includes(visibility) || !['chat', 'thread'].includes(messageType)) {
      throw new Error('不支持的群聊类型');
    }
    if (!/^[a-zA-Z0-9-]{1,50}$/.test(requestId)) throw new Error('缺少有效的建群请求编号');
    if (!Array.isArray(input.memberIds ?? [])) throw new Error('成员列表格式不正确');
    const members = [...new Set(input.memberIds ?? [])].filter(id => id !== owner);
    if (members.length > 49 || members.some(id => typeof id !== 'string' || !id.startsWith('ou_'))) {
      throw new Error('请选择有效的组织成员，最多 49 位');
    }
    if (this.isMock) {
      return { chat: { chatId: `mk-created-${requestId}`, name, description, chatMode: 'group' }, mock: true };
    }
    const tenant = await this.auth.tenantInfo(session);
    if (!session.tenantKey || tenant.tenantKey !== session.tenantKey) throw new Error('应用和当前用户所属机构不一致');
    const token = await this.auth.getTenantAccessToken();
    const res = await feishuRequest(`${this.cfg.openBase}/open-apis/im/v1/chats`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      query: { user_id_type: 'open_id', uuid: requestId },
      body: {
        name, description, owner_id: owner, user_id_list: [owner, ...members],
        chat_mode: 'group', chat_type: visibility, group_message_type: messageType,
      },
    });
    const group = res?.data ?? {};
    if (!group.chat_id) throw new Error('飞书没有返回新群的 ID');
    return {
      chat: {
        chatId: group.chat_id, name: group.name ?? name, description: group.description ?? description,
        external: Boolean(group.external), avatar: group.avatar ?? '', chatMode: group.chat_mode ?? 'group',
      },
      mock: false,
    };
  }

  /** GET /im/chats —— 我所在的群，翻页取全 */
  async chats(session) {
    if (this.isMock) return mockChats();

    const raw = [];
    let pageToken;
    let hasMore = true;
    for (let page = 0; hasMore && page < MAX_PAGES; page++) {
      const res = await this.authed(session, 'GET', '/open-apis/im/v1/chats', {
        query: {
          page_size: 100,
          user_id_type: 'open_id',
          sort_type: 'ByCreateTimeAsc',
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      });
      raw.push(...(res?.data?.items ?? []));
      pageToken = res?.data?.page_token ?? '';
      hasMore = Boolean(res?.data?.has_more) && Boolean(pageToken);
    }

    const items = raw
      .map((c) => ({
        chatId: c.chat_id ?? '',
        name: (c.name ?? '').trim() || '（未命名群）',
        description: c.description ?? '',
        external: Boolean(c.external),
        // 飞书群列表本来就返回这些字段，透传不加工
        avatar: c.avatar ?? '',
        chatMode: c.chat_mode ?? '',
        memberCount: Number(c.member_count ?? 0) || 0,
        lastReadMs: this.lastReadMs(session, c.chat_id ?? ''),
        unread: 0,
      }))
      .filter((c) => c.chatId);

    if (this.cfg.appType === 'store') {
      return { items, truncated: hasMore, fetchedAt: Date.now(), mock: false };
    }

    // 群列表接口不返回最近一条消息，端侧列表要显示预览和时间；
    // 中继按群补拉一条（并发 4，失败的群保留空预览，不影响整个列表）
    await mapLimited(items, 4, async (chat) => {
      try {
        const res = await this.authed(session, 'GET', '/open-apis/im/v1/messages', {
          query: {
            container_id_type: 'chat',
            container_id: chat.chatId,
            page_size: 1,
            sort_type: 'ByCreateTimeDesc',
          },
        });
        const m = res?.data?.items?.[0];
        if (m) {
          chat.latest = {
            ...m,
            id: m.message_id ?? '',
            senderId: m.sender?.id ?? '',
            msgType: m.msg_type ?? 'text',
            text: extractText(m),
            createMs: Number(m.create_time ?? 0) || 0,
          };
          chat.latestMs = chat.latest.createMs;
          chat.latestText = chat.latest.text;
        }
      } catch (err) {
        log.debug(`群预览拉取失败 chat=${chat.chatId}：${err?.message ?? err}`);
      }

      // 只在这条群确实比读标记新时才多打一次接口，平时列表不产生额外请求
      if (chat.lastReadMs > 0 && chat.latestMs > chat.lastReadMs) {
        try {
          let cursor = '';
          let count = 0;
          const seen = new Set();
          do {
            const { data } = await this.authed(session, 'GET', '/open-apis/im/v1/messages', {
              query: {
                container_id_type: 'chat', container_id: chat.chatId,
                start_time: String(Math.floor(chat.lastReadMs / 1000)), page_size: 50,
                sort_type: 'ByCreateTimeAsc', ...(cursor ? { page_token: cursor } : {}),
              },
            });
            for (const msg of data?.items ?? []) {
              if (Number(msg.create_time) > chat.lastReadMs && msg.sender?.id !== session.openId &&
                  msg.sender?.sender_type !== 'system' && msg.msg_type !== 'system' && !msg.deleted) count++;
            }
            cursor = data?.has_more ? data.page_token : '';
            if (seen.has(cursor)) break;
            seen.add(cursor);
          } while (cursor && count < 100);
          chat.unread = Math.min(count, 100);
        } catch (err) {
          log.debug(`未读数统计失败 chat=${chat.chatId}：${err?.message ?? err}`);
        }
      }
    });

    log.debug(`群 ${items.length} 个（has_more=${hasMore}）`);
    return { items, truncated: hasMore, fetchedAt: Date.now(), mock: false };
  }

  /** GET /im/chats/:chatId —— 群详情（含群公告）。公告读不到不影响基本信息 */
  async chatDetail(session, chatId) {
    if (!chatId) throw new Error('缺少 chat_id');
    if (this.isMock) return mockChatDetail(chatId);

    const [infoRes, annRes] = await Promise.all([
      this.authed(session, 'GET', `/open-apis/im/v1/chats/${enc(chatId)}`, {
        query: { user_id_type: 'open_id' },
      }),
      this.readAnnouncement(session, chatId).catch((err) => {
        log.debug(`群公告读取失败 chat=${chatId}：${err?.message ?? err}`);
        return null;
      }),
    ]);

    const c = infoRes?.data ?? {};
    const ann = annRes ?? {};
    return {
      chatId: c.chat_id ?? chatId,
      name: (c.name ?? '').trim() || '（未命名群）',
      description: c.description ?? '',
      chatType: c.chat_type ?? '',
      // ALL_MEMBERS = 全员群，端侧头部据此显示「全员」标签
      chatTag: c.chat_tag ?? '',
      external: Boolean(c.external),
      memberCount: Number(c.member_count ?? 0) || 0,
      ownerId: c.owner_id ?? '',
      announcement: {
        available: Boolean(annRes),
        revision: ann.revision ?? '',
        ownerId: ann.owner_id ?? '',
        createMs: Number(ann.create_time ?? 0) || 0,
        updateMs: Number(ann.update_time ?? 0) || 0,
        content: ann.blocks ?? ann.content ?? (annRes ? ann : null),
      },
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /**
   * 群设置。GET /im/chats/:chatId/settings
   *
   * 飞书把「群设置」拆成两处：群信息的权限字段在 chats/:chat_id，
   * 发言权限单独一个 moderation 接口。合成一份给端侧，少打一次来回。
   */
  async chatSettings(session, chatId) {
    if (!chatId) throw new Error('缺少 chat_id');
    if (this.isMock) return mockChatSettings(chatId);

    const [infoRes, modRes] = await Promise.all([
      this.authed(session, 'GET', `/open-apis/im/v1/chats/${enc(chatId)}`, {
        query: { user_id_type: 'open_id' },
      }),
      this.authed(session, 'GET', `/open-apis/im/v1/chats/${enc(chatId)}/moderation`).catch(
        (err) => {
          log.debug(`群发言权限读取失败 chat=${chatId}：${err?.message ?? err}`);
          return null;
        },
      ),
    ]);

    const c = infoRes?.data ?? {};
    const m = modRes?.data ?? {};
    return {
      chatId: c.chat_id ?? chatId,
      name: (c.name ?? '').trim() || '（未命名群）',
      description: c.description ?? '',
      avatar: c.avatar ?? '',
      ownerId: c.owner_id ?? '',
      chatTag: c.chat_tag ?? '',
      chatType: c.chat_type ?? '',
      chatStatus: c.chat_status ?? '',
      external: Boolean(c.external),
      memberCount: Number(c.member_count ?? c.user_count ?? 0) || 0,
      userCount: Number(c.user_count ?? 0) || 0,
      botCount: Number(c.bot_count ?? 0) || 0,
      settings: {
        addMemberPermission: c.add_member_permission ?? '',
        atAllPermission: c.at_all_permission ?? '',
        editPermission: c.edit_permission ?? '',
        pinManageSetting: c.pin_manage_setting ?? '',
        videoConferenceSetting: c.video_conference_setting ?? '',
        urgentSetting: c.urgent_setting ?? '',
        shareCardPermission: c.share_card_permission ?? '',
        hideMemberCountSetting: c.hide_member_count_setting ?? '',
        joinMessageVisibility: c.join_message_visibility ?? '',
        leaveMessageVisibility: c.leave_message_visibility ?? '',
        membershipApproval: c.membership_approval ?? '',
        groupMessageType: c.group_message_type ?? '',
        // 发言权限：moderation 接口优先，群信息里的 moderation_permission 兜底
        moderationSetting: m.moderation_setting ?? c.moderation_permission ?? '',
        moderationAvailable: Boolean(modRes),
      },
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /**
   * 更新群设置。PUT /im/chats/:chatId/settings
   *
   * 只放行飞书文档里支持的字段：端上传来什么就转什么的话，
   * 拼错一个 key 会被飞书整单拒掉，还看不出是哪个字段的问题。
   */
  async updateChatSettings(session, chatId, patch = {}) {
    if (!chatId) throw new Error('缺少 chat_id');
    if (this.isMock) return { chatId, ok: true, applied: patch, mock: true };

    const allowed = [
      'name',
      'description',
      'avatar',
      'owner_id',
      'add_member_permission',
      'at_all_permission',
      'edit_permission',
      'pin_manage_setting',
      'video_conference_setting',
      'urgent_setting',
      'share_card_permission',
      'hide_member_count_setting',
      'join_message_visibility',
      'leave_message_visibility',
      'membership_approval',
      'group_message_type',
      'moderation_permission',
    ];
    const body = {};
    for (const key of allowed) {
      if (patch[key] !== undefined && patch[key] !== null && patch[key] !== '') {
        body[key] = patch[key];
      }
    }
    if (!Object.keys(body).length) throw new Error('没有要更新的字段');
    if (body.owner_id) body.user_id_type = 'open_id';

    // 飞书这里是 PUT，不是 PATCH（PATCH 会 404 page not found）
    const res = await this.authed(session, 'PUT', `/open-apis/im/v1/chats/${enc(chatId)}`, {
      query: { user_id_type: 'open_id' },
      body,
    });
    if (res?.code && res.code !== 0) {
      throw new Error(res.msg || `更新群设置失败（${res.code}）`);
    }
    log.debug(`更新群设置 chat=${chatId} fields=${Object.keys(body).join(',')}`);
    return { chatId, ok: true, applied: body, fetchedAt: Date.now() };
  }

  async chatShareLink(session, chatId, validityPeriod) {
    if (this.isMock) {
      return { chatId, shareLink: '', expiresAt: '', isPermanent: false, mock: true };
    }
    const path = `/open-apis/im/v1/chats/${enc(chatId)}/link`;
    const res = await this.authed(session, 'POST', path, { body: { validity_period: validityPeriod } });
    return {
      chatId,
      shareLink: res.data?.share_link ?? '',
      expiresAt: res.data?.expire_time ?? '',
      isPermanent: Boolean(res.data?.is_permanent),
      mock: false,
    };
  }

  async chatModeration(session, chatId, pageToken = '') {
    if (this.isMock) {
      return {
        chatId, moderationSetting: mockChatSettings(chatId).settings.moderationSetting,
        items: [], nextPageToken: '', truncated: false, mock: true,
      };
    }
    const path = `/open-apis/im/v1/chats/${enc(chatId)}/moderation`;
    const { data } = await this.authed(session, 'GET', path, {
      query: { page_size: 50, ...(pageToken ? { page_token: pageToken } : {}) },
    });
    const nextPageToken = data?.page_token ?? '';
    return {
      chatId,
      moderationSetting: data?.moderation_setting ?? '',
      items: data?.items ?? [],
      nextPageToken,
      truncated: Boolean(data?.has_more && nextPageToken),
      mock: false,
    };
  }

  /** 更新群发言权限。PUT /im/chats/:chatId/moderation {moderation_setting} */
  async updateModeration(session, chatId, setting) {
    if (!chatId) throw new Error('缺少 chat_id');
    const value = String(setting ?? '');
    if (!value) throw new Error('缺少 moderation_setting');
    if (this.isMock) return { chatId, ok: true, moderationSetting: value, mock: true };

    const res = await this.authed(
      session,
      'PUT',
      `/open-apis/im/v1/chats/${enc(chatId)}/moderation`,
      { body: { moderation_setting: value } },
    );
    if (res?.code && res.code !== 0) {
      throw new Error(res.msg || `更新群发言权限失败（${res.code}）`);
    }
    return { chatId, ok: true, moderationSetting: value, fetchedAt: Date.now() };
  }

  /** GET /im/chats/:chatId/members —— 群成员，page_token 分页 + 角色过滤 */
  async chatMembers(session, chatId, { pageToken = '', role = '' } = {}) {
    if (!chatId) throw new Error('缺少 chat_id');
    if (this.isMock) return mockMembers(chatId, pageToken, role);

    const res = await this.authed(
      session,
      'GET',
      `/open-apis/im/v1/chats/${enc(chatId)}/members`,
      {
        query: {
          member_id_type: 'open_id',
          page_size: 100,
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      },
    );

    let items = (res?.data?.items ?? []).map((m) => ({
      memberId: m.member_id ?? '',
      memberIdType: m.member_id_type ?? 'open_id',
      name: m.name ?? '',
      tenantKey: m.tenant_key ?? '',
      // 飞书 chat.members 不返回角色字段；有就透传，没有就归为 member
      role: m.role ?? 'member',
    }));

    // 角色过滤：仅当上游确实带了 role 信息时才生效，避免把真实数据全过滤掉
    const hasRoleInfo = items.some((m) => 'role' in m && m.role !== 'member');
    if (role && hasRoleInfo) items = items.filter((m) => m.role === role);

    const nextToken = res?.data?.page_token ?? '';
    return {
      chatId,
      items,
      roleFilter: role || null,
      roleFilterApplied: Boolean(role && hasRoleInfo),
      nextPageToken: nextToken,
      truncated: Boolean(res?.data?.has_more) && Boolean(nextToken),
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /** POST /im/chats/:chatId/members —— 邀请成员进群 */
  async addChatMembers(session, chatId, idList) {
    if (!chatId) throw new Error('缺少 chat_id');
    const ids = (Array.isArray(idList) ? idList : []).filter((id) => typeof id === 'string' && id);
    if (!ids.length) throw new Error('至少选择一名成员');
    if (this.isMock) return { chatId, ok: true, added: ids, mock: true };

    const res = await this.authed(session, 'POST', `/open-apis/im/v1/chats/${enc(chatId)}/members`, {
      query: { member_id_type: 'open_id' },
      body: { id_list: ids },
    });
    if (res?.code && res.code !== 0) {
      throw new Error(res.msg || `添加成员失败（${res.code}）`);
    }
    return { chatId, ok: true, added: ids, fetchedAt: Date.now() };
  }

  async readAnnouncement(session, chatId) {
    const legacyPath = `/open-apis/im/v1/chats/${enc(chatId)}/announcement`;
    try {
      const { data } = await this.authed(session, 'GET', legacyPath);
      return data ?? {};
    } catch (err) {
      if (err.code !== 232097) throw err;
    }

    const path = `/open-apis/docx/v1/chats/${enc(chatId)}/announcement`;
    const { data: metadata } = await this.authed(session, 'GET', path);
    const lines = [];
    let pageToken;
    do {
      const { data } = await this.authed(session, 'GET', path + '/blocks', {
        query: { revision_id: metadata.revision_id, page_size: 100, page_token: pageToken },
      });
      for (const block of data?.items ?? []) {
        const text = Object.values(block).find(value => Array.isArray(value?.elements));
        if (text) lines.push(text.elements.map(el => el.text_run?.content ?? '').join(''));
      }
      pageToken = data?.has_more ? data.page_token : undefined;
    } while (pageToken);
    return {
      revision: String(metadata.revision_id ?? ''),
      owner_id: metadata.owner_id,
      create_time: metadata.create_time_v2 ?? metadata.create_time,
      update_time: metadata.update_time_v2 ?? metadata.update_time,
      content: lines.join('\n'),
    };
  }

  /** PUT /im/chats/:chatId/announcement —— 保存新版群公告的纯文本正文 */
  async updateAnnouncement(session, chatId, text) {
    if (this.isMock) return { chatId, ok: true, mock: true };
    const path = `/open-apis/docx/v1/chats/${enc(chatId)}/announcement`;
    const { data: metadata } = await this.authed(session, 'GET', path);
    if (metadata?.announcement_type !== 'docx') {
      return { chatId, ok: false, error: 'unsupported_announcement', message: '请在飞书客户端编辑旧版群公告' };
    }
    const query = { revision_id: metadata.revision_id };
    const children = path + '/blocks/' + enc(chatId) + '/children';
    const { data } = await this.authed(session, 'GET', children, { query: { ...query, page_size: 2 } });
    const blocks = data?.items ?? [];
    const [block] = blocks;
    if (data?.has_more || blocks.length > 1 || (block && (
      block.block_type !== 2 || block.children?.length || !block.block_id ||
      !Array.isArray(block.text?.elements) ||
      block.text.elements.some(element => !element.text_run ||
        Object.values(element.text_run.text_element_style ?? {}).some(value => Array.isArray(value) ? value.length > 0 : Boolean(value)))
    ))) {
      return { chatId, ok: false, error: 'unsupported_announcement', message: '请在飞书客户端编辑含有多个段落或富文本的群公告' };
    }
    const elements = [{ text_run: { content: text } }];
    if (block) {
      const current = block.text.elements.map(element => element.text_run.content).join('');
      if (current !== text) {
        await this.authed(session, 'PATCH', path + '/blocks/batch_update', {
          query,
          body: { requests: [{ block_id: block.block_id, update_text_elements: { elements } }] },
        });
      }
    } else if (text) {
      await this.authed(session, 'POST', children, {
        query,
        body: { index: 0, children: [{ block_type: 2, text: { elements } }] },
      });
    }
    return { chatId, ok: true, fetchedAt: Date.now() };
  }

  /**
   * GET /im/messages —— 会话历史。
   *  - container_type=chat：按会话 ID 获取群聊或单聊历史
   *  - container_type=p2p：单聊历史别名，chat_id 同样取会话 ID
   * 兼容旧签名 messages(session, chatId, pageToken)。
   */
  async messages(session, opts, legacyPageToken) {
    const options =
      typeof opts === 'string' ? { chatId: opts, pageToken: legacyPageToken } : opts ?? {};
    const { chatId, containerType = 'chat', pageToken = '' } = options;
    if (!chatId) throw new Error('缺少 chat_id');
    const container = containerType === 'p2p' ? 'p2p' : 'chat';
    if (this.isMock) return mockMessages(chatId, container, pageToken);

    const query = {
      container_id_type: 'chat',
      container_id: chatId,
      page_size: 30,
      sort_type: 'ByCreateTimeDesc',
      ...(pageToken ? { page_token: pageToken } : {}),
    };
    const asBot = this.cfg.appType === 'store';
    if (asBot && containerType !== 'chat') throw new FeishuError('机器人聊天仅支持飞书群聊');
    const res = asBot
      ? await feishuRequest(`${this.cfg.openBase}/open-apis/im/v1/messages`, {
        headers: { Authorization: `Bearer ${await this.groupBotToken(session, chatId)}` },
        query,
      })
      : await this.authed(session, 'GET', '/open-apis/im/v1/messages', { query });

    // 中继只透传：飞书返回的字段一个不删，端侧要的 camelCase 别名附加在后面。
    // 名字、头像等组合由端侧用登录后缓存的通讯录做，中继不跨子系统二次加工。
    const items = (res?.data?.items ?? []).map((m) => ({
      ...m,
      id: m.message_id ?? '',
      senderId: m.sender?.id ?? '',
      senderType: m.sender?.sender_type ?? '',
      msgType: m.msg_type ?? 'text',
      text: extractText(m),
      // 富文本（post）：标题加粗一行，链接按锚文本挂回正文
      title: extractTitle(m),
      links: extractLinks(m),
      // 文本消息的 @ 只是占位符，真名在这里
      mentions: extractMentions(m),
      // 交互卡片（interactive）：结构化后的标题/正文/字段/按钮，端侧逐块渲染
      card: extractCard(m),
      // 图片消息要 image_key 才能从资源接口取内容；文件消息要文件名
      imageKey: parseContent(m.body?.content)?.image_key ?? '',
      fileName: parseContent(m.body?.content)?.file_name ?? '',
      // 文件消息的 file_key：端侧拿它走 /im/resources?type=file 下载，
      // 和语音消息共用同一个 content 字段（语音也会带 file_key，端侧按 msgType 区分）
      fileKey: parseContent(m.body?.content)?.file_key ?? '',
      // 名片消息（share_user）只给 open_id，端侧拿它到通讯录换名字/职位
      cardUserId: parseContent(m.body?.content)?.user_id ?? '',
      // 语音消息：file_key 用来从资源接口取音频，duration 是毫秒（飞书原样给的就是毫秒）
      audioKey: parseContent(m.body?.content)?.file_key ?? '',
      audioMs: Number(parseContent(m.body?.content)?.duration ?? 0) || 0,
      createMs: Number(m.create_time ?? 0) || 0,
    }));

    const nextToken = res?.data?.page_token ?? '';
    return {
      chatId,
      containerType: container,
      messageIdentity: asBot ? 'bot' : 'user',
      items,
      // 端侧「加载更早」凭这两个字段：有下一页 token 且飞书说还有
      nextPageToken: nextToken,
      truncated: Boolean(res?.data?.has_more) && Boolean(nextToken),
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /** 批量读取飞书消息，保留原始类型及资源信息。 */
  async batchMessages(session, messageIds) {
    if (this.isMock) {
      return { items: messageIds.map(mockMessageDetail), mock: true, fetchedAt: Date.now() };
    }
    const query = new URLSearchParams(messageIds.map(id => ['message_ids', id]));
    const res = await this.authed(session, 'GET', `/open-apis/im/v1/messages/mget?${query}`);
    return { ...res.data, items: res.data?.items ?? [], mock: false, fetchedAt: Date.now() };
  }

  /** 查询当前登录用户对指定消息的已读状态。 */
  async readStatus(session, messageIds) {
    if (this.isMock) {
      return { items: [], invalidMessageIds: messageIds, mock: true, fetchedAt: Date.now() };
    }
    const res = await this.authed(session, 'POST', '/open-apis/im/v1/messages/read_status', {
      body: { message_ids: messageIds },
    });
    return {
      items: (res?.data?.items ?? []).map(item => ({
        messageId: item.message_id,
        isRead: item.is_read,
      })),
      invalidMessageIds: res?.data?.invalid_message_ids ?? [],
      mock: false,
      fetchedAt: Date.now(),
    };
  }

  /** 查询当前用户所发消息的已读回执，使用该用户的访问令牌。 */
  async readUsers(session, messageId, pageToken = '') {
    if (!messageId) throw new Error('缺少 message_id');
    if (this.isMock) return mockReadUsers(messageId, pageToken);

    const res = await this.authed(
      session,
      'GET',
      `/open-apis/im/v1/messages/${enc(messageId)}/read_users`,
      {
        query: {
          user_id_type: 'open_id',
          page_size: 100,
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      },
    );

    const items = (res?.data?.items ?? []).map((u) => ({
      userId: u.user_id ?? '',
      userIdType: u.user_id_type ?? 'open_id',
      readMs: Number(u.timestamp ?? 0) || 0,
      tenantKey: u.tenant_key ?? '',
    }));
    const nextToken = res?.data?.page_token ?? '';
    return {
      messageId,
      items,
      nextPageToken: nextToken,
      truncated: Boolean(res?.data?.has_more) && Boolean(nextToken),
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /**
   * GET /im/messages/:messageId/reactions —— 表情回复列表。
   * page_size 上限 50（飞书 99992402: "the max value is 50"），写 100 会 field validation failed。
   */
  async reactions(session, messageId, { pageToken = '', reactionType = '' } = {}) {
    if (!messageId) throw new Error('缺少 message_id');
    if (this.isMock) return mockReactions(messageId, pageToken);

    const res = await this.authed(
      session,
      'GET',
      `/open-apis/im/v1/messages/${enc(messageId)}/reactions`,
      {
        query: {
          page_size: 50,
          user_id_type: 'open_id',
          ...(pageToken ? { page_token: pageToken } : {}),
          ...(reactionType ? { reaction_type: reactionType } : {}),
        },
      },
    );

    const items = (res?.data?.items ?? []).map((r) => ({
      reactionId: r.reaction_id ?? '',
      emojiType: r.reaction_type?.emoji_type ?? '',
      operatorId: r.operator?.operator_id ?? '',
      operatorType: r.operator?.operator_type ?? '',
      actionMs: Number(r.action_time ?? 0) || 0,
    }));
    const nextToken = res?.data?.page_token ?? '';
    return {
      messageId,
      items,
      nextPageToken: nextToken,
      truncated: Boolean(res?.data?.has_more) && Boolean(nextToken),
      fetchedAt: Date.now(),
      mock: false,
    };
  }

  /**
   * POST /im/upload —— 传图片或文件，返回 image_key / file_key。
   *
   * feishuRequest 只支持 JSON 和 urlencoded，multipart 单独走 fetch + FormData；
   * 端侧把文件转成 base64 放 JSON 里，省掉中继解析 multipart。
   */
  async upload(session, { kind = 'image', name = 'file', mime = '', dataBase64 = '' } = {}) {
    if (!dataBase64) throw new Error('缺少文件内容');
    const buffer = Buffer.from(String(dataBase64), 'base64');
    if (!buffer.length) throw new Error('文件内容为空');
    if (buffer.length > 20 * 1024 * 1024) throw new Error('文件超过 20MB，飞书不接受');

    const isImage = kind === 'image';
    // 语音消息在飞书里是「opus 文件 + msg_type=audio」，所以上传走 files 而不是 images，
    // file_type 必须是 opus，飞书才认这段音频能当语音消息发送
    const isAudio = kind === 'audio';
    const token = await this.auth.getFreshAccessToken(session);
    const form = new FormData();
    const blob = new Blob([buffer], {
      type: mime || (isImage ? 'image/png' : isAudio ? 'audio/opus' : 'application/octet-stream'),
    });
    if (isImage) {
      form.append('image_type', 'message');
      form.append('image', blob, name || 'image.png');
    } else if (isAudio) {
      form.append('file_type', 'opus');
      form.append('file_name', name || 'voice.opus');
      form.append('file', blob, name || 'voice.opus');
    } else {
      form.append('file_type', 'stream');
      form.append('file_name', name || 'file');
      form.append('file', blob, name || 'file');
    }

    const url = `${this.cfg.openBase}${isImage ? '/open-apis/im/v1/images' : '/open-apis/im/v1/files'}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    const text = await res.text();
    let parsed = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = {};
    }
    if (!res.ok || (typeof parsed.code === 'number' && parsed.code !== 0)) {
      throw new FeishuError(parsed.msg ?? `上传失败 HTTP ${res.status}`, {
        httpStatus: res.status,
        code: parsed.code,
        payload: parsed,
      });
    }

    const key = isImage ? parsed?.data?.image_key : parsed?.data?.file_key;
    if (!key) throw new Error('飞书没有返回 file key');
    log.debug(`上传${isImage ? '图片' : isAudio ? '语音' : '文件'} ${name} ${buffer.length}B -> ${key}`);
    return {
      ok: true,
      kind: isImage ? 'image' : isAudio ? 'audio' : 'file',
      key,
      name: name || '',
      size: buffer.length,
      fetchedAt: Date.now(),
    };
  }

  /** GET /im/resources —— 图片/文件内容代理，端侧不持有 token，只能从这里取 */
  async resource(session, { messageId = '', key = '', type = 'image' } = {}) {
    if (!messageId || !key) throw new Error('缺少 message_id 或 key');
    const token = await this.auth.getFreshAccessToken(session);
    const url = `${this.cfg.openBase}/open-apis/im/v1/messages/${enc(messageId)}/resources/${enc(key)}?type=${enc(type)}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) {
      throw new FeishuError(`读取消息资源失败 HTTP ${res.status}`, { httpStatus: res.status });
    }
    const mime = res.headers.get('content-type') ?? 'application/octet-stream';
    return { mime, buffer: Buffer.from(await res.arrayBuffer()) };
  }

  /**
   * POST /im/send —— 发消息。
   * 新签名 send(session, { chat_id, msg_type, content, receive_id_type })
   * 兼容旧签名 send(session, chatId, text)。
   * msg_type 支持 text/post/image/file/interactive（以及飞书支持的其他类型）。
   */
  async send(session, input, legacyText) {
    const opts = typeof input === 'string' ? { chat_id: input, text: legacyText } : input ?? {};
    const chatId = String(opts.chat_id ?? opts.chatId ?? '');
    const receiveIdType = String(opts.receive_id_type ?? 'chat_id');
    const msgType = String(opts.msg_type ?? opts.msgType ?? 'text');
    const content = normalizeContent(opts.content ?? opts.text, msgType);

    if (!chatId) throw new Error('缺少 chat_id');
    if (this.isMock) {
      log.debug(`mock 发消息 chat=${chatId} type=${msgType}`);
      return {
        ok: true,
        messageId: `mk-msg-${Date.now()}`,
        chatId,
        msgType,
        mock: true,
        fetchedAt: Date.now(),
      };
    }

    const request = {
      query: { receive_id_type: receiveIdType },
      body: { receive_id: chatId, msg_type: msgType, content: JSON.stringify(content) },
    };
    const asBot = opts.as_bot === true;
    if (asBot && (this.cfg.appType !== 'store' || receiveIdType !== 'chat_id' || msgType !== 'text' ||
        typeof content.text !== 'string' || !content.text.trim())) {
      throw new FeishuError('机器人聊天仅支持向群聊发送纯文本');
    }
    const res = asBot
      ? await feishuRequest(`${this.cfg.openBase}/open-apis/im/v1/messages`, {
        ...request,
        method: 'POST',
        headers: { Authorization: `Bearer ${await this.groupBotToken(session, chatId)}` },
      })
      : await this.authed(session, 'POST', '/open-apis/im/v1/messages', request);
    const messageId = res?.data?.message_id ?? '';
    log.debug(`发消息 chat=${chatId} message_id=${messageId}`);
    return {
      ok: Boolean(messageId),
      messageId,
      chatId: res?.data?.chat_id || (receiveIdType === 'chat_id' ? chatId : ''),
      msgType,
      mock: false,
      fetchedAt: Date.now(),
    };
  }

  /** POST /im/reply —— 回复消息。{ message_id, msg_type?, content? } */
  async reply(session, input) {
    const opts = input ?? {};
    const messageId = String(opts.message_id ?? opts.messageId ?? '');
    const msgType = String(opts.msg_type ?? opts.msgType ?? 'text');
    const content = normalizeContent(opts.content ?? opts.text, msgType);

    if (!messageId) throw new Error('缺少 message_id');
    if (this.isMock) {
      return {
        ok: true,
        messageId: `mk-reply-${Date.now()}`,
        rootMessageId: messageId,
        msgType,
        mock: true,
        fetchedAt: Date.now(),
      };
    }

    const replyInThread = Boolean(opts.reply_in_thread ?? opts.replyInThread ?? false);
    const res = await this.authed(
      session,
      'POST',
      `/open-apis/im/v1/messages/${enc(messageId)}/reply`,
      {
        body: {
          content: JSON.stringify(content),
          msg_type: msgType,
          ...(replyInThread ? { reply_in_thread: true } : {}),
        },
      },
    );
    return {
      ok: Boolean(res?.data?.message_id),
      messageId: res?.data?.message_id ?? '',
      rootMessageId: messageId,
      msgType,
      replyInThread,
      mock: false,
      fetchedAt: Date.now(),
    };
  }

  /** POST /im/messages/:messageId/reactions —— 加表情。{ reaction_type } */
  async addReaction(session, messageId, reactionType) {
    if (!messageId) throw new Error('缺少 message_id');
    const emojiType =
      typeof reactionType === 'object' && reactionType !== null
        ? String(reactionType.emoji_type ?? reactionType.emojiType ?? '')
        : String(reactionType ?? '');
    if (!emojiType) throw new Error('缺少 reaction_type');
    if (this.isMock) {
      return {
        ok: true,
        messageId,
        reactionId: `mk-rx-${Date.now()}`,
        emojiType,
        mock: true,
        fetchedAt: Date.now(),
      };
    }

    const res = await this.authed(
      session,
      'POST',
      `/open-apis/im/v1/messages/${enc(messageId)}/reactions`,
      { body: { reaction_type: { emoji_type: emojiType } } },
    );
    return {
      ok: Boolean(res?.data?.reaction_id),
      messageId,
      reactionId: res?.data?.reaction_id ?? '',
      emojiType,
      mock: false,
      fetchedAt: Date.now(),
    };
  }

  /** DELETE /im/messages/:messageId —— 撤回消息 */
  async removeMessage(session, messageId) {
    if (!messageId) throw new Error('缺少 message_id');
    if (this.isMock) {
      return { ok: true, messageId, mock: true, fetchedAt: Date.now() };
    }
    await this.authed(session, 'DELETE', `/open-apis/im/v1/messages/${enc(messageId)}`);
    return { ok: true, messageId, mock: false, fetchedAt: Date.now() };
  }

  /**
   * PATCH /im/messages/:messageId/urgent —— 加急。
   * { user_ids?, type: app|phone|sms } -> 飞书 urgent_{app|phone|sms}
   */
  async urgent(session, messageId, input = {}) {
    if (!messageId) throw new Error('缺少 message_id');
    const type = String(input.type ?? 'app');
    const path = { app: 'urgent_app', phone: 'urgent_phone', sms: 'urgent_sms' }[type];
    if (!path) throw new Error('type 必须是 app|phone|sms');

    const userIds = Array.isArray(input.user_ids)
      ? input.user_ids.map(String)
      : input.user_ids
        ? [String(input.user_ids)]
        : [];

    if (this.isMock) {
      return {
        ok: true,
        messageId,
        type,
        invalidUserIds: [],
        mock: true,
        fetchedAt: Date.now(),
      };
    }

    const res = await this.authed(
      session,
      'PATCH',
      `/open-apis/im/v1/messages/${enc(messageId)}/${path}`,
      { query: { user_id_type: 'open_id' }, body: { user_id_list: userIds } },
    );
    return {
      ok: true,
      messageId,
      type,
      invalidUserIds: res?.data?.invalid_user_id_list ?? [],
      mock: false,
      fetchedAt: Date.now(),
    };
  }

  /** POST /im/cards —— 发交互卡片，本质是 msg_type=interactive */
  async sendCard(session, input) {
    const opts = input ?? {};
    const chatId = String(opts.chat_id ?? opts.chatId ?? '');
    const card = opts.card ?? opts.content ?? opts;
    if (!chatId) throw new Error('缺少 chat_id');
    if (!card || typeof card !== 'object') throw new Error('缺少 card');
    return this.send(session, { chat_id: chatId, msg_type: 'interactive', content: card });
  }

  /**
   * POST /im/messages/:messageId/forward —— 真·转发。
   * 飞书 POST /open-apis/im/v1/messages/:message_id/forward?receive_id_type=chat_id
   * body { receive_id }。保留原消息类型/内容/发送者，飞书客户端里就是一张转发卡片，
   * 不再是「【转发】摘要」拼一段文本重发。
   * 230061：系统/红包/投票/语音/日程转让等类型不支持转发（真实错误透出）。
   */
  async forward(session, messageId, input = {}) {
    if (!messageId) throw new Error('缺少 message_id');
    const opts = input ?? {};
    const receiveId = String(opts.receive_id ?? opts.receiveId ?? opts.chat_id ?? opts.chatId ?? '');
    const receiveIdType = String(opts.receive_id_type ?? opts.receiveIdType ?? 'chat_id');
    const uuid = opts.uuid ? String(opts.uuid) : '';
    if (!receiveId) throw new Error('缺少 receive_id（转发目标）');
    if (this.isMock) {
      return {
        ok: true, messageId: `mk-fwd-${Date.now()}`, sourceMessageId: messageId,
        receiveId, receiveIdType, mock: true, fetchedAt: Date.now(),
      };
    }
    const res = await this.authed(
      session, 'POST',
      `/open-apis/im/v1/messages/${enc(messageId)}/forward`,
      {
        query: { receive_id_type: receiveIdType, ...(uuid ? { uuid } : {}) },
        body: { receive_id: receiveId },
      },
    );
    return {
      ok: Boolean(res?.data?.message_id), messageId: res?.data?.message_id ?? '',
      sourceMessageId: messageId, receiveId, receiveIdType,
      mock: false, fetchedAt: Date.now(),
    };
  }

  /**
   * POST /im/messages/merge-forward —— 合并转发（桌面版「多选 → 合并转发」）。
   * 飞书 POST /open-apis/im/v1/messages/merge_forward?receive_id_type=chat_id
   * body { receive_id, message_id_list: [...] }（1~100 条，必须同一会话）。
   */
  async mergeForward(session, input = {}) {
    const opts = input ?? {};
    const receiveId = String(opts.receive_id ?? opts.receiveId ?? opts.chat_id ?? opts.chatId ?? '');
    const receiveIdType = String(opts.receive_id_type ?? opts.receiveIdType ?? 'chat_id');
    const ids = (Array.isArray(opts.message_id_list)
      ? opts.message_id_list
      : Array.isArray(opts.messageIdList) ? opts.messageIdList : [])
      .map(String).filter(Boolean);
    if (!receiveId) throw new Error('缺少 receive_id（转发目标）');
    if (!ids.length) throw new Error('缺少 message_id_list');
    if (ids.length > 100) throw new Error('一次最多合并转发 100 条消息');
    if (this.isMock) {
      return {
        ok: true, messageId: `mk-mfwd-${Date.now()}`, receiveId, receiveIdType,
        count: ids.length, mock: true, fetchedAt: Date.now(),
      };
    }
    const res = await this.authed(session, 'POST', '/open-apis/im/v1/messages/merge_forward', {
      query: { receive_id_type: receiveIdType },
      body: { receive_id: receiveId, message_id_list: ids },
    });
    return {
      ok: Boolean(res?.data?.message_id), messageId: res?.data?.message_id ?? '',
      receiveId, receiveIdType, count: ids.length,
      mock: false, fetchedAt: Date.now(),
    };
  }

  /**
   * PUT /im/messages/:messageId —— 编辑消息。
   * 飞书 PUT /open-apis/im/v1/messages/:message_id，body { msg_type, content }。
   *
   * 实测能力边界（2026-11，自建应用 + 真实租户）：
   *  - user_access_token 调这个接口一律 230027 "user_access_token is not supported yet"；
   *  - 换 tenant_access_token 后，只有「应用自己发出的消息」能编辑，改用户发的消息报
   *    230071 "The operator is not the sender of the message"。
   * 本项目的消息都用 user_access_token 发（send/reply 走 authed），所以编辑在本项目链路里
   * 目前不可达。保留真实调用、把飞书的 230027/230071 原样透出，不伪装成成功、也不静默吞掉。
   * 若日后改用「应用身份发消息 + tenant token」，此处即可直接生效，无需改端侧。
   */
  async editMessage(session, messageId, input = {}) {
    if (!messageId) throw new Error('缺少 message_id');
    const opts = input ?? {};
    const msgType = String(opts.msg_type ?? opts.msgType ?? 'text');
    const content = normalizeContent(opts.content ?? opts.text, msgType);
    if (this.isMock) return { ok: true, messageId, msgType, mock: true, fetchedAt: Date.now() };
    await this.authed(session, 'PUT', `/open-apis/im/v1/messages/${enc(messageId)}`, {
      body: { msg_type: msgType, content: JSON.stringify(content) },
    });
    return { ok: true, messageId, msgType, mock: false, fetchedAt: Date.now() };
  }

  /** POST /im/pins —— Pin 一条消息。飞书 POST /open-apis/im/v1/pins { message_id } */
  async pinMessage(session, input = {}) {
    const opts = input ?? {};
    const messageId = String(opts.message_id ?? opts.messageId ?? '');
    if (!messageId) throw new Error('缺少 message_id');
    if (this.isMock) return { ok: true, messageId, mock: true, fetchedAt: Date.now() };
    const res = await this.authed(session, 'POST', '/open-apis/im/v1/pins', {
      body: { message_id: messageId },
    });
    return { ok: true, messageId, pin: res?.data?.pin ?? null, mock: false, fetchedAt: Date.now() };
  }

  /** DELETE /im/pins/:messageId —— 取消 Pin。飞书 DELETE /open-apis/im/v1/pins/:message_id */
  async unpinMessage(session, messageId) {
    if (!messageId) throw new Error('缺少 message_id');
    if (this.isMock) return { ok: true, messageId, mock: true, fetchedAt: Date.now() };
    await this.authed(session, 'DELETE', `/open-apis/im/v1/pins/${enc(messageId)}`);
    return { ok: true, messageId, mock: false, fetchedAt: Date.now() };
  }

  /**
   * GET /im/pins?chat_id= —— 群内 Pin 消息列表。
   * 飞书 GET /open-apis/im/v1/pins，query chat_id（必填）+ 可选 start_time/end_time/page_token。
   * 返回 items[{ message_id, operator_id, create_time }]，create_time 秒级，端侧统一转毫秒。
   */
  async listPins(session, opts = {}) {
    const chatId = String(opts.chatId ?? opts.chat_id ?? '');
    const startTime = opts.startTime ?? opts.start_time ?? '';
    const endTime = opts.endTime ?? opts.end_time ?? '';
    const pageToken = opts.pageToken ?? opts.page_token ?? '';
    if (!chatId) throw new Error('缺少 chat_id');
    if (this.isMock) return mockPins(chatId);
    const res = await this.authed(session, 'GET', '/open-apis/im/v1/pins', {
      query: {
        chat_id: chatId, page_size: 50,
        ...(startTime ? { start_time: String(startTime) } : {}),
        ...(endTime ? { end_time: String(endTime) } : {}),
        ...(pageToken ? { page_token: String(pageToken) } : {}),
      },
    });
    const items = (res?.data?.items ?? []).map((p) => {
      const raw = Number(p.create_time ?? 0) || 0;
      return {
        messageId: p.message_id ?? '', chatId: p.chat_id ?? '',
        operatorId: p.operator_id ?? '',
        createMs: raw > 0 && raw < 1e12 ? raw * 1000 : raw,
      };
    });
    const nextToken = res?.data?.page_token ?? '';
    return {
      chatId, items, nextPageToken: nextToken,
      truncated: Boolean(res?.data?.has_more) && Boolean(nextToken),
      fetchedAt: Date.now(), mock: false,
    };
  }

  /**
   * DELETE /im/messages/:messageId/reactions/:reactionId —— 取消自己加的表情回应。
   * 飞书 DELETE /open-apis/im/v1/messages/:message_id/reactions/:reaction_id（231007 只能删自己加的）。
   */
  async removeReaction(session, messageId, reactionId) {
    if (!messageId) throw new Error('缺少 message_id');
    if (!reactionId) throw new Error('缺少 reaction_id');
    if (this.isMock) {
      return { ok: true, messageId, reactionId, mock: true, fetchedAt: Date.now() };
    }
    await this.authed(session, 'DELETE',
      `/open-apis/im/v1/messages/${enc(messageId)}/reactions/${enc(reactionId)}`);
    return { ok: true, messageId, reactionId, mock: false, fetchedAt: Date.now() };
  }

  /**
   * GET /im/messages/:messageId —— 单条消息内容。
   * 飞书 GET /open-apis/im/v1/messages/:message_id 返回 data.items[]（只含一条）。
   * 用于「消息详情」查看原始类型/内容、转发前取原文。
   */
  async messageDetail(session, messageId) {
    if (!messageId) throw new Error('缺少 message_id');
    if (this.isMock) return mockMessageDetail(messageId);
    const res = await this.authed(session, 'GET',
      `/open-apis/im/v1/messages/${enc(messageId)}`);
    const items = res?.data?.items ?? [];
    const m = items[0] ?? (res?.data?.message_id ? res.data : {});
    return {
      ok: true, messageId: m.message_id ?? messageId,
      chatId: m.chat_id ?? '', msgType: m.msg_type ?? '',
      text: extractText(m), senderId: m.sender?.id ?? '',
      createMs: Number(m.create_time ?? 0) || 0,
      updated: Boolean(m.updated), deleted: Boolean(m.deleted),
      rawContent: m.body?.content ?? '',
      fetchedAt: Date.now(), mock: false,
    };
  }
}

/* ------------------------------ mock 数据 ------------------------------ */

function mockChats() {
  const items = [
    { chatId: 'mk-chat-1', name: '空间版项目组', description: 'MR 版飞书', external: false },
    { chatId: 'mk-chat-2', name: '管理层', description: '周会与决策', external: false },
    { chatId: 'mk-chat-3', name: '全员公告', description: '', external: false },
  ];
  return { items, truncated: false, fetchedAt: Date.now(), mock: true };
}

function mockChatSettings(chatId) {
  return {
    chatId,
    name: '空间版项目组',
    description: 'MR 版飞书 IM 子系统',
    avatar: '',
    ownerId: 'mk-u1',
    chatTag: 'ALL_MEMBERS',
    chatType: 'group',
    chatStatus: 'normal',
    external: false,
    memberCount: 4,
    userCount: 4,
    botCount: 0,
    settings: {
      addMemberPermission: 'all_members',
      atAllPermission: 'all_members',
      editPermission: 'all_members',
      pinManageSetting: 'all_members',
      videoConferenceSetting: 'all_members',
      urgentSetting: 'all_members',
      shareCardPermission: 'allowed',
      hideMemberCountSetting: 'all_members',
      joinMessageVisibility: 'all_members',
      leaveMessageVisibility: 'only_owner',
      membershipApproval: 'no_approval_required',
      groupMessageType: 'chat',
      moderationSetting: 'all_members',
      moderationAvailable: true,
    },
    fetchedAt: Date.now(),
    mock: true,
  };
}

function mockChatDetail(chatId) {
  return {
    chatId,
    name: '空间版项目组',
    description: 'MR 版飞书 IM 子系统',
    chatType: 'group',
    chatTag: 'ALL_MEMBERS',
    external: false,
    memberCount: 4,
    ownerId: 'mk-u1',
    announcement: {
      available: true,
      revision: '1',
      ownerId: 'mk-u1',
      createMs: Date.now() - 7 * 24 * 3600 * 1000,
      updateMs: Date.now() - 3600 * 1000,
      content: '这是 mock 群公告：本周完成 IM 与事件通道补齐。',
    },
    fetchedAt: Date.now(),
    mock: true,
  };
}

function mockMembers(chatId, pageToken, role) {
  let items = [
    { memberId: 'mk-u1', memberIdType: 'open_id', name: '张三', tenantKey: '', role: 'owner' },
    { memberId: 'mk-u2', memberIdType: 'open_id', name: '李四', tenantKey: '', role: 'admin' },
    { memberId: 'mk-u3', memberIdType: 'open_id', name: '王五', tenantKey: '', role: 'member' },
    { memberId: 'mk-u4', memberIdType: 'open_id', name: '赵六', tenantKey: '', role: 'member' },
  ];
  if (role) items = items.filter((m) => m.role === role);
  return {
    chatId,
    items,
    roleFilter: role || null,
    roleFilterApplied: Boolean(role),
    nextPageToken: '',
    truncated: false,
    fetchedAt: Date.now(),
    mock: true,
  };
}

function mockMessages(chatId, containerType, pageToken) {
  const now = Date.now();
  const items = [
    { id: 'm1', rootId: '', parentId: '', threadId: '', senderId: 'mk-u2', senderType: 'user', senderName: '张三', msgType: 'text', text: '登录和三块面板已经跑通了', createMs: now - 3 * 3600 * 1000, deleted: false, updated: false },
    { id: 'm2', rootId: '', parentId: '', threadId: '', senderId: 'mk-u3', senderType: 'user', senderName: '李四', msgType: 'text', text: '中继那边我看下待办接口的限流', createMs: now - 2 * 3600 * 1000, deleted: false, updated: false },
    { id: 'm3', rootId: '', parentId: '', threadId: '', senderId: 'mk-u1', senderType: 'user', senderName: '王五', msgType: 'text', text: '先把功能都做出来，再一个个验收', createMs: now - 40 * 60 * 1000, deleted: false, updated: false },
    { id: 'm4', rootId: '', parentId: '', threadId: '', senderId: 'mk-u4', senderType: 'user', senderName: '赵六', msgType: 'image', text: '[图片]', createMs: now - 10 * 60 * 1000, deleted: false, updated: false },
    {
      id: 'm5', rootId: '', parentId: '', threadId: '', senderId: 'mk-bot', senderType: 'app', senderName: '项目助手',
      msgType: 'interactive', text: '项目周报 · 本周完成语音链路联调 · 详见 飞书消息文档',
      createMs: now - 5 * 60 * 1000, deleted: false, updated: false,
      card: {
        title: '项目周报', subtitle: '第 47 周', template: 'blue',
        blocks: [
          { kind: 'text', text: '本周完成语音链路联调，文档见 飞书消息文档', href: 'https://www.feishu.cn/product/messenger' },
          { kind: 'field', label: '负责人', text: '李家钰' },
          { kind: 'field', label: '状态', text: '已完成' },
          { kind: 'divider' },
          // 与 live 回读一致：按钮不带跳转地址，端侧只展示不注册点击
          { kind: 'button', text: '查看详情' },
          { kind: 'note', text: '由机器人自动发布' },
        ],
      },
    },
  ];
  return {
    chatId,
    containerType,
    items,
    nextPageToken: '',
    truncated: false,
    fetchedAt: Date.now(),
    mock: true,
  };
}

function mockReadUsers(messageId, pageToken) {
  const now = Date.now();
  const items = [
    { userId: 'mk-u2', userIdType: 'open_id', readMs: now - 2 * 3600 * 1000, tenantKey: '' },
    { userId: 'mk-u3', userIdType: 'open_id', readMs: now - 90 * 60 * 1000, tenantKey: '' },
  ];
  return {
    messageId,
    items,
    nextPageToken: '',
    truncated: false,
    fetchedAt: Date.now(),
    mock: true,
  };
}

function mockReactions(messageId, pageToken) {
  const now = Date.now();
  const items = [
    { reactionId: 'mk-rx-1', emojiType: 'thumbsup', operatorId: 'mk-u2', operatorType: 'user', actionMs: now - 60 * 60 * 1000 },
    { reactionId: 'mk-rx-2', emojiType: 'eye', operatorId: 'mk-u3', operatorType: 'user', actionMs: now - 30 * 60 * 1000 },
  ];
  return {
    messageId,
    items,
    nextPageToken: '',
    truncated: false,
    fetchedAt: Date.now(),
    mock: true,
  };
}

function mockPins(chatId) {
  return {
    chatId,
    items: [
      { messageId: 'm3', chatId, operatorId: 'mk-u1', createMs: Date.now() - 60 * 60 * 1000 },
    ],
    nextPageToken: '',
    truncated: false,
    fetchedAt: Date.now(),
    mock: true,
  };
}

function mockMessageDetail(messageId) {
  return {
    ok: true,
    messageId,
    chatId: 'mk-chat-1',
    msgType: 'text',
    text: '登录和三块面板已经跑通了',
    senderId: 'mk-u2',
    createMs: Date.now() - 3 * 3600 * 1000,
    updated: false,
    deleted: false,
    rawContent: '{"text":"登录和三块面板已经跑通了"}',
    fetchedAt: Date.now(),
    mock: true,
  };
}
