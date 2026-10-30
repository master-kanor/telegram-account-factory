import http from 'node:http';

const json = (res, status, body) => {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
};

const readBody = (req) =>
  new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1_000_000) reject(new Error('body too large'));
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', reject);
  });

export function createMockState() {
  return {
    mode: 'success',
    offers: {
      data: {
        tg: {
          2: { prices: { default: 0.12, retail: 0.12, min: 0.1 }, counts: { total: 3, physical: 3, defaultPrice: 3 } },
          6: { prices: { default: 0.25, retail: 0.25, min: 0.2 }, counts: { total: 8, physical: 8, defaultPrice: 8 } },
          33: { prices: { default: 0.05, retail: 0.05, min: 0.05 }, counts: { total: 0, physical: 0, defaultPrice: 0 } },
        },
      },
    },
    otpPolls: 0,
    buyBody: null,
    buyCalls: 0,
    finishCalls: 0,
    cancelCalls: 0,
    sessions: [],
    hexSessions: [],
    addSessionFails: false,
    accounts: [],
    failures: [],
  };
}

export function startMockUpstream({ port = 0, state = createMockState() } = {}) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;
    const method = req.method;

    if (method === 'POST' && path === '/__reset') {
      const body = await readBody(req);
      Object.assign(state, createMockState());
      if (body.mode) state.mode = body.mode;
      if (body.addSessionFails) state.addSessionFails = true;
      return json(res, 200, { ok: true, mode: state.mode });
    }
    if (method === 'GET' && path === '/__state') return json(res, 200, state);

    if (method === 'GET' && path === '/api/v1/activations/offers/sms') {
      if (req.headers.authorization !== 'ApiKey test-herosms-key') {
        return json(res, 401, { error: 'unauthorized' });
      }
      return json(res, 200, state.offers);
    }

    if (method === 'POST' && path === '/api/v1/activations') {
      if (req.headers.authorization !== 'ApiKey test-herosms-key') {
        return json(res, 401, { error: 'unauthorized' });
      }
      const body = await readBody(req);
      state.buyCalls += 1;
      state.buyBody = body;
      return json(res, 200, {
        data: [
          {
            id: 1001,
            status: 4,
            phone: 15551234567,
            service: 'tg',
            country: body.country,
            countryPhoneCode: 1,
            operator: 'any',
            price: body.maxPrice,
            createdAt: new Date().toISOString(),
            expiredAt: new Date(Date.now() + 20 * 60_000).toISOString(),
            verificationType: 'sms',
            subtype: 1,
            otpLast: null,
            otpTotalCount: 0,
            otpList: [],
          },
        ],
      });
    }

    if (method === 'GET' && path === '/api/v1/activations/1001/otp/last') {
      if (req.headers.authorization !== 'ApiKey test-herosms-key') {
        return json(res, 401, { error: 'unauthorized' });
      }
      state.otpPolls += 1;
      if (state.mode === 'timeout') return json(res, 200, { data: null });
      if (state.mode === 'wrong') {
        return json(res, 200, {
          data: { id: 'otp-1', smsCode: '00000', smsText: 'Your code is 00000', type: 'sms', service: 'tg' },
        });
      }
      if (state.otpPolls < 3) return json(res, 200, { data: null });
      return json(res, 200, {
        data: { id: 'otp-1', smsCode: '12345', smsText: 'Your Telegram code is 12345', type: 'sms', service: 'tg' },
      });
    }

    if (method === 'POST' && path === '/api/v1/activations/1001/finish') {
      state.finishCalls += 1;
      return json(res, 200, { success: true });
    }

    if (method === 'DELETE' && path === '/api/v1/activations/1001') {
      state.cancelCalls += 1;
      return json(res, 200, { success: true });
    }

    if (method === 'POST' && path === '/api/accounts/add-session') {
      if (req.headers.authorization !== 'Bearer test-open-teleset-key') {
        return json(res, 401, { detail: 'invalid open-teleset key' });
      }
      if (state.addSessionFails) {
        return json(res, 502, { detail: 'Session import failed: Not a valid string' });
      }
      const body = await readBody(req);
      state.sessions.push(body);
      return json(res, 200, { success: true, account_id: body.account_id });
    }

    if (method === 'POST' && path === '/api/accounts/add-hex-session') {
      if (req.headers.authorization !== 'Bearer test-open-teleset-key') {
        return json(res, 401, { detail: 'invalid open-teleset key' });
      }
      const body = await readBody(req);
      state.hexSessions.push(body);
      return json(res, 200, { success: true, account_id: body.account_id });
    }

    if (method === 'POST' && /^\/v0\/base123\/[^/]+$/.test(path)) {
      if (req.headers.authorization !== 'Bearer test-airtable-token') {
        return json(res, 401, { error: { message: 'invalid airtable token' } });
      }
      const table = decodeURIComponent(path.split('/').pop());
      const body = await readBody(req);
      const record = { id: `rec_${table}_${Date.now()}`, fields: body.fields, createdTime: new Date().toISOString() };
      if (table === 'Failures') state.failures.push(record);
      else state.accounts.push(record);
      return json(res, 200, record);
    }

    return json(res, 404, { error: 'not_found', path, method });
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      resolve({
        server,
        state,
        port: server.address().port,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.MOCK_PORT || 9200);
  const mock = await startMockUpstream({ port });
  console.log(`mock upstream on http://127.0.0.1:${mock.port}`);
}
