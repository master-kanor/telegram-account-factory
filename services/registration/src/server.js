import { randomUUID, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { ServiceError, toErrorPayload } from './errors.js';
import { createMockTelegram } from './telegram-mock.js';

function safeEqual(actual, expected) {
  const a = Buffer.from(String(actual || ''));
  const b = Buffer.from(String(expected || ''));
  return a.length === b.length && timingSafeEqual(a, b);
}

function bearer(req) {
  const header = req.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7) : '';
}

function toolResult(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function toolError(err) {
  const payload = toErrorPayload(err);
  return { isError: true, content: [{ type: 'text', text: JSON.stringify(payload.body) }] };
}

export function createApp({ telegram, registrationToken = '', mcpToken = '' }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  const requireRegistrationAuth = (req, res, next) => {
    if (!registrationToken || safeEqual(bearer(req), registrationToken)) return next();
    res.status(401).json({ success: false, error: 'unauthorized', detail: 'Invalid registration service token.' });
  };

  app.get('/health', (_req, res) => {
    res.json({ ok: true, mode: telegram.mode, service: 'telegram-registration', version: '1.0.0' });
  });

  app.post('/registrations/start', requireRegistrationAuth, async (req, res) => {
    const { phone, first_name: firstName, last_name: lastName, username, username_candidates: candidates, proxy } = req.body || {};
    if (!phone || !firstName || !lastName) {
      return res.status(400).json({
        success: false,
        error: 'missing_fields',
        detail: 'phone, first_name and last_name are required.',
      });
    }
    try {
      const result = await telegram.start({
        phone: String(phone),
        firstName: String(firstName),
        lastName: String(lastName),
        username: username ? String(username) : '',
        usernameCandidates: Array.isArray(candidates) ? candidates.map(String) : [],
        proxy,
      });
      res.json(result);
    } catch (err) {
      const { status, body } = toErrorPayload(err);
      res.status(status).json(body);
    }
  });

  app.post('/registrations/complete', requireRegistrationAuth, async (req, res) => {
    const { registration_id: registrationId, code } = req.body || {};
    if (!registrationId || !code) {
      return res.status(400).json({
        success: false,
        error: 'missing_fields',
        detail: 'registration_id and code are required.',
      });
    }
    try {
      res.json(await telegram.complete({ registrationId: String(registrationId), code: String(code) }));
    } catch (err) {
      const { status, body } = toErrorPayload(err);
      res.status(status).json(body);
    }
  });

  app.post('/registrations/2fa', requireRegistrationAuth, async (req, res) => {
    const { registration_id: registrationId, password } = req.body || {};
    if (!registrationId || !password) {
      return res.status(400).json({
        success: false,
        error: 'missing_fields',
        detail: 'registration_id and password are required.',
      });
    }
    try {
      res.json(await telegram.submit2fa({ registrationId: String(registrationId), password: String(password) }));
    } catch (err) {
      const { status, body } = toErrorPayload(err);
      res.status(status).json(body);
    }
  });

  const mcpTransports = new Map();

  const requireMcpAuth = (req, res, next) => {
    if (!mcpToken || safeEqual(bearer(req), mcpToken)) return next();
    res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized' }, id: null });
  };

  function buildMcpServer() {
    const server = new McpServer({ name: 'telegram-registration', version: '1.0.0' });

    server.registerTool(
      'start_telegram_registration',
      {
        title: 'Start Telegram registration',
        description:
          'Sends a Telegram login/sign-up code to the purchased phone number. Returns a registration_id used to submit the OTP.',
        inputSchema: {
          phone: z.string().describe('Phone number in E.164 format, for example +15551234567'),
          first_name: z.string().describe('First name for a new Telegram account'),
          last_name: z.string().describe('Last name for a new Telegram account'),
          username: z.string().optional().describe('Preferred public username; the service retries with suffixes if taken'),
        },
      },
      async ({ phone, first_name: firstName, last_name: lastName, username }) => {
        try {
          return toolResult(await telegram.start({ phone, firstName, lastName, username: username || '' }));
        } catch (err) {
          return toolError(err);
        }
      },
    );

    server.registerTool(
      'complete_telegram_registration',
      {
        title: 'Complete Telegram registration',
        description:
          'Submits the OTP received from HeroSMS. Creates the account when the number is unoccupied, sets the username, and returns a Telethon-compatible string session.',
        inputSchema: {
          registration_id: z.string(),
          code: z.string().describe('OTP received on the HeroSMS number'),
        },
      },
      async ({ registration_id: registrationId, code }) => {
        try {
          return toolResult(await telegram.complete({ registrationId, code }));
        } catch (err) {
          return toolError(err);
        }
      },
    );

    server.registerTool(
      'submit_telegram_2fa',
      {
        title: 'Submit Telegram 2FA password',
        description: 'Completes registration when Telegram asks for the account two-factor password.',
        inputSchema: {
          registration_id: z.string(),
          password: z.string(),
        },
      },
      async ({ registration_id: registrationId, password }) => {
        try {
          return toolResult(await telegram.submit2fa({ registrationId, password }));
        } catch (err) {
          return toolError(err);
        }
      },
    );

    server.registerTool(
      'telegram_registration_health',
      {
        title: 'Telegram registration health',
        description: 'Returns service mode and readiness.',
        inputSchema: {},
      },
      async () => toolResult({ ok: true, mode: telegram.mode }),
    );

    return server;
  }

  app.post('/mcp', requireMcpAuth, async (req, res) => {
    try {
      const sessionId = req.headers['mcp-session-id'];
      let transport = sessionId ? mcpTransports.get(sessionId) : undefined;

      if (!transport) {
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: randomUUID,
          onsessioninitialized: (id) => mcpTransports.set(id, transport),
        });
        transport.onclose = () => {
          if (transport.sessionId) mcpTransports.delete(transport.sessionId);
        };
        const server = buildMcpServer();
        await server.connect(transport);
      }

      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal MCP error' },
          id: null,
        });
      }
    }
  });

  app.get('/mcp', requireMcpAuth, async (req, res) => {
    const transport = mcpTransports.get(req.headers['mcp-session-id']);
    if (!transport) {
      return res.status(400).send('Invalid or missing MCP session');
    }
    await transport.handleRequest(req, res);
  });

  app.delete('/mcp', requireMcpAuth, async (req, res) => {
    const transport = mcpTransports.get(req.headers['mcp-session-id']);
    if (!transport) {
      return res.status(400).send('Invalid or missing MCP session');
    }
    await transport.handleRequest(req, res);
  });

  app.use((err, _req, res, _next) => {
    if (err instanceof SyntaxError) {
      return res.status(400).json({ success: false, error: 'invalid_json', detail: 'Request body is not valid JSON.' });
    }
    const { status, body } = toErrorPayload(err instanceof ServiceError ? err : err);
    res.status(status).json(body);
  });

  return app;
}

export async function startServer(env = process.env) {
  const mode = env.TELEGRAM_MODE || 'live';
  const telegram =
    mode === 'mock'
      ? createMockTelegram({ code: env.MOCK_TELEGRAM_CODE || '12345' })
      : (await import('./telegram-live.js')).createLiveTelegram({
          apiId: env.TELEGRAM_API_ID,
          apiHash: env.TELEGRAM_API_HASH,
        });

  const app = createApp({
    telegram,
    registrationToken: env.REGISTRATION_AUTH_TOKEN || '',
    mcpToken: env.MCP_AUTH_TOKEN || '',
  });

  const port = Number(env.PORT || 8787);
  const host = env.HOST || '127.0.0.1';
  const server = app.listen(port, host, () => {
    console.log(JSON.stringify({ level: 'info', msg: 'registration service listening', host, port, mode }));
  });

  const shutdown = async () => {
    server.close();
    await telegram.close();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return { app, server, telegram };
}
