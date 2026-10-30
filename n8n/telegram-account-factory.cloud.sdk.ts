import { workflow, node, trigger, sticky, ifElse, expr } from '@n8n/workflow-sdk';

const configCode = `
const vars = typeof $vars === 'undefined' ? {} : $vars;
const read = (name, fallback) => {
  const value = vars[name];
  return value === undefined || value === null || value === '' ? fallback : value;
};
const trimSlash = (value) => {
  let text = String(value);
  while (text.endsWith('/')) text = text.slice(0, -1);
  return text;
};

const required = [
  'HEROSMS_API_KEY',
  'REGISTRATION_SERVICE_URL',
  'REGISTRATION_AUTH_TOKEN',
  'OPEN_TELESET_API_KEY',
  'AIRTABLE_TOKEN',
  'AIRTABLE_BASE_ID'
];
const missing = required.filter((name) => !read(name, ''));
if (missing.length) {
  throw new Error('Missing n8n variables: ' + missing.join(', ') + '. Add them in Settings > Variables, then run again.');
}

// The Automation Webhook feeds overrides through the token guard; manual and
// scheduled runs hand Config an empty item.
const incoming = (() => {
  try {
    const item = $input.first();
    return item && item.json ? item.json : {};
  } catch (error) {
    return {};
  }
})();
const hasValue = (value) => value !== undefined && value !== null && value !== '';
const overridePrice = hasValue(incoming.max_price) ? Number(incoming.max_price) : NaN;
const overrideAttempts = hasValue(incoming.otp_attempts) ? Number(incoming.otp_attempts) : NaN;

return [{
  json: {
    service: 'tg',
    maxPrice: Number.isFinite(overridePrice) ? overridePrice : Number(read('HEROSMS_MAX_PRICE', '0.5')),
    maxOtpAttempts: Number.isFinite(overrideAttempts) ? Math.floor(overrideAttempts) : Number(read('MAX_OTP_ATTEMPTS', '36')),
    otpPollSeconds: Number(read('OTP_POLL_SECONDS', '10')),
    heroSmsBaseUrl: trimSlash(read('HEROSMS_BASE_URL', 'https://hero-sms.com/api/v1')),
    registrationServiceUrl: trimSlash(read('REGISTRATION_SERVICE_URL', '')),
    openTelesetBaseUrl: trimSlash(read('OPEN_TELESET_BASE_URL', 'https://open-teleset.site')),
    airtableBaseUrl: trimSlash(read('AIRTABLE_BASE_URL', 'https://api.airtable.com/v0')),
    airtableBaseId: read('AIRTABLE_BASE_ID', ''),
    airtableAccountsTable: read('AIRTABLE_ACCOUNTS_TABLE', 'Accounts'),
    airtableFailuresTable: read('AIRTABLE_FAILURES_TABLE', 'Failures'),
    triggerSource: incoming.source || 'manual-or-schedule',
    runId: incoming.run_id || null,
    requestedBy: incoming.requested_by || null,
    runStartedAt: new Date().toISOString()
  }
}];
`;

const tokenGuardCode = `
const expected = (() => {
  const fromVars = typeof $vars === 'undefined' || !$vars ? '' : ($vars.AUTOMATION_WEBHOOK_TOKEN || '');
  const fromEnv = typeof $env === 'undefined' ? '' : ($env.AUTOMATION_WEBHOOK_TOKEN || '');
  return String(fromVars || fromEnv || '');
})();

if (!expected) {
  throw new Error('AUTOMATION_WEBHOOK_TOKEN is not set. Add it in Settings > Variables, then retry.');
}

const incoming = $input.first().json || {};
const headers = incoming.headers || {};
const provided = String(headers['x-automation-token'] || headers['X-Automation-Token'] || '');
if (!provided || provided !== expected) {
  throw new Error('Rejected: invalid or missing x-automation-token header. No number was purchased.');
}

const body = incoming.body || {};
const hasValue = (value) => value !== undefined && value !== null && value !== '';
const result = {
  source: String(body.source || 'n8n-webhook'),
  run_id: body.run_id ? String(body.run_id) : null,
  requested_by: body.requested_by ? String(body.requested_by) : null
};

if (hasValue(body.max_price)) {
  const maxPrice = Number(body.max_price);
  if (!Number.isFinite(maxPrice) || maxPrice < 0.02 || maxPrice > 5) {
    throw new Error('Rejected: max_price must be a number between 0.02 and 5 USD.');
  }
  result.max_price = maxPrice;
}

if (hasValue(body.otp_attempts)) {
  const otpAttempts = Number(body.otp_attempts);
  if (!Number.isFinite(otpAttempts) || otpAttempts < 1 || otpAttempts > 120) {
    throw new Error('Rejected: otp_attempts must be between 1 and 120.');
  }
  result.otp_attempts = Math.floor(otpAttempts);
}

return [{ json: result }];
`;

