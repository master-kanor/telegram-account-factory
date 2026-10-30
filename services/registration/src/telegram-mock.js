import { randomUUID } from 'node:crypto';
import { ServiceError } from './errors.js';

const MOCK_CODE = '12345';

export function createMockTelegram({ code = MOCK_CODE } = {}) {
  const states = new Map();

  async function start({ phone, firstName, lastName, username, usernameCandidates = [] }) {
    if (!/^\+[1-9]\d{6,14}$/.test(String(phone || ''))) {
      throw new ServiceError(400, 'invalid_phone', 'Phone must be in E.164 format, for example +15551234567.');
    }
    const registrationId = `reg_${randomUUID()}`;
    states.set(registrationId, { phone, firstName, lastName, username, usernameCandidates, createdAt: Date.now() });
    return { registrationId, phone, codeType: 'sms', expiresInSeconds: 600, mock: true };
  }

  async function complete({ registrationId, code: submitted }) {
    const state = states.get(registrationId);
    if (!state) {
      throw new ServiceError(404, 'registration_not_found', 'Registration not found or expired.');
    }
    if (String(submitted) !== code) {
      throw new ServiceError(400, 'PHONE_CODE_INVALID', 'The Telegram code is invalid or expired.');
    }
    states.delete(registrationId);
    const chosen = state.username || `user_${Math.floor(Math.random() * 1e8)}`;
    return {
      success: true,
      sessionString: `mock-string-session:${randomUUID()}`,
      telethonSession: `mock-telethon-session:${randomUUID()}`,
      hexSession: { dcId: 2, authKey: '00'.repeat(256) },
      user: {
        id: String(Math.floor(1e9 + Math.random() * 8e9)),
        username: chosen,
        first_name: state.firstName,
        last_name: state.lastName,
        phone: state.phone,
        premium: false,
      },
      usernameSet: true,
      username: chosen,
      isNewAccount: true,
      mock: true,
    };
  }

  async function submit2fa() {
    throw new ServiceError(400, '2fa_not_supported_in_mock', 'Mock mode does not support two-factor authentication.');
  }

  async function close() {
    states.clear();
  }

  return { mode: 'mock', start, complete, submit2fa, close };
}
