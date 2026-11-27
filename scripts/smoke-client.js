const BASE = process.env.BASE ?? 'http://127.0.0.1:8787';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, path, { token, body } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'x-client-platform': 'pico-os6',
      'x-client-model': 'swan-emulator',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

function step(msg) {
  console.log(`\n▸ ${msg}`);
}

async function main() {
  step('健康检查');
  const health = await call('GET', '/health');
  console.log(health.body);
  if (!health.body.ok) throw new Error('服务未就绪');

  step('① 发起设备码登录');
  const start = await call('POST', '/auth/device/start', { body: {} });
  if (start.status !== 200) throw new Error(`start 失败：${JSON.stringify(start.body)}`);
  const { sessionId, userCode, verificationUri, interval, expiresIn } = start.body;
  console.log({ userCode, verificationUri, interval, expiresIn });
  console.log(`\n   端上应该显示：${userCode}   （二维码内容：${verificationUri}）\n`);

  step('② 轮询授权状态');
  const deadline = Date.now() + Math.min(expiresIn, 60) * 1000;
  let sessionToken = null;
  let round = 0;
  while (Date.now() < deadline) {
    round += 1;
    const poll = await call('GET', `/auth/device/poll?sessionId=${encodeURIComponent(sessionId)}`);
    const b = poll.body;
    console.log(`   第 ${round} 次 → status=${b.status}${b.notice ? ` notice=${b.notice}` : ''}`);
    if (b.status === 'authorized') {
      sessionToken = b.sessionToken;
      console.log(`   登录成功：${b.user?.name} (${b.user?.openId})`);
      break;
    }
    if (['denied', 'expired', 'error'].includes(b.status)) {
      throw new Error(`授权未能完成：${b.status} ${b.message ?? ''}`);
    }
    await sleep(Math.max(1, b.interval ?? interval) * 1000);
  }
  if (!sessionToken) throw new Error('轮询超时，未拿到 sessionToken');

  step('③ 用 sessionToken 取当前用户');
  const me = await call('GET', '/auth/me', { token: sessionToken });
  console.log(`   HTTP ${me.status}`, me.body);

  step('④ 无效 token 应被拒');
  const bad = await call('GET', '/auth/me', { token: 'not-a-real-token' });
  console.log(`   HTTP ${bad.status}`, bad.body);

  step('⑤ 登出后再取用户应 401');
  const out = await call('POST', '/auth/logout', { token: sessionToken });
  console.log(`   logout HTTP ${out.status}`, out.body);
  const after = await call('GET', '/auth/me', { token: sessionToken });
  console.log(`   after-logout HTTP ${after.status}`, after.body);

  const pass = me.status === 200 && bad.status === 401 && after.status === 401;
  console.log(`\n${pass ? '✓ 登录链路自检通过' : '✗ 登录链路自检未通过'}`);
  process.exit(pass ? 0 : 1);
}

main().catch((err) => {
  console.error('\n✗ 自检失败：', err.message);
  process.exit(1);
});