const pickOfferCode = `
const config = $('Config').first().json;
const payload = $input.first().json || {};
const service = payload && payload.data && payload.data[config.service] ? payload.data[config.service] : {};

const offers = Object.entries(service)
  .map(([countryId, offer]) => {
    const price = Number(offer && offer.prices ? (offer.prices.default !== undefined ? offer.prices.default : offer.prices.retail) : NaN);
    const min = Number(offer && offer.prices ? offer.prices.min : NaN);
    const total = Number(offer && offer.counts ? offer.counts.total : 0);
    return { countryId: Number(countryId), price, min, total };
  })
  .filter((offer) => Number.isFinite(offer.price) && offer.price > 0 && offer.total > 0 && offer.price <= config.maxPrice)
  .sort((a, b) => a.price - b.price || b.total - a.total);

if (!offers.length) {
  const cheapest = Object.entries(service)
    .map(([countryId, offer]) => ({
      countryId: Number(countryId),
      price: Number(offer && offer.prices ? (offer.prices.default !== undefined ? offer.prices.default : offer.prices.retail) : NaN),
      total: Number(offer && offer.counts ? offer.counts.total : 0)
    }))
    .filter((offer) => Number.isFinite(offer.price) && offer.total > 0)
    .sort((a, b) => a.price - b.price)[0];
  throw new Error('No Telegram offer at or below ' + config.maxPrice + ' USD' + (cheapest ? '; cheapest available is ' + cheapest.price + ' USD in country ' + cheapest.countryId : ''));
}

return [{ json: { ...config, offer: offers[0] } }];
`;

const normalizePurchaseCode = `
const config = $('Config').first().json;
const response = $input.first().json || {};
const activation = response && Array.isArray(response.data) ? response.data[0] : null;
if (!activation) throw new Error('HeroSMS did not return an activation');

const rawPhone = String(activation.phone || '');
const phone = rawPhone.startsWith('+') ? rawPhone : '+' + rawPhone;

return [{
  json: {
    ...config,
    activation,
    phone_e164: phone,
    attempt: 0,
    otp: null
  }
}];
`;

const identityCode = `
const firstNames = [
  'Aiden', 'Amara', 'Anika', 'Aria', 'Caleb', 'Camille', 'Chloe', 'Daniel', 'Daria', 'Elena',
  'Elias', 'Emma', 'Ethan', 'Farah', 'Gabriel', 'Hana', 'Harper', 'Iris', 'Isaac', 'Jade',
  'Jonas', 'Julia', 'Kai', 'Kira', 'Layla', 'Leo', 'Lina', 'Lucas', 'Maya', 'Mila',
  'Nadia', 'Noah', 'Nora', 'Omar', 'Owen', 'Priya', 'Ravi', 'Rosa', 'Ryan', 'Sara',
  'Selim', 'Sofia', 'Tariq', 'Theo', 'Uma', 'Victor', 'Willow', 'Yara', 'Zane', 'Zoe'
];
const lastNames = [
  'Adams', 'Ali', 'Andersen', 'Bakker', 'Bello', 'Bennett', 'Carter', 'Chen', 'Costa', 'Diaz',
  'Dubois', 'Evans', 'Fischer', 'Garcia', 'Haddad', 'Hansen', 'Ivanov', 'Jensen', 'Kim', 'Kumar',
  'Larsen', 'Lee', 'Martins', 'Meyer', 'Moreau', 'Nakamura', 'Novak', 'Okafor', 'Patel', 'Rossi',
  'Sato', 'Silva', 'Singh', 'Sokolov', 'Tanaka', 'Torres', 'Varga', 'Walsh', 'Weber', 'Yilmaz'
];

const pick = (list) => list[Math.floor(Math.random() * list.length)];
const firstName = pick(firstNames);
const lastName = pick(lastNames);

const base = (firstName + lastName)
  .toLowerCase()
  .replace(/[^a-z0-9]/g, '')
  .slice(0, 18);
const suffix = String(Math.floor(1000 + Math.random() * 9000));
const username = (base + suffix).slice(0, 32);
const candidates = [
  username,
  (base.slice(0, 14) + 'tg' + suffix).slice(0, 32),
  (base.slice(0, 10) + String(Math.floor(10000 + Math.random() * 89999))).slice(0, 32)
];

return [{
  json: {
    ...$input.first().json,
    first_name: firstName,
    last_name: lastName,
    username,
    username_candidates: [...new Set(candidates)]
  }
}];
`;

const prepareOtpCode = `
const base = $('Generate Identity').first().json;
const started = $input.first().json || {};
if (!started.registrationId) throw new Error('Registration service did not return a registration_id');

return [{
  json: {
    ...base,
    registration_id: started.registrationId,
    code_type: started.codeType || 'sms',
    attempt: 0,
    otp: null
  }
}];
`;

const checkOtpCode = `
const config = $('Config').first().json;
const previous = $('Wait for OTP').first().json;
const response = $input.first().json || {};
const sms = response && response.data ? response.data : null;
const otp = sms && sms.smsCode ? String(sms.smsCode) : null;
const attempt = Number(previous.attempt || 0) + 1;
const timeout = !otp && attempt >= config.maxOtpAttempts;

return [{
  json: {
    ...previous,
    otp,
    otp_text: sms && sms.smsText ? sms.smsText : '',
    attempt,
    otp_attempt: attempt,
    otp_timeout: timeout
  }
}];
`;

