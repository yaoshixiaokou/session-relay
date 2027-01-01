import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { handoff, startRuntime, listSessions, readHistory } from './main.mjs';
import { readFileSync } from 'node:fs';

const args = { sourceSessionId: 'old-session', title: '继续开发', summary: '目标：修复问题。\n已完成：定位。\n下一步：验证。' };

for (const mode of ['build', 'plan']) {
  test(`按 create/open/send 顺序交接：${mode}`, async () => {
    const calls = [];
    const result = await handoff({ ...args, mode }, async (method, params) => {
      calls.push({ method, params });
      return method.endsWith('createSession') ? { session: { id: 'new-1' } } : { accepted: true };
    });
    assert.equal(result.status, 'queued');
    assert.equal(result.sessionId, 'new-1');
    assert.deepEqual(calls.map(call => call.method), ['host.chat.createSession', 'host.chat.openSession', 'host.chat.sendMessage']);
    assert.deepEqual(calls[0].params, { title: args.title, mode });
    assert.equal(calls[2].params.sessionId, 'new-1');
    assert.ok(calls[2].params.text.endsWith(args.summary));
    assert.ok(calls[2].params.text.includes('来源会话 ID：old-session'));
    assert.ok(calls[2].params.text.length <= 32000);
  });
}

test('参数不合法时不创建会话', async () => {
  for (const invalid of [null, [], {}, { ...args, title: ' ' }, { ...args, summary: ' ' },
    { ...args, title: 'x'.repeat(101) }, { ...args, summary: 'x'.repeat(28001) },
    { ...args, mode: 'auto' }, { ...args, extra: true }]) {
    await assert.rejects(() => handoff(invalid, () => assert.fail('不应调用宿主')));
  }
});

test('最长摘要不超出消息限制且默认 BUILD', async () => {
  await handoff({ sourceSessionId: 'old-session', title: 'x'.repeat(100), summary: '字'.repeat(28000) }, async (method, params) => {
    if (method.endsWith('createSession')) {
      assert.equal(params.mode, 'build');
      return { session: { id: 'long' } };
    }
    if (method.endsWith('sendMessage')) assert.ok(params.text.length <= 32000);
    return { accepted: true };
  });
});

for (const failureStage of ['create', 'open', 'send']) {
  test(`${failureStage} 失败时停止后续调用并返回部分状态`, async () => {
    const calls = [];
    const result = await handoff(args, async method => {
      calls.push(method);
      if (method === `host.chat.${failureStage === 'create' ? 'createSession' : failureStage === 'open' ? 'openSession' : 'sendMessage'}`) throw new Error('模拟失败');
      return method.endsWith('createSession') ? { session: { id: 'kept' } } : { accepted: true };
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.stage, failureStage);
    assert.equal(result.sessionId, failureStage === 'create' ? null : 'kept');
    assert.equal(calls.length, ['create', 'open', 'send'].indexOf(failureStage) + 1);
    assert.ok(calls.every(method => !/delete|stop/.test(method)));
  });
}

test('打开未接受时不发送', async () => {
  const result = await handoff(args, async method => {
    if (method.endsWith('createSession')) return { session: { id: 'kept' } };
    assert.equal(method, 'host.chat.openSession');
    return { accepted: false };
  });
  assert.equal(result.stage, 'open');
});

test('发送未接受时不报告成功', async () => {
  const result = await handoff(args, async method => method.endsWith('createSession')
    ? { session: { id: 'kept' } } : { accepted: method.endsWith('openSession') });
  assert.equal(result.status, 'failed');
  assert.equal(result.stage, 'send');
});

test('缺失新会话 ID 时不继续', async () => {
  const result = await handoff(args, async method => {
    assert.equal(method, 'host.chat.createSession');
    return {};
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.stage, 'create');
});

function runtimeHarness(reply, timeoutMs = 1000) {
  const input = new PassThrough();
  const output = new PassThrough();
  const messages = [];
  const waiters = new Map();
  output.on('data', data => {
    for (const line of data.toString().trim().split('\n')) {
      const message = JSON.parse(line);
      messages.push(message);
      if (message.method) queueMicrotask(() => reply(message, send));
      else { waiters.get(message.id)?.(message); waiters.delete(message.id); }
    }
  });
  const runtime = startRuntime(input, output, timeoutMs);
  function send(message) { input.write(JSON.stringify(message) + '\n'); }
  return {
    messages, send,
    invoke(id, method = 'tool.invoke', params = { handler: 'tools.handoff', args }) {
      return new Promise(resolve => { waiters.set(id, resolve); send({ jsonrpc: '2.0', id, method, params }); });
    },
    close() { runtime.close(); input.end(); output.end(); }
  };
}

test('真实 NDJSON 消息循环匹配宿主响应并返回原调用 ID', async () => {
  const harness = runtimeHarness((message, send) => send({
    jsonrpc: '2.0', id: message.id,
    result: message.method.endsWith('createSession') ? { session: { id: 'rpc-new' } } : { accepted: true }
  }));
  try {
    harness.send(null);
    const result = await harness.invoke(77);
    assert.equal(result.id, 77);
    assert.equal(result.result.sessionId, 'rpc-new');
    assert.equal(result.result.status, 'queued');
    assert.equal(harness.messages.filter(message => message.method).length, 3);
    const unknown = await harness.invoke(78, 'ui.invoke');
    assert.equal(unknown.error.code, 'METHOD_UNKNOWN');
  } finally { harness.close(); }
});

test('并发调用被拒绝，宿主超时返回失败且不重试', async () => {
  const harness = runtimeHarness(() => {}, 15);
  try {
    const first = harness.invoke(1);
    const second = await harness.invoke(2);
    assert.equal(second.error.code, 'RELAY_BUSY');
    const result = await first;
    assert.equal(result.result.status, 'failed');
    assert.equal(result.result.stage, 'create');
    assert.equal(harness.messages.filter(message => message.method).length, 1);
  } finally { harness.close(); }
});

test('宿主错误响应转为可见失败', async () => {
  const harness = runtimeHarness((message, send) => send({
    jsonrpc: '2.0', id: message.id, error: { code: 'CHAT_UI_UNAVAILABLE', message: '聊天页不可用' }
  }));
  try {
    const result = await harness.invoke('error-test');
    assert.equal(result.result.status, 'failed');
    assert.equal(result.result.error, '聊天页不可用');
  } finally { harness.close(); }
});

test('清单、参数和技能引用完整', () => {
  const manifest = JSON.parse(readFileSync(new URL('./plugin.json', import.meta.url)));
  assert.equal(manifest.publisher, manifest.id.split('.')[0]);
  assert.equal(manifest.runtime.entry, 'main.mjs');
  const repository = new URL(manifest.repository);
  assert.equal(repository.protocol, 'https:');
  assert.ok(repository.hostname);
  assert.ok(repository.pathname.replaceAll('/', '').length > 0, '源码地址必须包含非空路径');
  assert.equal(repository.username + repository.password + repository.search + repository.hash, '');
  for (const tool of manifest.contributes.tools) {
    const schema = JSON.parse(readFileSync(new URL(tool.inputSchema, import.meta.url)));
    assert.equal(schema.type, 'object');
    if (tool.id === 'handoff') {
      assert.deepEqual(schema.required, ['title', 'summary', 'sourceSessionId']);
      assert.deepEqual(schema.properties.mode.enum, ['build', 'plan']);
    }
  }
  for (const skill of manifest.contributes.skills) {
    assert.ok(readFileSync(new URL(skill.file, import.meta.url), 'utf8').includes('plugin__yaoshixiaokou_session-relay__handoff'));
  }
});
