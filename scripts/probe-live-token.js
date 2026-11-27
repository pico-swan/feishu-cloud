/**
 * 直接用真实的 provider 代码路径验证第二段：申请授权码 → 轮询换 token。
 *
 * 没有人工去手机上确认时，预期结果是 authorization_pending。
 * 这恰好能验证：轮询请求体格式正确、错误体解析正确（状态机能正确落在 pending 分支）。
 *
 * 如果你愿意扫码，加 --wait 参数，脚本会一直轮询到授权完成并打印用户信息。
 */
import { config } from '../src/config.js';
import { createLiveProvider } from '../src/modules/auth/device-flow.js';
import { FeishuError } from '../src/feishu/http.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wait = process.argv.includes('--wait');

async function main() {
  const provider = createLiveProvider(config);

  console.log('=== ① startDeviceAuthorization（走实现里的代码路径）===');
  const device = await provider.startDeviceAuthorization();
  console.log('  user_code :', device.userCode);
  console.log('  二维码内容 :', device.verificationUriComplete);
  console.log('  interval  :', device.interval, 's   expires_in:', device.expiresIn, 's');

  if (wait) {
    console.log('\n请现在用手机飞书打开上面链接并确认授权，脚本会持续轮询…');
  }

  console.log('\n=== ② pollDeviceToken ===');
  const deadline = Date.now() + (wait ? device.expiresIn : 20) * 1000;
  let attempt = 0;
  let intervalMs = device.interval * 1000;

  while (Date.now() < deadline) {
    attempt += 1;
    try {
      const tokens = await provider.pollDeviceToken(device.deviceCode);
      console.log(`  第 ${attempt} 次 → ✓ 换到 token`);
      console.log('    access_token  :', `${tokens.accessToken.slice(0, 16)}…`);
      console.log('    expires_in    :', tokens.accessExpiresIn);
      console.log('    refresh_token :', tokens.refreshToken ? '已返回' : '未返回（缺 offline_access）');
      console.log('    refresh_expires_in:', tokens.refreshExpiresIn);
      console.log('    scope         :', tokens.scope);

      const user = await provider.getUserInfo(tokens.accessToken);
      console.log('\n=== ③ getUserInfo ===');
      console.log('  ', JSON.stringify(user, null, 2).replace(/\n/g, '\n  '));
      console.log('\n✓ 登录全链路打通');
      return;
    } catch (err) {
      const type = err instanceof FeishuError ? err.type : '';
      if (type === 'authorization_pending') {
        console.log(`  第 ${attempt} 次 → pending（预期：还没人扫码）`);
      } else if (type === 'slow_down') {
        intervalMs += 2000;
        console.log(`  第 ${attempt} 次 → slow_down，间隔调整为 ${intervalMs / 1000}s`);
      } else {
        console.log(`  第 ${attempt} 次 → ✗ ${err.type ?? ''} ${err.message}`);
        console.log('    原始响应:', JSON.stringify(err.payload ?? {}).slice(0, 500));
        process.exit(1);
      }
    }
    await sleep(intervalMs);
  }

  console.log('\n✓ 已验证：请求体与错误解析都正确（授权需要人工扫码，未完成属预期）');
  console.log('  想完整跑通，执行：node scripts/probe-live-token.js --wait');
}

main().catch((e) => {
  console.error('✗', e.message);
  if (e.payload) console.error(JSON.stringify(e.payload).slice(0, 500));
  process.exit(1);
});