const buildAccountCode = `
const config = $('Config').first().json;
const activation = $('Normalize Purchase').first().json.activation;
const identity = $('Generate Identity').first().json;
const registration = $('Telegram Complete').first().json;
const importResponse = $input.first().json || {};
const importFailed = Boolean(importResponse.error) || importResponse.success === false || importResponse.ok === false;
const imported = !importFailed;

function errorMessage(value) {
  if (!value) return '';
  const err = value.error ? value.error : value;
  const body = err.response && err.response.body ? err.response.body : null;
  const text = body && (body.detail || body.error) ? (body.detail || body.error) : (err.message || err.description || err.detail);
  return String(text || JSON.stringify(err)).slice(0, 900);
}

const fields = {
  'Phone': identity.phone_e164,
  'Telegram ID': String(registration.user && registration.user.id ? registration.user.id : ''),
  'First Name': (registration.user && registration.user.first_name) || identity.first_name,
  'Last Name': (registration.user && registration.user.last_name) || identity.last_name,
  'Username': registration.username ? '@' + registration.username : '',
  'Status': imported ? 'active' : 'registered_needs_import',
  'Open-Teleset Imported': imported,
  'Is New Account': Boolean(registration.isNewAccount),
  'Session Length': registration.sessionString ? registration.sessionString.length : 0,
  'Activation ID': activation.id,
  'Country ID': activation.country,
  'Cost': activation.price,
  'Created At': new Date().toISOString(),
  'Source': 'herosms'
};

if (!imported) fields['Import Error'] = errorMessage(importResponse);

return [{ json: { fields } }];
`;

const startFailureCode = `
function safeRef(name) {
  try {
    return $(name).first().json;
  } catch (error) {
    return null;
  }
}

function errorMessage(value) {
  if (!value) return 'Unknown error';
  const err = value.error ? value.error : value;
  const body = err.response && err.response.body ? err.response.body : null;
  const text = body && (body.detail || body.error) ? (body.detail || body.error) : (err.message || err.description || err.detail || (typeof err === 'string' ? err : JSON.stringify(err)));
  return String(text).slice(0, 900);
}

const current = $input.first().json || {};
const activationWrapper = safeRef('Normalize Purchase');
const activation = activationWrapper ? activationWrapper.activation : null;
const identity = safeRef('Generate Identity');
const stage = 'start_failed';
const message = errorMessage(current);

const fields = {
  'Stage': stage,
  'Error': message,
  'Created At': new Date().toISOString(),
  'Source': 'herosms'
};

if (identity && identity.phone_e164) fields['Phone'] = identity.phone_e164;
if (activation && activation.id !== undefined) fields['Activation ID'] = activation.id;
if (activation && activation.price !== undefined) fields['Cost'] = activation.price;

return [{ json: { fields } }];
`;

const timeoutFailureCode = `
function safeRef(name) {
  try {
    return $(name).first().json;
  } catch (error) {
    return null;
  }
}

function errorMessage(value) {
  if (!value) return 'Unknown error';
  const err = value.error ? value.error : value;
  const body = err.response && err.response.body ? err.response.body : null;
  const text = body && (body.detail || body.error) ? (body.detail || body.error) : (err.message || err.description || err.detail || (typeof err === 'string' ? err : JSON.stringify(err)));
  return String(text).slice(0, 900);
}

const current = $input.first().json || {};
const activationWrapper = safeRef('Normalize Purchase');
const activation = activationWrapper ? activationWrapper.activation : null;
const identity = safeRef('Generate Identity');
const stage = 'otp_timeout';
const message = 'No OTP received after ' + $('Config').first().json.maxOtpAttempts + ' attempts';

const fields = {
  'Stage': stage,
  'Error': message,
  'Created At': new Date().toISOString(),
  'Source': 'herosms'
};

if (identity && identity.phone_e164) fields['Phone'] = identity.phone_e164;
if (activation && activation.id !== undefined) fields['Activation ID'] = activation.id;
if (activation && activation.price !== undefined) fields['Cost'] = activation.price;

return [{ json: { fields } }];
`;

const completeFailureCode = `
function safeRef(name) {
  try {
    return $(name).first().json;
  } catch (error) {
    return null;
  }
}

function errorMessage(value) {
  if (!value) return 'Unknown error';
  const err = value.error ? value.error : value;
  const body = err.response && err.response.body ? err.response.body : null;
  const text = body && (body.detail || body.error) ? (body.detail || body.error) : (err.message || err.description || err.detail || (typeof err === 'string' ? err : JSON.stringify(err)));
  return String(text).slice(0, 900);
}

const current = $input.first().json || {};
const activationWrapper = safeRef('Normalize Purchase');
const activation = activationWrapper ? activationWrapper.activation : null;
const identity = safeRef('Generate Identity');
const stage = current.needs2fa ? '2fa_required' : 'complete_failed';
const message = current.needs2fa ? 'Telegram requested a two-factor password; the activation was cancelled' : errorMessage(current);

const fields = {
  'Stage': stage,
  'Error': message,
  'Created At': new Date().toISOString(),
  'Source': 'herosms'
};

if (identity && identity.phone_e164) fields['Phone'] = identity.phone_e164;
if (activation && activation.id !== undefined) fields['Activation ID'] = activation.id;
if (activation && activation.price !== undefined) fields['Cost'] = activation.price;

return [{ json: { fields } }];
`;

