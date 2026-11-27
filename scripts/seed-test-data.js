/**
 * 往当前授权的飞书租户批量写入联调测试数据。
 *
 * 用法（先扫码授权带写 scope 的登录态，再执行）：
 *   node scripts/seed-test-data.js            # 全量写入
 *   node scripts/seed-test-data.js --dry-run  # 只打印计划，不写入
 *
 * 只写测试群消息 / 日程 / 任务 / 文档，不碰通讯录组织架构。
 * 每条写入失败都不会中断后续，最后汇总成功/失败数。
 */
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.RELAY_BASE ?? 'http://127.0.0.1:8787';
const DRY = process.argv.includes('--dry-run');
// --only=task,calendar,message,docs  只跑指定模块（逗号分隔）
const onlyArg = process.argv.find((a) => a.startsWith('--only='));
const ONLY = onlyArg ? new Set(onlyArg.slice(7).split(',').map((s) => s.trim().toLowerCase())) : null;
const want = (m) => !ONLY || ONLY.has(m);

// 从 live 会话文件读 token（脚本在 server/ 下运行）
const sessionFile = path.resolve('data/sessions-live.json');
if (!fs.existsSync(sessionFile)) {
  console.error('找不到 data/sessions-live.json，请先扫码授权');
  process.exit(1);
}
const raw = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
const sessions = Array.isArray(raw) ? raw : Object.values(raw);
const token = sessions[0]?.token;
if (!token) {
  console.error('会话里没有 token，请先扫码授权');
  process.exit(1);
}

const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
const DAY = 86400000;
// 以「今天 0 点」为基准，全部按本地时区换算成绝对毫秒
const now = new Date();
now.setHours(0, 0, 0, 0);
const TODAY = now.getTime();
const at = (dayOffset, hour, minute = 0) => TODAY + dayOffset * DAY + hour * 3600000 + minute * 60000;

let ok = 0;
let fail = 0;
const failures = [];

