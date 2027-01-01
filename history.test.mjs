import test from 'node:test';
import assert from 'node:assert/strict';
import { listSessions, readHistory, handoff } from './main.mjs';
import { PassThrough } from 'node:stream';
import { startRuntime } from './main.mjs';

const message = { id: 'm1', role: 'assistant', content: '公开答复', timestamp: 123,
  reasoning: '不可返回', toolCalls: [{ arguments: '不可返回' }], attachments: ['不可返回'],
  unexpected: { reasoning: '不可返回' } };

test('历史默认单页且仅映射白名单字段', async () => {
  const result = await readHistory({ sessionId: 'old-id' }, async (method, params) => {
    assert.equal(method, 'host.chat.listMessages');
    assert.deepEqual(params, { sessionId: 'old-id', limit: 10 });
    return { messages: [message], hasMore: true };
  });
  assert.equal(result.nextBefore, 123);
  assert.equal(result.hasMore, true);
  assert.equal(result.messages[0].content, '公开答复');
  assert.ok(!JSON.stringify(result).includes('不可返回'));
  for (const field of ['reasoning', 'toolCalls', 'attachments', 'unexpected']) {
    assert.ok(!Object.hasOwn(result.messages[0], field));
  }
});

test('分页传递 before，消息正序返回并标记长正文', async () => {
  const result = await readHistory({ sessionId: 'old-id', before: 500, limit: 2 }, async (_, params) => {
    assert.deepEqual(params, { sessionId: 'old-id', before: 500, limit: 2 });
    return { messages: [{ ...message, timestamp: 300 }, { ...message, timestamp: 100, content: 'x'.repeat(5000) }], hasMore: true };
  });
  assert.equal(result.nextBefore, 100);
  assert.equal(result.messages[0].content.length, 4000);
  assert.equal(result.messages[0].contentTruncated, true);
  assert.equal(result.messages[1].contentTruncated, false);
});

test('空页和最后一页没有续页游标', async () => {
  for (const messages of [[], [message]]) {
    const result = await readHistory({ sessionId: 'old-id' }, async () => ({ messages, hasMore: false }));
    assert.equal(result.nextBefore, null);
    assert.equal(result.hasMore, false);
  }
});

test('会话列表只公开定位需要的字段且不默认选首项', async () => {
  const result = await listSessions({}, async (method, params) => {
    assert.equal(method, 'host.chat.listSessions');
    assert.deepEqual(params, { limit: 200, includeSubagents: false });
    return { sessions: [{ id: 's', title: '标题', updatedAt: 123, goal: '不可返回', providerId: '不可返回' }] };
  });
  assert.deepEqual(result.sessions, [{ id: 's', title: '标题', updatedAt: 123 }]);
  assert.ok(!JSON.stringify(result).includes('不可返回'));
});

test('读取参数校验失败时不调用宿主', async () => {
  for (const args of [null, [], {}, { sessionId: '' }, { sessionId: '../x' },
    { sessionId: 's', limit: 0 }, { sessionId: 's', limit: 21 }, { sessionId: 's', limit: 1.5 },
    { sessionId: 's', before: -1 }, { sessionId: 's', before: Infinity },
    { sessionId: 's', before: '123' }, { sessionId: 's', after: 123 }]) {
    await assert.rejects(() => readHistory(args, () => assert.fail('不得调用宿主')));
  }
  await assert.rejects(() => listSessions({ extra: true }, () => assert.fail('不得调用宿主')));
});

test('接力必须有来源 ID，且拒绝伪造格式', async () => {
  for (const sourceSessionId of [undefined, '', '../s', 's\n']) {
    await assert.rejects(() => handoff({ title: 't', summary: 's', sourceSessionId }, () => assert.fail('不得创建')));
  }
});

test('宿主拒绝跨工作区、已删除会话时原样失败，不重试', async () => {
  for (const code of ['SESSION_FORBIDDEN', 'SESSION_NOT_FOUND']) {
    let calls = 0;
    await assert.rejects(() => readHistory({ sessionId: 's' }, async () => { calls++; throw new Error(code); }), new RegExp(code));
    assert.equal(calls, 1);
  }
});

test('无效宿主返回不产生历史结果', async () => {
  for (const result of [{}, { messages: [null] }, { messages: [{ timestamp: '123' }] }]) {
    await assert.rejects(() => readHistory({ sessionId: 's' }, async () => result));
  }
});

for (const [handler, args, hostResult] of [
  ['tools.readHistory', { sessionId: 's' }, { messages: [message], hasMore: false }],
  ['tools.listSessions', {}, { sessions: [{ id: 's', title: 't', updatedAt: 1 }] }]
]) {
  test(`运行时路由 ${handler}`, async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const runtime = startRuntime(input, output);
    try {
      const result = await new Promise(resolve => {
        output.on('data', data => {
          for (const line of data.toString().trim().split('\n')) {
            const msg = JSON.parse(line);
            if (msg.method) queueMicrotask(() => input.write(JSON.stringify({ id: msg.id, result: hostResult }) + '\n'));
            else resolve(msg);
          }
        });
        input.write(JSON.stringify({ id: 1, method: 'tool.invoke', params: { handler, args } }) + '\n');
      });
      assert.equal(result.id, 1);
      assert.ok(result.result);
      assert.ok(!JSON.stringify(result).includes('不可返回'));
    } finally { runtime.close(); input.end(); output.end(); }
  });
}