const buyFailureCode = `
function errorMessage(value) {
  if (!value) return 'Unknown error';
  const err = value.error ? value.error : value;
  const body = err.response && err.response.body ? err.response.body : null;
  const text = body && (body.detail || body.error) ? (body.detail || body.error) : (err.message || err.description || err.detail || (typeof err === 'string' ? err : JSON.stringify(err)));
  return String(text).slice(0, 900);
}
return [{
  json: {
    fields: {
      'Stage': 'buy_failed',
      'Error': errorMessage($input.first().json),
      'Created At': new Date().toISOString(),
      'Source': 'herosms'
    }
  }
}];
`;

const noOfferCode = `
function errorMessage(value) {
  if (!value) return 'Unknown error';
  const err = value.error ? value.error : value;
  return String(err.message || err.description || err.detail || (typeof err === 'string' ? err : JSON.stringify(err))).slice(0, 900);
}
return [{
  json: {
    fields: {
      'Stage': 'no_offer',
      'Error': errorMessage($input.first().json),
      'Created At': new Date().toISOString(),
      'Source': 'herosms'
    }
  }
}];
`;

const manualTrigger = trigger({
  type: 'n8n-nodes-base.manualTrigger',
  version: 1,
  config: { name: 'Manual Trigger', position: [-920, 0] },
  output: [{}],
});

const scheduleTrigger = trigger({
  type: 'n8n-nodes-base.scheduleTrigger',
  version: 1.2,
  config: {
    name: 'Schedule Trigger',
    position: [-920, 180],
    parameters: { rule: { interval: [{ field: 'hours', hoursInterval: 6 }] } },
  },
  output: [{}],
});

const webhookTrigger = trigger({
  type: 'n8n-nodes-base.webhook',
  version: 2,
  config: {
    name: 'Automation Webhook',
    position: [-1140, 360],
    parameters: {
      httpMethod: 'POST',
      path: 'telegram-account-factory',
      responseMode: 'onReceived',
      authentication: 'none',
      options: {},
    },
  },
  output: [{ headers: { 'x-automation-token': 'shared-secret' }, body: {} }],
});

const tokenGuard = node({
  type: 'n8n-nodes-base.code',
  version: 2,
  config: {
    name: 'Automation Token Guard',
    position: [-920, 360],
    parameters: { jsCode: tokenGuardCode },
  },
  output: [{ source: 'open-teleset', run_id: 'run_example' }],
});

const configNode = node({
  type: 'n8n-nodes-base.code',
  version: 2,
  config: { name: 'Config', position: [-700, 90], parameters: { jsCode: configCode } },
  output: [{ service: 'tg', maxPrice: 0.5, maxOtpAttempts: 36 }],
});

const heroOffers = node({
  type: 'n8n-nodes-base.httpRequest',
  version: 4.2,
  config: {
    name: 'HeroSMS Offers',
    position: [-480, 90],
    retryOnFail: true,
    maxTries: 2,
    waitBetweenTries: 2000,
    parameters: {
      method: 'GET',
      url: expr("{{ $('Config').first().json.heroSmsBaseUrl + '/activations/offers/sms?services=tg' }}"),
      sendHeaders: true,
      headerParameters: {
        parameters: [
          { name: 'Authorization', value: expr('ApiKey {{ $vars.HEROSMS_API_KEY }}') },
          { name: 'Accept', value: 'application/json' },
        ],
      },
      options: { timeout: 30000, response: { response: { neverError: false } } },
    },
  },
  output: [{ data: { tg: {} } }],
});

const pickOffer = node({
  type: 'n8n-nodes-base.code',
  version: 2,
  config: {
    name: 'Pick Cheapest Offer',
    position: [-260, 90],
    onError: 'continueErrorOutput',
    parameters: { jsCode: pickOfferCode },
  },
  output: [{ offer: { countryId: 0, price: 0.1 } }],
});

const buyNumber = node({
  type: 'n8n-nodes-base.httpRequest',
  version: 4.2,
  config: {
    name: 'HeroSMS Buy',
    position: [-40, 90],
    onError: 'continueErrorOutput',
    parameters: {
      method: 'POST',
      url: expr("{{ $('Config').first().json.heroSmsBaseUrl + '/activations' }}"),
      sendHeaders: true,
      headerParameters: {
        parameters: [
          { name: 'Authorization', value: expr('ApiKey {{ $vars.HEROSMS_API_KEY }}') },
          { name: 'Content-Type', value: 'application/json' },
          { name: 'Accept', value: 'application/json' },
        ],
      },
      sendBody: true,
      specifyBody: 'json',
      jsonBody: expr('{{ JSON.stringify({ service: $json.service, country: $json.offer.countryId, amount: 1, maxPrice: $json.offer.price, verificationType: "sms" }) }}'),
      options: { timeout: 60000, response: { response: { neverError: false } } },
    },
  },
  output: [{ data: [{ id: 1, phone: '15551234567', price: 0.1 }] }],
});

