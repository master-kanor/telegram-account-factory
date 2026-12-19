import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { startMockUpstream } from '../mocks/upstream.mjs';
import { createApp } from '../services/registration/src/server.js';
import { createMockTelegram } from '../services/registration/src/telegram-mock.js';

const workflow = JSON.parse(
  readFileSync(new URL('../n8n/telegram-account-factory.json', import.meta.url), 'utf8'),
);
const nodesByName = new Map(workflow.nodes.map((node) => [node.name, node]));
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

function refFactory(outputs) {
  return (name) => {
    const items = outputs.get(name) || [];
    return {
      first() {
        if (!items.length) throw new Error(`No output for node "${name}"`);
        return items[0];
      },
      all() {
        return items;
      },
    };
  };
}

function evalExpression(expression, item, env, outputs) {
  const fn = new Function('$json', '$env', '$vars', '$', 'encodeURIComponent', `return (${expression});`);
  return fn(item.json || {}, env, env, refFactory(outputs), encodeURIComponent);
}

function evalValue(value, item, env, outputs) {
  if (typeof value !== 'string' || !value.startsWith('=')) return value;
  const expression = value.slice(1);
  const matches = [...expression.matchAll(/\{\{([\s\S]*?)\}\}/g)];
  if (matches.length === 1 && matches[0][0].trim() === expression.trim()) {
    return evalExpression(matches[0][1], item, env, outputs);
  }
  return expression.replace(/\{\{([\s\S]*?)\}\}/g, (_match, inner) => {
    const result = evalExpression(inner, item, env, outputs);
    return result === undefined || result === null ? '' : String(result);
  });
}

function testCondition(condition, item, env, outputs) {
  const left = evalValue(condition.leftValue, item, env, outputs);
  const right = evalValue(condition.rightValue, item, env, outputs);
  const operation = condition.operator.operation;
  if (operation === 'notEmpty') return left !== '' && left !== null && left !== undefined;
  if (operation === 'empty') return left === '' || left === null || left === undefined;
  if (operation === 'true') return left === true;
  if (operation === 'false') return left === false;
  if (operation === 'lt') return Number(left) < Number(right);
  if (operation === 'lte') return Number(left) <= Number(right);
  if (operation === 'gt') return Number(left) > Number(right);
  if (operation === 'gte') return Number(left) >= Number(right);
  if (operation === 'equals') return left === right;
  throw new Error(`Unsupported operator: ${operation}`);
}

async function executeHttp(node, items, env, outputs) {
  const params = node.parameters;
  const results = [[], []];
  for (const item of items) {
    const url = evalValue(params.url, item, env, outputs);
    const headers = {};
    for (const header of params.headerParameters?.parameters || []) {
      headers[header.name] = evalValue(header.value, item, env, outputs);
    }
    let body;
    if (params.sendBody && params.specifyBody === 'json') {
      body = evalValue(params.jsonBody, item, env, outputs);
    }
    const response = await fetch(url, { method: params.method, headers, body });
    let data = null;
    const text = await response.text();
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    if (!response.ok) {
      const errorItem = {
        json: {
          error: {
            message: (data && (data.detail || data.error?.message || data.error)) || `HTTP ${response.status}`,
            status: response.status,
            response: { body: data },
          },
        },
      };
      if (node.onError === 'continueErrorOutput') results[1].push(errorItem);
      else if (node.onError === 'continueRegularOutput') results[0].push(errorItem);
      else throw new Error(`HTTP ${response.status} from ${url}: ${JSON.stringify(data)}`);
    } else {
      results[0].push({ json: data });
    }
  }
  return results;
}

async function runWorkflow(env, { startNode = 'Manual Trigger', startItems = [{ json: {} }], maxSteps = 2000 } = {}) {
  const outputs = new Map();
  const queue = [{ name: startNode, items: startItems }];
  let steps = 0;

  while (queue.length) {
    steps += 1;
    if (steps > maxSteps) throw new Error('Workflow exceeded max steps (possible loop)');
    const { name, items } = queue.shift();
    if (!items.length) continue;
    const node = nodesByName.get(name);
    if (!node || node.type === 'n8n-nodes-base.stickyNote') continue;

    let result;
    if (node.type === 'n8n-nodes-base.manualTrigger' || node.type === 'n8n-nodes-base.scheduleTrigger') {
      result = [items];
    } else if (node.type === 'n8n-nodes-base.code') {
      const fn = new AsyncFunction('$input', '$', '$env', '$vars', node.parameters.jsCode);
      const input = {
        first: () => items[0],
        all: () => items,
        item: items[0],
      };
      try {
        const output = await fn(input, refFactory(outputs), env, env);
        result = [output];
      } catch (error) {
        if (node.onError === 'continueErrorOutput') {
          result = [[], [{ json: { error: { message: error.message } } }]];
        } else {
          throw error;
        }
      }
    } else if (node.type === 'n8n-nodes-base.httpRequest') {
      result = await executeHttp(node, items, env, outputs);
    } else if (node.type === 'n8n-nodes-base.if') {
      const truthy = [];
      const falsy = [];
      for (const item of items) {
        const pass = node.parameters.conditions.conditions.every((condition) =>
          testCondition(condition, item, env, outputs),
        );
        (pass ? truthy : falsy).push(item);
      }
      result = [truthy, falsy];
    } else {
      result = [items];
    }

    outputs.set(name, result[0] || []);
    const connections = workflow.connections[name]?.main || [];
    for (let index = 0; index < result.length; index += 1) {
      if (!result[index]?.length) continue;
      for (const target of connections[index] || []) {
        queue.push({ name: target.node, items: result[index] });
      }
    }
  }

  return outputs;
}

