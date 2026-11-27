/**
 * 真机凭证探针：只做「申请设备授权码」这一步，不涉及任何用户数据。
 * 用来确认三件事：凭证有效、授权服务地址正确、请求体格式（public client 还是 Basic Auth）。
 */
import { config } from '../src/config.js';
import { feishuRequest } from '../src/feishu/http.js';

const short = (v) => (v ? `${String(v).slice(0, 12)}…(${String(v).length})` : '(空)');

async function tryStart(label, { withBasic }) {
  const url = `${config.accountsBase}/oauth/v1/device_authorization`;
  const headers = {};
  if (withBasic) {
    headers.Authorization =
      'Basic ' + Buffer.from(`${config.appId}:${config.appSecret}`).toString('base64');
  }
  process.stdout.write(`\n▸ ${label}\n  POST ${url}\n  body: client_id + scope\n`);
  try {
    const res = await feishuRequest(url, {
      method: 'POST',
      headers,
      body: { client_id: config.appId, scope: config.scopes.join(' ') },
      bodyType: 'form',
    });
    console.log('  ✓ 成功');
    console.log('    user_code        :', res.user_code);
    console.log('    verification_uri :', res.verification_uri ?? res.verification_url);
    console.log('    complete         :', res.verification_uri_complete ?? '(未返回)');
    console.log('    interval         :', res.interval, 'seconds');
    console.log('    expires_in       :', res.expires_in, 'seconds');
    console.log('    device_code      :', short(res.device_code));
    return res;
  } catch (err) {
    console.log('  ✗ 失败:', err.message);
    if (err.payload) console.log('    原始响应:', JSON.stringify(err.payload).slice(0, 600));
    return null;
  }
}

async function main() {
  console.log('=== 环境 ===');
  console.log('appId       :', short(config.appId));
  console.log('appSecret   :', config.appSecret ? '(已配置)' : '(未配置)');
  console.log('accountsBase:', config.accountsBase);
  console.log('openBase    :', config.openBase);
  console.log('scopes      :', config.scopes.join(' '));

  if (!config.appId || !config.appSecret) {
    console.error('\n缺少凭证，请在 server/.env 中配置');
    process.exit(1);
  }

  const a = await tryStart('方案 A：public client（client_id 放在请求体）', { withBasic: false });
  const b = a ? null : await tryStart('方案 B：client_secret_basic（Basic Auth）', { withBasic: true });

  const ok = a ?? b;
  console.log('\n=== 结论 ===');
  if (!ok) {
    console.log('两种请求方式都被拒绝。常见原因：');
    console.log('  1. 应用未开启「机器人」能力以外的必要配置');
    console.log('  2. 应用尚未发布 / 未获得管理员审核通过');
    console.log('  3. scope 里的权限未在开发者后台勾选（offline_access、contact:user.base:readonly）');
    console.log('  4. 该租户未开放设备授权流，需要用扫码登录（授权码模式）替代');
    process.exit(1);
  }
  console.log(`可用方式：${a ? 'A（public client）' : 'B（Basic Auth）'}`);
  console.log(`下一步：在手机飞书里打开 ${ok.verification_uri} 并输入 ${ok.user_code} 完成授权，`);
  console.log('然后跑 node scripts/probe-live-token.js 验证轮询能换到 token。');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