const normalizePurchase = node({
  type: 'n8n-nodes-base.code',
  version: 2,
  config: {
    name: 'Normalize Purchase',
    position: [180, 90],
    onError: 'continueErrorOutput',
    parameters: { jsCode: normalizePurchaseCode },
  },
  output: [{ phone_e164: '+15551234567', activation: { id: 1 } }],
});

const generateIdentity = node({
  type: 'n8n-nodes-base.code',
  version: 2,
  config: { name: 'Generate Identity', position: [400, 90], parameters: { jsCode: identityCode } },
  output: [{ first_name: 'Aiden', last_name: 'Adams', username: 'aidenadams1234' }],
});

const telegramStart = node({
  type: 'n8n-nodes-base.httpRequest',
  version: 4.2,
  config: {
    name: 'Telegram Start',
    position: [620, 90],
    onError: 'continueErrorOutput',
    parameters: {
      method: 'POST',
      url: expr("{{ $('Config').first().json.registrationServiceUrl + '/registrations/start' }}"),
      sendHeaders: true,
      headerParameters: {
        parameters: [
          { name: 'Authorization', value: expr('Bearer {{ $vars.REGISTRATION_AUTH_TOKEN }}') },
          { name: 'Content-Type', value: 'application/json' },
          { name: 'Accept', value: 'application/json' },
        ],
      },
      sendBody: true,
      specifyBody: 'json',
      jsonBody: expr('{{ JSON.stringify({ phone: $json.phone_e164, first_name: $json.first_name, last_name: $json.last_name, username: $json.username, username_candidates: $json.username_candidates }) }}'),
      options: { timeout: 130000, response: { response: { neverError: false } } },
    },
  },
  output: [{ registrationId: 'reg_1', codeType: 'sms' }],
});

const prepareOtpLoop = node({
  type: 'n8n-nodes-base.code',
  version: 2,
  config: {
    name: 'Prepare OTP Loop',
    position: [840, 90],
    onError: 'continueErrorOutput',
    parameters: { jsCode: prepareOtpCode },
  },
  output: [{ registration_id: 'reg_1', attempt: 0 }],
});

const waitForOtp = node({
  type: 'n8n-nodes-base.wait',
  version: 1.1,
  config: {
    name: 'Wait for OTP',
    position: [1060, 90],
    parameters: { amount: expr('{{ $json.otpPollSeconds }}'), unit: 'seconds' },
  },
  output: [{ registration_id: 'reg_1', attempt: 0 }],
});

const fetchOtp = node({
  type: 'n8n-nodes-base.httpRequest',
  version: 4.2,
  config: {
    name: 'HeroSMS OTP',
    position: [1280, 90],
    onError: 'continueRegularOutput',
    parameters: {
      method: 'GET',
      url: expr("{{ $('Config').first().json.heroSmsBaseUrl + '/activations/' + $json.activation.id + '/otp/last' }}"),
      sendHeaders: true,
      headerParameters: {
        parameters: [
          { name: 'Authorization', value: expr('ApiKey {{ $vars.HEROSMS_API_KEY }}') },
          { name: 'Accept', value: 'application/json' },
        ],
      },
      options: { timeout: 20000, response: { response: { neverError: false } } },
    },
  },
  output: [{ data: { smsCode: '12345' } }],
});

const checkOtp = node({
  type: 'n8n-nodes-base.code',
  version: 2,
  config: { name: 'Check OTP', position: [1500, 90], parameters: { jsCode: checkOtpCode } },
  output: [{ otp: '12345', otp_attempt: 1 }],
});

const otpReceived = ifElse({
  version: 2,
  config: {
    name: 'OTP Received?',
    position: [1720, 90],
    parameters: {
      conditions: {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 2 },
        conditions: [
          {
            id: 'otp-present',
            leftValue: expr('{{ $json.otp }}'),
            rightValue: '',
            operator: { type: 'string', operation: 'notEmpty', singleValue: true },
          },
        ],
        combinator: 'and',
      },
      options: {},
    },
  },
  output: [{}],
});

const attemptsLeft = ifElse({
  version: 2,
  config: {
    name: 'Attempts Left?',
    position: [1720, 300],
    parameters: {
      conditions: {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 2 },
        conditions: [
          {
            id: 'attempts-left',
            leftValue: expr('{{ $json.otp_attempt }}'),
            rightValue: expr('{{ $json.maxOtpAttempts }}'),
            operator: { type: 'number', operation: 'lt' },
          },
        ],
        combinator: 'and',
      },
      options: {},
    },
  },
  output: [{}],
});