async function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

const registrationServer = await listen(
  createApp({ telegram: createMockTelegram({ code: '12345' }), registrationToken: 'test-reg-token' }),
);
const registrationPort = registrationServer.address().port;
const mock = await startMockUpstream();

const baseEnv = {
  HEROSMS_API_KEY: 'test-herosms-key',
  HEROSMS_BASE_URL: `http://127.0.0.1:${mock.port}/api/v1`,
  HEROSMS_MAX_PRICE: '0.5',
  MAX_OTP_ATTEMPTS: '5',
  OTP_POLL_SECONDS: '1',
  REGISTRATION_SERVICE_URL: `http://127.0.0.1:${registrationPort}`,
  REGISTRATION_AUTH_TOKEN: 'test-reg-token',
  OPEN_TELESET_BASE_URL: `http://127.0.0.1:${mock.port}`,
  OPEN_TELESET_API_KEY: 'test-open-teleset-key',
  AIRTABLE_BASE_URL: `http://127.0.0.1:${mock.port}/v0`,
  AIRTABLE_BASE_ID: 'base123',
  AIRTABLE_ACCOUNTS_TABLE: 'Accounts',
  AIRTABLE_FAILURES_TABLE: 'Failures',
  AIRTABLE_TOKEN: 'test-airtable-token',
};

async function reset(mode = 'success') {
  await fetch(`http://127.0.0.1:${mock.port}/__reset`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode }),
  });
}

let failed = false;

