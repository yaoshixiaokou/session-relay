import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { sendToSession, listSessions, startRuntime } from './main.mjs';

const args = { session_id: 'target-session', message: '帮我核对这段结论：日志里 401 来自 token 过期。' };

test('投递时标注来自另一个 AI 会话并带上来源与跳数', async () => {
  const calls = [];
  const result = await sendToSession({ ...args, from_session_id: 'source-session', hop: 2 }, async (method, params) => {
    calls.push({ method, params });
    return { accepted: true };
  });
  assert.equal(result.status, 'queued');
  assert.equal(result.sessionId, 'target-session');
  assert.equal(result.hop, 2);
  assert.deepEqual(calls.map(call => call.method), ['host.chat.sendMessage']);
  assert.equal(calls[0].params.sessionId, 'target-session');
  const text = calls[0].params.text;
  assert.ok(text.includes('由另一个 AI 会话发来'));
  assert.ok(text.includes('不是用户在本会话亲手输入'));
  assert.ok(text.includes('来源会话 ID：source-session'));
  assert.ok(text.includes('跳数 2/5'));
  assert.ok(text.endsWith(args.message));
  assert.ok(text.length <= 32000);
});

test('未声明来源时注明来源会话未声明', async () => {
  const result = await sendToSession(args, async () => ({ accepted: true }));
  const text = await new Promise(resolve => {
    sendToSession(args, async (method, params) => { resolve(params.text); return { accepted: true }; });
  });
  assert.equal(result.status, 'queued');
  assert.ok(text.includes('来源会话未声明'));
  assert.ok(text.includes('跳数 1/5'));
});

test('参数不合法时不调用宿主', async () => {
  const invalid = [
    null, [], {}, { message: args.message },
    { ...args, session_id: 'bad id' }, { ...args, session_id: '' },
    { ...args, message: ' ' }, { ...args, message: 'x'.repeat(28001) },
    { ...args, from_session_id: 'bad id' },
    { ...args, hop: 0 }, { ...args, hop: 6 }, { ...args, hop: 1.5 }, { ...args, hop: '1' },
    { ...args, extra: true }
  ];
  for (const value of invalid) {
    await assert.rejects(() => sendToSession(value, () => assert.fail('不应调用宿主')));
  }
});

test('拒绝向来源会话自身投递', async () => {
  await assert.rejects(
    () => sendToSession({ ...args, session_id: 'same', from_session_id: 'same' }, () => assert.fail('不应调用宿主')),
    /回环/
  );
});

test('跳数上下边界可用', async () => {
  for (const hop of [1, 5]) {
    const result = await sendToSession({ ...args, hop }, async () => ({ accepted: true }));
    assert.equal(result.hop, hop);
  }
});

test('宿主未确认入队时不报成功', async () => {
  await assert.rejects(() => sendToSession(args, async () => ({ accepted: false })), /未确认/);
  await assert.rejects(() => sendToSession(args, async () => { throw new Error('CHAT_UI_UNAVAILABLE'); }), /CHAT_UI_UNAVAILABLE/);
});

test('会话列表可包含子代理并透出父会话 ID', async () => {
  const calls = [];
  const result = await listSessions({ include_subagents: true }, async (method, params) => {
    calls.push({ method, params });
    return { sessions: [
      { id: 'main-1', title: '主线', updatedAt: 2, extra: 'drop' },
      { id: 'sub-1', title: '探路子代理', updatedAt: 1, parentSessionId: 'main-1' }
    ] };
  });
  assert.deepEqual(calls[0].params, { limit: 200, includeSubagents: true });
  assert.deepEqual(result.sessions[0], { id: 'main-1', title: '主线', updatedAt: 2 });
  assert.deepEqual(result.sessions[1], { id: 'sub-1', title: '探路子代理', updatedAt: 1, parentSessionId: 'main-1' });
  assert.ok(result.text.includes('已包含子代理会话'));
});

test('默认不包含子代理，非法参数被拒绝', async () => {
  const calls = [];
  await listSessions({}, async (method, params) => { calls.push(params); return { sessions: [] }; });
  assert.deepEqual(calls[0], { limit: 200, includeSubagents: false });
  for (const invalid of [null, [], { include_subagents: 'yes' }, { extra: 1 }]) {
    await assert.rejects(() => listSessions(invalid, () => assert.fail('不应调用宿主')));
  }
});

test('运行时路由 tools.sendToSession 且参数错误可见', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const waiters = new Map();
  const send = message => input.write(JSON.stringify(message) + '\n');
  output.on('data', data => {
    for (const line of data.toString().trim().split('\n')) {
      const message = JSON.parse(line);
      if (message.method) queueMicrotask(() => send({ jsonrpc: '2.0', id: message.id, result: { accepted: true } }));
      else { waiters.get(message.id)?.(message); waiters.delete(message.id); }
    }
  });
  const runtime = startRuntime(input, output, 2000);
  const invoke = (id, value) => new Promise(resolve => {
    waiters.set(id, resolve);
    send({ jsonrpc: '2.0', id, method: 'tool.invoke', params: { handler: 'tools.sendToSession', args: value } });
  });
  try {
    const reply = await invoke(9, args);
    assert.equal(reply.result.status, 'queued');
    assert.equal(reply.result.sessionId, 'target-session');

    const failed = await invoke(10, { ...args, hop: 9 });
    assert.equal(failed.error.code, 'PLUGIN_ERROR');
  } finally { runtime.close(); input.end(); output.end(); }
});