const telegramComplete = node({
  type: 'n8n-nodes-base.httpRequest',
  version: 4.2,
  config: {
    name: 'Telegram Complete',
    position: [1940, 0],
    onError: 'continueErrorOutput',
    parameters: {
      method: 'POST',
      url: expr("{{ $('Config').first().json.registrationServiceUrl + '/registrations/complete' }}"),
      sendHeaders: true,
      headerParameters: {
        parameters: [
          { name: 'Authorization', value: expr('Bearer {{ $vars.REGISTRATION_AUTH_TOKEN }}') },
          { name: 'Content-Type', value: 'application/json' },
          { name: 'Accept', value: 'application/json' },
        ],
      },
      sendBody: true,
      specifyBody: 'json',
      jsonBody: expr('{{ JSON.stringify({ registration_id: $json.registration_id, code: $json.otp }) }}'),
      options: { timeout: 90000, response: { response: { neverError: false } } },
    },
  },
  output: [{ success: true, sessionString: 'session', user: { id: '1' } }],
});

const registrationSuccess = ifElse({
  version: 2,
  config: {
    name: 'Registration Success?',
    position: [2160, 0],
    parameters: {
      conditions: {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 2 },
        conditions: [
          {
            id: 'registration-success',
            leftValue: expr('{{ $json.success }}'),
            rightValue: true,
            operator: { type: 'boolean', operation: 'true', singleValue: true },
          },
        ],
        combinator: 'and',
      },
      options: {},
    },
  },
  output: [{}],
});

const finishActivation = node({
  type: 'n8n-nodes-base.httpRequest',
  version: 4.2,
  config: {
    name: 'HeroSMS Finish',
    position: [2380, 0],
    onError: 'continueRegularOutput',
    retryOnFail: true,
    maxTries: 2,
    waitBetweenTries: 2000,
    parameters: {
      method: 'POST',
      url: expr("{{ $('Config').first().json.heroSmsBaseUrl + '/activations/' + $('Normalize Purchase').first().json.activation.id + '/finish' }}"),
      sendHeaders: true,
      headerParameters: {
        parameters: [
          { name: 'Authorization', value: expr('ApiKey {{ $vars.HEROSMS_API_KEY }}') },
          { name: 'Content-Type', value: 'application/json' },
          { name: 'Accept', value: 'application/json' },
        ],
      },
      options: { timeout: 30000, response: { response: { neverError: false } } },
    },
  },
  output: [{ success: true }],
});

const openTelesetImport = node({
  type: 'n8n-nodes-base.httpRequest',
  version: 4.2,
  config: {
    name: 'Open-Teleset Import',
    position: [2600, 0],
    onError: 'continueErrorOutput',
    retryOnFail: true,
    maxTries: 2,
    waitBetweenTries: 3000,
    parameters: {
      method: 'POST',
      url: expr("{{ $('Config').first().json.openTelesetBaseUrl + '/api/accounts/add-session' }}"),
      sendHeaders: true,
      headerParameters: {
        parameters: [
          { name: 'Authorization', value: expr('Bearer {{ $vars.OPEN_TELESET_API_KEY }}') },
          { name: 'Content-Type', value: 'application/json' },
          { name: 'Accept', value: 'application/json' },
        ],
      },
      sendBody: true,
      specifyBody: 'json',
      jsonBody: expr("{{ JSON.stringify({ account_id: 'account_' + String($('Telegram Complete').first().json.user.id), session_string: $('Telegram Complete').first().json.telethonSession || $('Telegram Complete').first().json.sessionString, proxy_mode: 'default' }) }}"),
      options: { timeout: 60000, response: { response: { neverError: false } } },
    },
  },
  output: [{ success: true }],
});

const openTelesetHexImport = node({
  type: 'n8n-nodes-base.httpRequest',
  version: 4.2,
  config: {
    name: 'Open-Teleset Import (Hex)',
    position: [2600, 220],
    onError: 'continueRegularOutput',
    retryOnFail: true,
    maxTries: 2,
    waitBetweenTries: 3000,
    parameters: {
      method: 'POST',
      url: expr("{{ $('Config').first().json.openTelesetBaseUrl + '/api/accounts/add-hex-session' }}"),
      sendHeaders: true,
      headerParameters: {
        parameters: [
          { name: 'Authorization', value: expr('Bearer {{ $vars.OPEN_TELESET_API_KEY }}') },
          { name: 'Content-Type', value: 'application/json' },
          { name: 'Accept', value: 'application/json' },
        ],
      },
      sendBody: true,
      specifyBody: 'json',
      jsonBody: expr("{{ JSON.stringify({ account_id: 'account_' + String($('Telegram Complete').first().json.user.id), hex_key: $('Telegram Complete').first().json.hexSession.authKey, dc_id: $('Telegram Complete').first().json.hexSession.dcId, proxy_mode: 'default' }) }}"),
      options: { timeout: 60000, response: { response: { neverError: false } } },
    },
  },
  output: [{ success: true }],
});

const buildAccountRecord = node({
  type: 'n8n-nodes-base.code',
  version: 2,
  config: { name: 'Build Account Record', position: [2820, 0], parameters: { jsCode: buildAccountCode } },
  output: [{ fields: { Phone: '+15551234567' } }],
});