try {
  console.log('Scenario 1: cheapest number -> OTP -> register -> open-teleset -> Airtable');
  await reset('success');
  await runWorkflow(baseEnv);
  assert.equal(mock.state.buyCalls, 1, 'should buy exactly one activation');
  assert.deepEqual(mock.state.buyBody, {
    service: 'tg',
    country: 2,
    amount: 1,
    maxPrice: 0.12,
    verificationType: 'sms',
  });
  assert.equal(mock.state.otpPolls, 3, 'should poll until the third OTP check');
  assert.equal(mock.state.finishCalls, 1, 'should finish the activation');
  assert.equal(mock.state.cancelCalls, 0, 'should not cancel a successful activation');
  assert.equal(mock.state.sessions.length, 1, 'should import one session');
  assert.match(mock.state.sessions[0].session_string, /^mock-telethon-session:/);
  assert.equal(mock.state.hexSessions.length, 0, 'should not need the hex fallback');
  assert.equal(mock.state.accounts.length, 1, 'should write one account');
  assert.equal(mock.state.failures.length, 0, 'should not write failures');

  const account = mock.state.accounts[0].fields;
  assert.equal(account.Phone, '+15551234567');
  assert.equal(account.Status, 'active');
  assert.equal(account['Open-Teleset Imported'], true);
  assert.equal(account['Activation ID'], 1001);
  assert.equal(account.Cost, 0.12);
  assert.match(account.Username, /^@[a-z0-9_]{5,32}$/);
  assert.ok(account['First Name'].length > 1);
  assert.ok(account['Last Name'].length > 1);
  assert.ok(account['Telegram ID'].length > 5);
  console.log('  ok:', JSON.stringify({
    phone: account.Phone,
    name: `${account['First Name']} ${account['Last Name']}`,
    username: account.Username,
    status: account.Status,
  }));

  console.log('Scenario 2: OTP timeout -> cancel/refund -> failure row');
  await reset('timeout');
  await runWorkflow({ ...baseEnv, MAX_OTP_ATTEMPTS: '3' });
  assert.equal(mock.state.cancelCalls, 1, 'should cancel the activation');
  assert.equal(mock.state.finishCalls, 0, 'should not finish');
  assert.equal(mock.state.accounts.length, 0, 'should not write an account');
  assert.equal(mock.state.failures.length, 1, 'should write one failure');
  assert.equal(mock.state.failures[0].fields.Stage, 'otp_timeout');
  assert.equal(mock.state.failures[0].fields.Phone, '+15551234567');
  console.log('  ok:', mock.state.failures[0].fields.Stage);

  console.log('Scenario 3: invalid OTP -> registration failure -> cancel/refund');
  await reset('wrong');
  await runWorkflow(baseEnv);
  assert.equal(mock.state.cancelCalls, 1, 'should cancel the activation');
  assert.equal(mock.state.finishCalls, 0, 'should not finish');
  assert.equal(mock.state.accounts.length, 0, 'should not write an account');
  assert.equal(mock.state.failures.length, 1, 'should write one failure');
  assert.equal(mock.state.failures[0].fields.Stage, 'complete_failed');
  assert.match(mock.state.failures[0].fields.Error, /invalid|expired/i);
  console.log('  ok:', mock.state.failures[0].fields.Stage);

  console.log('Scenario 4: max price too low -> no-offer failure, no purchase');
  await reset('success');
  await runWorkflow({ ...baseEnv, HEROSMS_MAX_PRICE: '0.01' });
  assert.equal(mock.state.buyCalls, 0, 'should not buy');
  assert.equal(mock.state.cancelCalls, 0, 'should not cancel');
  assert.equal(mock.state.failures.length, 1, 'should write one failure');
  assert.equal(mock.state.failures[0].fields.Stage, 'no_offer');
  console.log('  ok:', mock.state.failures[0].fields.Stage);

  console.log('Scenario 5: add-session rejected -> add-hex-session fallback import');
  await fetch(`http://127.0.0.1:${mock.port}/__reset`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'success', addSessionFails: true }),
  });
  await runWorkflow(baseEnv);
  assert.equal(mock.state.sessions.length, 0, 'add-session should be rejected');
  assert.equal(mock.state.hexSessions.length, 1, 'should fall back to the hex import');
  assert.equal(mock.state.hexSessions[0].dc_id, 2);
  assert.match(mock.state.hexSessions[0].hex_key, /^0{64,}$/);
  assert.equal(mock.state.accounts.length, 1, 'should still write the account');
  assert.equal(mock.state.accounts[0].fields.Status, 'active');
  assert.equal(mock.state.cancelCalls, 0, 'should not cancel after a successful import');
  console.log('  ok: hex fallback ->', mock.state.accounts[0].fields.Status);

  console.log('Scenario 6: dashboard webhook token guard and price override');
  await reset('success');
  await runWorkflow(
    { ...baseEnv, AUTOMATION_WEBHOOK_TOKEN: 'webhook-secret', HEROSMS_MAX_PRICE: '0.01' },
    {
      startNode: 'Automation Webhook',
      startItems: [{
        json: {
          headers: { 'x-automation-token': 'webhook-secret' },
          body: { source: 'open-teleset', run_id: 'run_test', max_price: 0.2 },
        },
      }],
    },
  );
  assert.equal(mock.state.buyCalls, 1, 'webhook override should allow the purchase');
  assert.equal(mock.state.buyBody.maxPrice, 0.12, 'should buy the cheapest offer under the override');
  assert.equal(mock.state.accounts.length, 1, 'should complete the run');
  console.log('  ok: override bought at', mock.state.buyBody.maxPrice);

  console.log('Scenario 7: webhook rejects a bad or missing token without buying');
  await reset('success');
  await assert.rejects(
    runWorkflow(
      { ...baseEnv, AUTOMATION_WEBHOOK_TOKEN: 'webhook-secret' },
      {
        startNode: 'Automation Webhook',
        startItems: [{ json: { headers: { 'x-automation-token': 'wrong' }, body: {} } }],
      },
    ),
    /invalid or missing x-automation-token/,
  );
  assert.equal(mock.state.buyCalls, 0, 'invalid token must not buy');

  await assert.rejects(
    runWorkflow(
      { ...baseEnv, AUTOMATION_WEBHOOK_TOKEN: '' },
      {
        startNode: 'Automation Webhook',
        startItems: [{ json: { headers: { 'x-automation-token': '' }, body: {} } }],
      },
    ),
    /AUTOMATION_WEBHOOK_TOKEN is not set/,
  );
  assert.equal(mock.state.buyCalls, 0, 'unconfigured token must not buy');
  console.log('  ok: guard blocks both cases');

  console.log('\nAll workflow scenarios passed.');
} catch (error) {
  failed = true;
  console.error('\nE2E FAILED:', error.message);
  console.error(JSON.stringify(mock.state, null, 2).slice(0, 4000));
} finally {
  await mock.close();
  await new Promise((resolve) => registrationServer.close(resolve));
  if (failed) process.exit(1);
}
