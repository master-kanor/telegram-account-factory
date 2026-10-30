import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { ServiceError, telegramErrorCode } from './errors.js';
import { toHexSession, toTelethonSession } from './session.js';

const require = createRequire(import.meta.url);
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { computeCheck } = require('telegram/Password');

const SESSION_TTL_MS = 10 * 60 * 1000;
const USERNAME_ERRORS = /USERNAME_(OCCUPIED|INVALID|PURCHASE_AVAILABLE|NOT_MODIFIED)/;

function normalizeProxy(proxy) {
  if (!proxy) return undefined;
  if (typeof proxy === 'string') {
    const [ip, port, username, password] = proxy.split(':');
    return { ip, port: Number(port), socksType: 5, ...(username ? { username, password } : {}) };
  }
  return {
    ip: proxy.ip || proxy.host,
    port: Number(proxy.port),
    socksType: proxy.socksType || proxy.version || 5,
    ...(proxy.username ? { username: proxy.username, password: proxy.password || '' } : {}),
  };
}

function serializeUser(me) {
  return {
    id: String(me?.id ?? ''),
    username: me?.username || null,
    first_name: me?.firstName || null,
    last_name: me?.lastName || null,
    phone: me?.phone ? `+${me.phone}` : null,
    premium: Boolean(me?.premium),
  };
}

function usernameCandidates(desired, extra = []) {
  const clean = (value) =>
    String(value || '')
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, '')
      .replace(/^[^a-z]+/, '')
      .slice(0, 32);
  const base = clean(desired);
  const list = [base, ...extra.map(clean)].filter((value) => value.length >= 5);
  for (let i = 0; i < 4; i += 1) {
    list.push(`${base.slice(0, 26)}${Math.floor(1000 + Math.random() * 9000)}`.slice(0, 32));
  }
  return [...new Set(list)];
}

async function applyUsername(client, desired, extraCandidates) {
  if (!desired) return { set: false, username: null };
  for (const username of usernameCandidates(desired, extraCandidates)) {
    try {
      await client.invoke(new Api.account.UpdateUsername({ username }));
      return { set: true, username };
    } catch (err) {
      if (USERNAME_ERRORS.test(telegramErrorCode(err))) continue;
      throw err;
    }
  }
  return { set: false, username: null, reason: 'all_username_candidates_taken' };
}

export function createLiveTelegram({ apiId, apiHash }) {
  if (!apiId || !apiHash) {
    throw new Error('TELEGRAM_API_ID and TELEGRAM_API_HASH are required in live mode');
  }
  const states = new Map();

  const cleanup = setInterval(() => {
    const cutoff = Date.now() - SESSION_TTL_MS;
    for (const [id, state] of states) {
      if (state.createdAt < cutoff) {
        state.client.disconnect().catch(() => {});
        states.delete(id);
      }
    }
  }, 60_000);
  cleanup.unref();

  async function start({ phone, firstName, lastName, username, usernameCandidates: candidates = [], proxy }) {
    const client = new TelegramClient(new StringSession(''), Number(apiId), apiHash, {
      connectionRetries: 3,
      useWSS: false,
      ...(proxy ? { proxy: normalizeProxy(proxy) } : {}),
    });
    await client.connect();

    let sent;
    try {
      sent = await client.sendCode({ apiId: Number(apiId), apiHash }, phone);
    } catch (err) {
      await client.disconnect().catch(() => {});
      throw new ServiceError(502, telegramErrorCode(err), `Telegram refused to send a code: ${err.message}`);
    }

    const registrationId = `reg_${randomUUID()}`;
    states.set(registrationId, {
      client,
      phone,
      phoneCodeHash: sent.phoneCodeHash,
      firstName,
      lastName,
      username,
      candidates,
      createdAt: Date.now(),
      isNew: false,
    });

    return {
      registrationId,
      phone,
      codeType: sent.isCodeViaApp ? 'app' : 'sms',
      expiresInSeconds: Math.floor(SESSION_TTL_MS / 1000),
    };
  }

  async function finish(client, state) {
    const usernameResult = await applyUsername(client, state.username, state.candidates);
    const me = await client.getMe();
    const session = client.session;
    const connection = {
      dcId: session.dcId,
      serverAddress: session.serverAddress,
      port: session.port,
      authKey: session.authKey ? session.authKey.getKey() : null,
    };
    return {
      success: true,
      sessionString: client.session.save(),
      telethonSession: toTelethonSession(connection),
      hexSession: toHexSession(connection),
      user: serializeUser(me),
      usernameSet: usernameResult.set,
      username: usernameResult.username || me?.username || null,
      isNewAccount: state.isNew,
    };
  }

  async function complete({ registrationId, code }) {
    const state = states.get(registrationId);
    if (!state) {
      throw new ServiceError(404, 'registration_not_found', 'Registration not found or expired. Start a new registration.');
    }
    if (!/^\d{4,8}$/.test(String(code || ''))) {
      throw new ServiceError(400, 'invalid_code', 'Code must contain 4 to 8 digits.');
    }
    try {
      try {
        await state.client.invoke(
          new Api.auth.SignIn({
            phoneNumber: state.phone,
            phoneCodeHash: state.phoneCodeHash,
            phoneCode: String(code),
          }),
        );
      } catch (err) {
        const codeText = telegramErrorCode(err);
        if (codeText.includes('SESSION_PASSWORD_NEEDED')) {
          return { success: false, needs2fa: true, registrationId };
        }
        if (codeText.includes('PHONE_NUMBER_UNOCCUPIED')) {
          await state.client.invoke(
            new Api.auth.SignUp({
              phoneNumber: state.phone,
              phoneCodeHash: state.phoneCodeHash,
              phoneCode: String(code),
              firstName: state.firstName,
              lastName: state.lastName,
            }),
          );
          state.isNew = true;
        } else {
          throw err;
        }
      }

      if (state.isNew) await new Promise((resolve) => setTimeout(resolve, 1000));
      const result = await finish(state.client, state);
      states.delete(registrationId);
      await state.client.disconnect().catch(() => {});
      return result;
    } catch (err) {
      const codeText = telegramErrorCode(err);
      if (/PHONE_CODE_(INVALID|EXPIRED)/.test(codeText)) {
        throw new ServiceError(400, codeText, 'The Telegram code is invalid or expired.');
      }
      throw new ServiceError(502, codeText, `Telegram registration failed: ${err.message}`);
    }
  }

  async function submit2fa({ registrationId, password }) {
    const state = states.get(registrationId);
    if (!state) {
      throw new ServiceError(404, 'registration_not_found', 'Registration not found or expired.');
    }
    try {
      const passwordInfo = await state.client.invoke(new Api.account.GetPassword());
      const passwordCheck = await computeCheck(passwordInfo, password);
      await state.client.invoke(new Api.auth.CheckPassword({ password: passwordCheck }));
      const result = await finish(state.client, state);
      states.delete(registrationId);
      await state.client.disconnect().catch(() => {});
      return result;
    } catch (err) {
      throw new ServiceError(400, telegramErrorCode(err), `Two-factor authentication failed: ${err.message}`);
    }
  }

  async function close() {
    clearInterval(cleanup);
    await Promise.all([...states.values()].map((state) => state.client.disconnect().catch(() => {})));
    states.clear();
  }

  return { mode: 'live', start, complete, submit2fa, close };
}