const saveAccount = node({
  type: 'n8n-nodes-base.httpRequest',
  version: 4.2,
  config: {
    name: 'Airtable Save Account',
    position: [3040, 0],
    retryOnFail: true,
    maxTries: 3,
    waitBetweenTries: 3000,
    parameters: {
      method: 'POST',
      url: expr("{{ $('Config').first().json.airtableBaseUrl + '/' + $('Config').first().json.airtableBaseId + '/' + encodeURIComponent($('Config').first().json.airtableAccountsTable) }}"),
      sendHeaders: true,
      headerParameters: {
        parameters: [
          { name: 'Authorization', value: expr('Bearer {{ $vars.AIRTABLE_TOKEN }}') },
          { name: 'Content-Type', value: 'application/json' },
          { name: 'Accept', value: 'application/json' },
        ],
      },
      sendBody: true,
      specifyBody: 'json',
      jsonBody: expr('{{ JSON.stringify({ fields: $json.fields, typecast: true }) }}'),
      options: { timeout: 30000, response: { response: { neverError: false } } },
    },
  },
  output: [{ id: 'rec1' }],
});

const done = node({
  type: 'n8n-nodes-base.noOp',
  version: 1,
  config: { name: 'Done', position: [3260, 0], parameters: {} },
  output: [{}],
});

const cancelActivation = node({
  type: 'n8n-nodes-base.httpRequest',
  version: 4.2,
  config: {
    name: 'Cancel Activation',
    position: [3040, 460],
    onError: 'continueRegularOutput',
    retryOnFail: true,
    maxTries: 2,
    waitBetweenTries: 2000,
    parameters: {
      method: 'DELETE',
      url: expr("{{ $('Config').first().json.heroSmsBaseUrl + '/activations/' + $('Normalize Purchase').first().json.activation.id }}"),
      sendHeaders: true,
      headerParameters: {
        parameters: [
          { name: 'Authorization', value: expr('ApiKey {{ $vars.HEROSMS_API_KEY }}') },
          { name: 'Accept', value: 'application/json' },
        ],
      },
      options: { timeout: 30000 },
    },
  },
  output: [{ success: true }],
});

const activationCancelled = node({
  type: 'n8n-nodes-base.noOp',
  version: 1,
  config: { name: 'Activation Cancelled', position: [3260, 460], parameters: {} },
  output: [{}],
});

const startFailure = node({
  type: 'n8n-nodes-base.code',
  version: 2,
  config: {
    name: 'Build Start Failure',
    position: [1060, 360],
    parameters: { jsCode: startFailureCode },
  },
  output: [{ fields: { Stage: 'start_failed' } }],
});

const timeoutFailure = node({
  type: 'n8n-nodes-base.code',
  version: 2,
  config: {
    name: 'Build Timeout Failure',
    position: [2160, 460],
    parameters: { jsCode: timeoutFailureCode },
  },
  output: [{ fields: { Stage: 'otp_timeout' } }],
});

const completeFailure = node({
  type: 'n8n-nodes-base.code',
  version: 2,
  config: {
    name: 'Build Complete Failure',
    position: [2600, 300],
    parameters: { jsCode: completeFailureCode },
  },
  output: [{ fields: { Stage: 'complete_failed' } }],
});

const buyFailure = node({
  type: 'n8n-nodes-base.code',
  version: 2,
  config: { name: 'Build Buy Failure', position: [180, 360], parameters: { jsCode: buyFailureCode } },
  output: [{ fields: { Stage: 'buy_failed' } }],
});

const noOfferFailure = node({
  type: 'n8n-nodes-base.code',
  version: 2,
  config: { name: 'Build No Offer Failure', position: [-40, 300], parameters: { jsCode: noOfferCode } },
  output: [{ fields: { Stage: 'no_offer' } }],
});

const saveFailure = node({
  type: 'n8n-nodes-base.httpRequest',
  version: 4.2,
  config: {
    name: 'Airtable Save Failure',
    position: [2820, 360],
    onError: 'continueRegularOutput',
    retryOnFail: true,
    maxTries: 2,
    waitBetweenTries: 2000,
    parameters: {
      method: 'POST',
      url: expr("{{ $('Config').first().json.airtableBaseUrl + '/' + $('Config').first().json.airtableBaseId + '/' + encodeURIComponent($('Config').first().json.airtableFailuresTable) }}"),
      sendHeaders: true,
      headerParameters: {
        parameters: [
          { name: 'Authorization', value: expr('Bearer {{ $vars.AIRTABLE_TOKEN }}') },
          { name: 'Content-Type', value: 'application/json' },
          { name: 'Accept', value: 'application/json' },
        ],
      },
      sendBody: true,
      specifyBody: 'json',
      jsonBody: expr('{{ JSON.stringify({ fields: $json.fields, typecast: true }) }}'),
      options: { timeout: 30000 },
    },
  },
  output: [{ id: 'rec2' }],
});

