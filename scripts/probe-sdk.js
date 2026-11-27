import * as lark from '@larksuiteoapi/node-sdk';

const keys = Object.keys(lark).sort();
console.log('=== 顶层导出 ===');
console.log(keys.join(', '));

const client = new lark.Client({
  appId: 'cli_probe',
  appSecret: 'probe',
  appType: lark.AppType.SelfBuild,
  domain: lark.Domain.Feishu,
});

const im = client.im ?? {};
console.log('\n=== client.im 子模块 ===');
console.log(Object.keys(im).sort().join(', '));

const message = im.message ?? {};
console.log('\n=== client.im.message 方法 ===');
console.log(Object.keys(message).sort().join(', '));

const chat = im.chat ?? {};
console.log('\n=== client.im.chat 方法 ===');
console.log(Object.keys(chat).sort().join(', '));

const image = im.image ?? {};
const file = im.file ?? {};
console.log('\n=== client.im.image / file ===');
console.log('image:', Object.keys(image).sort().join(', '));
console.log('file :', Object.keys(file).sort().join(', '));

console.log('\n=== 其它顶层服务 ===');
console.log(
  ['calendar', 'approval', 'task', 'docx', 'contact', 'search']
    .map((k) => `${k}: ${client[k] ? 'yes' : 'no'}`)
    .join('  |  '),
);

console.log('\n=== WSClient / EventDispatcher 形态 ===');
console.log('WSClient:', typeof lark.WSClient);
console.log('EventDispatcher:', typeof lark.EventDispatcher);
console.log('LoggerLevel:', JSON.stringify(lark.LoggerLevel));
console.log('AppType:', JSON.stringify(lark.AppType));
console.log('Domain:', JSON.stringify(lark.Domain));

const wsc = new lark.WSClient({ appId: 'cli_probe', appSecret: 'probe', autoReconnect: true });
console.log('wsClient 自有方法:', Object.getOwnPropertyNames(Object.getPrototypeOf(wsc)).join(', '));

const dispatcher = new lark.EventDispatcher({}).register({});
console.log('dispatcher 自有方法:', Object.getOwnPropertyNames(Object.getPrototypeOf(dispatcher)).join(', '));

console.log('\n=== 请求方法签名（用于裸调） ===');
console.log('client.request:', typeof client.request);