async function call(method, url, body) {
  if (DRY) return { dryRun: true };
  const res = await fetch(BASE + url, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (data.error || data.code && data.code !== 0) throw new Error(`${data.error ?? data.code}: ${data.message ?? JSON.stringify(data.detail ?? '').slice(0, 120)}`);
  return data;
}

async function step(label, fn) {
  try {
    const r = await fn();
    ok++;
    console.log(`  ✓ ${label}`);
    return r;
  } catch (err) {
    fail++;
    failures.push(`${label} -> ${err.message}`);
    console.log(`  ✗ ${label}  ${err.message}`);
    return null;
  }
}

console.log(`目标租户联调数据写入${DRY ? '（dry-run，不实际写）' : ''}`);
console.log(`中继: ${BASE}   今天基准: ${new Date(TODAY).toLocaleDateString('zh-CN')}`);
console.log('');

// ---------- 1. 待办：清单 + 任务 ----------
if (want('task')) {
console.log('【待办】');
const listGuids = [];
for (const name of ['本周工作', '产品迭代', '个人成长']) {
  const r = await step(`建清单「${name}」`, () => call('POST', '/task/tasklists', { name }));
  if (r?.guid) listGuids.push(r.guid);
}

const tasks = [
  { summary: '整理本周会议纪要并同步给团队', day: 0, hour: 18 },
  { summary: '完成 Spatial SDK 日历页面联调', day: 1, hour: 12 },
  { summary: '评审 Q4 产品需求文档', day: 2, hour: 10 },
  { summary: '跟进飞书 API 权限开通进度', day: 2, hour: 16 },
  { summary: '准备周会汇报材料', day: 3, hour: 14 },
  { summary: '阅读《空间计算》第三章', day: 4, hour: 20 },
  { summary: '复盘本周待办完成情况', day: 5, hour: 17 },
  { summary: '清理收件箱', day: -1, hour: 17 }, // 已完成感：过期任务
];
for (const t of tasks) {
  await step(`任务「${t.summary}」`, () => call('POST', '/task/create', {
    summary: t.summary,
    dueMs: at(t.day, t.hour),
  }));
}
if (listGuids.length) {
  await step('清单内任务示例', () => call('POST', '/task/create', {
    summary: '清单任务：设计评审准备',
    dueMs: at(1, 11),
    tasklist_guid: listGuids[0],
  }));
}
}

// ---------- 2. 日历：日程 ----------
if (want('calendar')) {
console.log('');
console.log('【日历】');
const events = [
  { summary: '产品周会', day: 0, sh: 10, eh: 11, desc: '同步本周进展与下周计划', loc: '会议室 A' },
  { summary: 'Spatial UI 联调', day: 0, sh: 14, eh: 15, desc: '调试日历页与工作区布局', loc: '线上' },
  { summary: '需求评审', day: 1, sh: 9, eh: 10, desc: '评审新版本需求', loc: '会议室 B' },
  { summary: '专注时间：代码重构', day: 1, sh: 15, eh: 17, desc: '不安排会议', loc: '' },
  { summary: '1:1 沟通', day: 2, sh: 11, eh: 11.5, desc: '与同事同步', loc: '' },
  { summary: '项目里程碑检查', day: 3, sh: 16, eh: 17, desc: '检查交付节点', loc: '线上' },
  { summary: '团队分享会', day: 4, sh: 14, eh: 15, desc: '技术分享', loc: '会议室 A' },
];
for (const e of events) {
  await step(`日程「${e.summary}」`, () => call('POST', '/calendar/events', {
    summary: e.summary,
    description: e.desc,
    ...(e.loc ? { location: e.loc } : {}),
    start_ms: at(e.day, Math.floor(e.sh), (e.sh % 1) * 60),
    end_ms: at(e.day, Math.floor(e.eh), (e.eh % 1) * 60),
    reminders: [{ minutes: 15 }],
  }));
}
}

// ---------- 3. 消息：测试群发消息 ----------
if (want('message')) {
console.log('');
console.log('【消息】');
let chatId = '';
try {
  const chats = await call('GET', '/im/chats');
  chatId = chats.items?.[0]?.chatId ?? '';
} catch (e) {
  console.log(`  拉取群列表失败: ${e.message}`);
}
if (!chatId) {
  console.log('  跳过：没有可用群');
} else {
  const messages = [
    { type: 'text', content: { text: '大家早，本周计划已同步到待办，请查收。' } },
    { type: 'text', content: { text: '日历页面联调完成，可以体验月历选日期了。' } },
    { type: 'post', content: {
        zh_cn: {
          title: '联调测试通知',
          content: [[{ tag: 'text', text: '这是一条富文本测试消息。' }], [{ tag: 'text', text: '用于验证消息页排版效果。' }]],
        },
      } },
    { type: 'text', content: { text: '项目进展顺利，感谢各位支持！' } },
  ];
  for (const m of messages) {
    await step(`发消息 [${m.type}] ${(m.content.text ?? m.content.zh_cn?.title ?? '').slice(0, 20)}`, () =>
      call('POST', '/im/send', { chat_id: chatId, msg_type: m.type, content: m.content }));
  }
}
}

// ---------- 4. 云文档：创建文档 ----------
if (want('docs')) {
console.log('');
console.log('【云文档】');
// 中继没有独立"创建文档"端点；用 proxy 调飞书 docx create
try {
  const r = await step('创建测试文档（飞书 docx）', () => call('POST', '/proxy/call', {
    method: 'POST',
    path: '/open-apis/docx/v1/documents',
    body: { title: '[联调测试] 空间计算项目说明' },
  }));
  const docId = r?.data?.document?.document_id;
  if (docId) {
    await step('写入文档内容块', () => call('POST', `/docs/${docId}/blocks`, {
      type: 'text', text: '这是一段由联调脚本写入的测试内容，用于验证文档页展示效果。',
    }));
  }
} catch (e) {
  console.log(`  跳过文档创建: ${e.message}`);
}
}

// ---------- 汇总 ----------
console.log('');
console.log('========== 汇总 ==========');
console.log(`成功: ${ok}   失败: ${fail}`);
if (failures.length) {
  console.log('失败项:');
  failures.forEach((f) => console.log('  - ' + f));
}