const saveActivationFailure = node({
  type: 'n8n-nodes-base.httpRequest',
  version: 4.2,
  config: {
    name: 'Airtable Save Activation Failure',
    position: [2820, 460],
    onError: 'continueRegularOutput',
    retryOnFail: true,
    maxTries: 2,
    waitBetweenTries: 2000,
    parameters: {
      method: 'POST',
      url: expr("{{ $('Config').first().json.airtableBaseUrl + '/' + $('Config').first().json.airtableBaseId + '/' + encodeURIComponent($('Config').first().json.airtableFailuresTable) }}"),
      sendHeaders: true,
      headerParameters: {
        parameters: [
          { name: 'Authorization', value: expr('Bearer {{ $vars.AIRTABLE_TOKEN }}') },
          { name: 'Content-Type', value: 'application/json' },
          { name: 'Accept', value: 'application/json' },
        ],
      },
      sendBody: true,
      specifyBody: 'json',
      jsonBody: expr('{{ JSON.stringify({ fields: $json.fields, typecast: true }) }}'),
      options: { timeout: 30000 },
    },
  },
  output: [{ id: 'rec3' }],
});

const failureLogged = node({
  type: 'n8n-nodes-base.noOp',
  version: 1,
  config: { name: 'Failure Logged', position: [3040, 360], parameters: {} },
  output: [{}],
});

const setupNote = sticky(
  `## Telegram account factory

Cheapest HeroSMS tg number -> GramJS sign-up -> open-teleset session import -> Airtable.

### n8n Variables (Settings > Variables)
- HEROSMS_API_KEY
- REGISTRATION_SERVICE_URL (public HTTPS URL of services/registration)
- REGISTRATION_AUTH_TOKEN
- OPEN_TELESET_API_KEY
- AIRTABLE_TOKEN, AIRTABLE_BASE_ID
- AIRTABLE_ACCOUNTS_TABLE (default Accounts), AIRTABLE_FAILURES_TABLE (default Failures)
- AUTOMATION_WEBHOOK_TOKEN (must match N8N_AUTOMATION_WEBHOOK_TOKEN in open-teleset)
- Optional: HEROSMS_MAX_PRICE (0.50), MAX_OTP_ATTEMPTS (36), OTP_POLL_SECONDS (10), HEROSMS_BASE_URL, OPEN_TELESET_BASE_URL

### Triggers
- Manual Trigger: run from the editor.
- Schedule Trigger: every 6 hours, one number per run.
- Automation Webhook: POST /webhook/telegram-account-factory, called by the open-teleset dashboard Automation tab with an x-automation-token header. Publish the workflow before using the production URL.

Telegram ToS: only register numbers you are authorized to use. The schedule fires every 6 hours and buys one number per run.`,
  [manualTrigger, configNode, heroOffers],
  { color: 4 },
);

const failureNote = sticky(
  `### Failure handling
- Start, OTP timeout, completion error and 2FA cancel the HeroSMS activation (refund path) and write to Failures.
- The Telegram account is still recorded if open-teleset import fails (status registered_needs_import).
- Session strings are never written to Airtable. Treat execution data as secret.`,
  [telegramComplete, saveFailure],
  { color: 3 },
);

export default workflow('telegram-account-factory', 'Telegram account factory (HeroSMS → open-teleset → Airtable)')
  .add(setupNote)
  .add(failureNote)
  .add(manualTrigger)
  .to(configNode)
  .to(heroOffers)
  .to(
    pickOffer
      .onError(noOfferFailure.to(saveFailure).to(failureLogged))
      .to(
        buyNumber
          .onError(buyFailure.to(saveFailure))
          .to(
            normalizePurchase
              .onError(buyFailure)
              .to(
                generateIdentity
                  .to(
                    telegramStart
                      .onError(startFailure.to(saveActivationFailure).to(cancelActivation).to(activationCancelled))
                      .to(
                        prepareOtpLoop
                          .onError(startFailure)
                          .to(
                            waitForOtp
                              .to(fetchOtp)
                              .to(checkOtp)
                              .to(
                                otpReceived
                                  .onTrue(
                                    telegramComplete
                                      .onError(completeFailure.to(saveActivationFailure))
                                      .to(
                                        registrationSuccess
                                          .onTrue(
                                            finishActivation
                                              .to(
                                                openTelesetImport
                                                  .onError(openTelesetHexImport.to(buildAccountRecord))
                                                  .to(buildAccountRecord),
                                              )
                                              .to(saveAccount)
                                              .to(done),
                                          )
                                          .onFalse(completeFailure),
                                      ),
                                  )
                                  .onFalse(attemptsLeft.onTrue(waitForOtp).onFalse(timeoutFailure)),
                              ),
                          ),
                      ),
                  ),
              ),
          ),
      ),
  )
  .add(scheduleTrigger)
  .to(configNode)
  .add(webhookTrigger)
  .to(tokenGuard)
  .to(configNode)
  .group(
    'open-teleset import',
    [finishActivation, openTelesetImport, openTelesetHexImport, buildAccountRecord, saveAccount, done],
    {
      description:
        'Imports the session into open-teleset (Telethon string first, hex-key fallback), then writes the account row to Airtable.',
    },
  )
  .group('Failure refund', [saveActivationFailure, cancelActivation, activationCancelled], {
    description: 'Writes the failure row, then cancels the HeroSMS activation so the number is refunded.',
  })
  .group('Failure log', [saveFailure, failureLogged], {
    description: 'Logs pre-purchase failures (no offer at the price cap, purchase rejected) to the Failures table.',
  });

