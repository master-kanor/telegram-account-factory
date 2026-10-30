import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { createMockTelegram } from '../src/telegram-mock.js';

async function startApp(tokens = {}) {
  const telegram = createMockTelegram();
  const app = createApp({ telegram, ...tokens });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, server, telegram };
}

async function post(base, path, body, token = '') {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

function parseMcpResponse(text) {
  const dataLine = text.split('\n').find((line) => line.startsWith('data:'));
  return JSON.parse(dataLine ? dataLine.slice(5).trim() : text);
}

async function mcpPost(base, body, { sessionId = '', token = '' } = {}) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    sessionId: res.headers.get('mcp-session-id') || sessionId,
    json: text ? parseMcpResponse(text) : null,
  };
}

test('health reports mock mode', async () => {
  const { base, server } = await startApp();
  const res = await fetch(`${base}/health`);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.mode, 'mock');
  server.close();
});

test('registration start and complete succeeds with the mock code', async (t) => {
  const { base, server } = await startApp();
  t.after(() => server.close());

  const start = await post(base, '/registrations/start', {
    phone: '+15551234567',
    first_name: 'Ada',
    last_name: 'Lovelace',
    username: 'adalovelace',
  });
  assert.equal(start.status, 200);
  assert.match(start.body.registrationId, /^reg_/);

  const wrong = await post(base, '/registrations/complete', {
    registration_id: start.body.registrationId,
    code: '00000',
  });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.body.error, 'PHONE_CODE_INVALID');

  const done = await post(base, '/registrations/complete', {
    registration_id: start.body.registrationId,
    code: '12345',
  });
  assert.equal(done.status, 200);
  assert.equal(done.body.success, true);
  assert.match(done.body.sessionString, /^mock-string-session:/);
  assert.match(done.body.telethonSession, /^mock-telethon-session:/);
  assert.equal(done.body.hexSession.dcId, 2);
  assert.equal(done.body.hexSession.authKey.length, 512);
  assert.equal(done.body.user.first_name, 'Ada');
  assert.equal(done.body.user.username, 'adalovelace');
});

test('registration endpoints enforce the bearer token', async (t) => {
  const { base, server } = await startApp({ registrationToken: 'secret-token' });
  t.after(() => server.close());

  const denied = await post(base, '/registrations/start', {
    phone: '+15551234567',
    first_name: 'Ada',
    last_name: 'Lovelace',
  });
  assert.equal(denied.status, 401);

  const allowed = await post(
    base,
    '/registrations/start',
    { phone: '+15551234567', first_name: 'Ada', last_name: 'Lovelace' },
    'secret-token',
  );
  assert.equal(allowed.status, 200);
});

test('MCP exposes tools and can start a registration', async (t) => {
  const { base, server } = await startApp({ mcpToken: 'mcp-secret' });
  t.after(() => server.close());

  const init = await mcpPost(
    base,
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'n8n-test', version: '1.0.0' },
      },
    },
    { token: 'mcp-secret' },
  );
  assert.equal(init.status, 200);
  assert.ok(init.sessionId);

  const initialized = await mcpPost(
    base,
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { sessionId: init.sessionId, token: 'mcp-secret' },
  );
  assert.ok([200, 202].includes(initialized.status));

  const list = await mcpPost(
    base,
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    { sessionId: init.sessionId, token: 'mcp-secret' },
  );
  assert.equal(list.status, 200);
  const names = list.json.result.tools.map((tool) => tool.name);
  assert.ok(names.includes('start_telegram_registration'));
  assert.ok(names.includes('complete_telegram_registration'));

  const call = await mcpPost(
    base,
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'start_telegram_registration',
        arguments: { phone: '+15551234567', first_name: 'Ada', last_name: 'Lovelace', username: 'adalovelace' },
      },
    },
    { sessionId: init.sessionId, token: 'mcp-secret' },
  );
  assert.equal(call.status, 200);
  const payload = JSON.parse(call.json.result.content[0].text);
  assert.match(payload.registrationId, /^reg_/);
});
