import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const nodes = [];
const connections = {};
let y = 0;

function id() {
  return randomUUID();
}

function addNode(node) {
  nodes.push(node);
  return node;
}

function code(name, jsCode, position, extra = {}) {
  return addNode({
    parameters: { jsCode: jsCode.trim() },
    id: id(),
    name,
    type: 'n8n-nodes-base.code',
    typeVersion: 2,
    position,
    ...extra,
  });
}

function http(name, parameters, position, extra = {}) {
  return addNode({
    parameters: {
      authentication: 'none',
      ...parameters,
    },
    id: id(),
    name,
    type: 'n8n-nodes-base.httpRequest',
    typeVersion: 4.2,
    position,
    ...extra,
  });
}

function ifNode(name, conditions, position) {
  return addNode({
    parameters: {
      conditions: {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 2 },
        conditions,
        combinator: 'and',
      },
      options: {},
    },
    id: id(),
    name,
    type: 'n8n-nodes-base.if',
    typeVersion: 2,
    position,
  });
}

function noOp(name, position) {
  return addNode({
    parameters: {},
    id: id(),
    name,
    type: 'n8n-nodes-base.noOp',
    typeVersion: 1,
    position,
  });
}

function webhook(name, parameters, position) {
  return addNode({
    parameters,
    id: id(),
    name,
    type: 'n8n-nodes-base.webhook',
    typeVersion: 2,
    position,
    webhookId: id(),
  });
}

function sticky(name, content, position, width = 460, height = 320, color = 4) {
  return addNode({
    parameters: { content, width, height, color },
    id: id(),
    name,
    type: 'n8n-nodes-base.stickyNote',
    typeVersion: 1,
    position,
  });
}

function connect(from, to, outputIndex = 0) {
  if (!connections[from]) connections[from] = { main: [] };
  while (connections[from].main.length <= outputIndex) connections[from].main.push([]);
  connections[from].main[outputIndex].push({ node: to, type: 'main', index: 0 });
}

const heroHeaders = {
  parameters: [
    { name: 'Authorization', value: '=ApiKey {{ $vars.HEROSMS_API_KEY }}' },
    { name: 'Accept', value: 'application/json' },
  ],
};

const jsonHeaders = {
  parameters: [
    { name: 'Authorization', value: '=ApiKey {{ $vars.HEROSMS_API_KEY }}' },
    { name: 'Content-Type', value: 'application/json' },
    { name: 'Accept', value: 'application/json' },
  ],
};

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
  return String(fromVars || '');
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

function failureCode(stageExpression, messageExpression) {
  return `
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
const stage = ${stageExpression};
const message = ${messageExpression};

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
}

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

const activationIdExpr = "=($('Normalize Purchase').first().json.activation.id)";

const manual = addNode({
  parameters: {},
  id: id(),
  name: 'Manual Trigger',
  type: 'n8n-nodes-base.manualTrigger',
  typeVersion: 1,
  position: [-920, 0],
});

const schedule = addNode({
  parameters: { rule: { interval: [{ field: 'minutes', minutesInterval: 30 }] } },
  id: id(),
  name: 'Schedule Trigger',
  type: 'n8n-nodes-base.scheduleTrigger',
  typeVersion: 1.2,
  position: [-920, 180],
});

code('Config', configCode, [-700, 90]);

webhook(
  'Automation Webhook',
  {
    httpMethod: 'POST',
    path: 'telegram-account-factory',
    responseMode: 'onReceived',
    authentication: 'none',
    options: {},
  },
  [-1140, 360],
);

const tokenGuard = code('Automation Token Guard', tokenGuardCode, [-920, 360]);
connect('Automation Webhook', tokenGuard.name);
connect(tokenGuard.name, 'Config');

http(
  'HeroSMS Offers',
  {
    method: 'GET',
    url: "={{ $('Config').first().json.heroSmsBaseUrl + '/activations/offers/sms?services=tg' }}",
    sendHeaders: true,
    headerParameters: heroHeaders,
    options: { timeout: 30000, response: { response: { neverError: false } } },
  },
  [-480, 90],
  { retryOnFail: true, maxTries: 2, waitBetweenTries: 2000 },
);

code('Pick Cheapest Offer', pickOfferCode, [-260, 90], { onError: 'continueErrorOutput' });

http(
  'HeroSMS Buy',
  {
    method: 'POST',
    url: "={{ $('Config').first().json.heroSmsBaseUrl + '/activations' }}",
    sendHeaders: true,
    headerParameters: jsonHeaders,
    sendBody: true,
    specifyBody: 'json',
    jsonBody:
      '={{ JSON.stringify({ service: $json.service, country: $json.offer.countryId, amount: 1, maxPrice: $json.offer.price, verificationType: "sms" }) }}',
    options: { timeout: 60000, response: { response: { neverError: false } } },
  },
  [-40, 90],
  { onError: 'continueErrorOutput' },
);

code('Normalize Purchase', normalizePurchaseCode, [180, 90], { onError: 'continueErrorOutput' });
code('Generate Identity', identityCode, [400, 90]);

http(
  'Telegram Start',
  {
    method: 'POST',
    url: "={{ $('Config').first().json.registrationServiceUrl + '/registrations/start' }}",
    sendHeaders: true,
    headerParameters: {
      parameters: [
        { name: 'Authorization', value: "=Bearer {{ $vars.REGISTRATION_AUTH_TOKEN || '' }}" },
        { name: 'Content-Type', value: 'application/json' },
        { name: 'Accept', value: 'application/json' },
      ],
    },
    sendBody: true,
    specifyBody: 'json',
    jsonBody:
      '={{ JSON.stringify({ phone: $json.phone_e164, first_name: $json.first_name, last_name: $json.last_name, username: $json.username, username_candidates: $json.username_candidates }) }}',
    options: { timeout: 130000, response: { response: { neverError: false } } },
  },
  [620, 90],
  { onError: 'continueErrorOutput' },
);

code('Prepare OTP Loop', prepareOtpCode, [840, 90], { onError: 'continueErrorOutput' });

addNode({
  parameters: { amount: "={{ $json.otpPollSeconds }}", unit: 'seconds' },
  id: id(),
  name: 'Wait for OTP',
  type: 'n8n-nodes-base.wait',
  typeVersion: 1.1,
  position: [1060, 90],
  webhookId: id(),
});

http(
  'HeroSMS OTP',
  {
    method: 'GET',
    url: "={{ $('Config').first().json.heroSmsBaseUrl + '/activations/' + $json.activation.id + '/otp/last' }}",
    sendHeaders: true,
    headerParameters: heroHeaders,
    options: { timeout: 20000, response: { response: { neverError: false } } },
  },
  [1280, 90],
  { onError: 'continueRegularOutput', retryOnFail: false },
);

code('Check OTP', checkOtpCode, [1500, 90]);

ifNode(
  'OTP Received?',
  [
    {
      id: id(),
      leftValue: '={{ $json.otp }}',
      rightValue: '',
      operator: { type: 'string', operation: 'notEmpty', singleValue: true },
    },
  ],
  [1720, 90],
);

ifNode(
  'Attempts Left?',
  [
    {
      id: id(),
      leftValue: '={{ $json.otp_attempt }}',
      rightValue: '={{ $json.maxOtpAttempts }}',
      operator: { type: 'number', operation: 'lt' },
    },
  ],
  [1720, 300],
);

http(
  'Telegram Complete',
  {
    method: 'POST',
    url: "={{ $('Config').first().json.registrationServiceUrl + '/registrations/complete' }}",
    sendHeaders: true,
    headerParameters: {
      parameters: [
        { name: 'Authorization', value: "=Bearer {{ $vars.REGISTRATION_AUTH_TOKEN || '' }}" },
        { name: 'Content-Type', value: 'application/json' },
        { name: 'Accept', value: 'application/json' },
      ],
    },
    sendBody: true,
    specifyBody: 'json',
    jsonBody: '={{ JSON.stringify({ registration_id: $json.registration_id, code: $json.otp }) }}',
    options: { timeout: 90000, response: { response: { neverError: false } } },
  },
  [1940, 0],
  { onError: 'continueErrorOutput' },
);

ifNode(
  'Registration Success?',
  [
    {
      id: id(),
      leftValue: '={{ $json.success }}',
      rightValue: true,
      operator: { type: 'boolean', operation: 'true', singleValue: true },
    },
  ],
  [2160, 0],
);

http(
  'HeroSMS Finish',
  {
    method: 'POST',
    url:
      "={{ $('Config').first().json.heroSmsBaseUrl + '/activations/' + $('Normalize Purchase').first().json.activation.id + '/finish' }}",
    sendHeaders: true,
    headerParameters: jsonHeaders,
    options: { timeout: 30000, response: { response: { neverError: false } } },
  },
  [2380, 0],
  { onError: 'continueRegularOutput', retryOnFail: true, maxTries: 2, waitBetweenTries: 2000 },
);

http(
  'Open-Teleset Import',
  {
    method: 'POST',
    url: "={{ $('Config').first().json.openTelesetBaseUrl + '/api/accounts/add-session' }}",
    sendHeaders: true,
    headerParameters: {
      parameters: [
        { name: 'Authorization', value: "=Bearer {{ $vars.OPEN_TELESET_API_KEY }}" },
        { name: 'Content-Type', value: 'application/json' },
        { name: 'Accept', value: 'application/json' },
      ],
    },
    sendBody: true,
    specifyBody: 'json',
    jsonBody:
      "={{ JSON.stringify({ account_id: 'account_' + String($('Telegram Complete').first().json.user.id), session_string: $('Telegram Complete').first().json.telethonSession || $('Telegram Complete').first().json.sessionString, proxy_mode: 'default' }) }}",
    options: { timeout: 60000, response: { response: { neverError: false } } },
  },
  [2600, 0],
  { onError: 'continueErrorOutput', retryOnFail: true, maxTries: 2, waitBetweenTries: 3000 },
);

http(
  'Open-Teleset Import (Hex)',
  {
    method: 'POST',
    url: "={{ $('Config').first().json.openTelesetBaseUrl + '/api/accounts/add-hex-session' }}",
    sendHeaders: true,
    headerParameters: {
      parameters: [
        { name: 'Authorization', value: "=Bearer {{ $vars.OPEN_TELESET_API_KEY }}" },
        { name: 'Content-Type', value: 'application/json' },
        { name: 'Accept', value: 'application/json' },
      ],
    },
    sendBody: true,
    specifyBody: 'json',
    jsonBody:
      "={{ JSON.stringify({ account_id: 'account_' + String($('Telegram Complete').first().json.user.id), hex_key: $('Telegram Complete').first().json.hexSession.authKey, dc_id: $('Telegram Complete').first().json.hexSession.dcId, proxy_mode: 'default' }) }}",
    options: { timeout: 60000, response: { response: { neverError: false } } },
  },
  [2600, 220],
  { onError: 'continueRegularOutput', retryOnFail: true, maxTries: 2, waitBetweenTries: 3000 },
);

code('Build Account Record', buildAccountCode, [2820, 0]);

http(
  'Airtable Save Account',
  {
    method: 'POST',
    url:
      "={{ ($vars.AIRTABLE_BASE_URL || 'https://api.airtable.com/v0') + '/' + $vars.AIRTABLE_BASE_ID + '/' + encodeURIComponent($vars.AIRTABLE_ACCOUNTS_TABLE || 'Accounts') }}",
    sendHeaders: true,
    headerParameters: {
      parameters: [
        { name: 'Authorization', value: '=Bearer {{ $vars.AIRTABLE_TOKEN }}' },
        { name: 'Content-Type', value: 'application/json' },
        { name: 'Accept', value: 'application/json' },
      ],
    },
    sendBody: true,
    specifyBody: 'json',
    jsonBody: '={{ JSON.stringify({ fields: $json.fields, typecast: true }) }}',
    options: { timeout: 30000, response: { response: { neverError: false } } },
  },
  [3040, 0],
  { retryOnFail: true, maxTries: 3, waitBetweenTries: 3000 },
);

noOp('Done', [3260, 0]);

http(
  'Cancel Activation',
  {
    method: 'DELETE',
    url: "={{ $('Config').first().json.heroSmsBaseUrl + '/activations/' + $('Normalize Purchase').first().json.activation.id }}",
    sendHeaders: true,
    headerParameters: heroHeaders,
    options: { timeout: 30000 },
  },
  [3040, 460],
  { onError: 'continueRegularOutput', retryOnFail: true, maxTries: 2, waitBetweenTries: 2000 },
);

noOp('Activation Cancelled', [3260, 460]);

code(
  'Build Start Failure',
  failureCode(
    "'start_failed'",
    "errorMessage(current)",
  ),
  [1060, 360],
);

code(
  'Build Timeout Failure',
  failureCode(
    "'otp_timeout'",
    "'No OTP received after ' + $('Config').first().json.maxOtpAttempts + ' attempts'",
  ),
  [2160, 460],
);

code(
  'Build Complete Failure',
  failureCode(
    "current.needs2fa ? '2fa_required' : 'complete_failed'",
    "current.needs2fa ? 'Telegram requested a two-factor password; the activation was cancelled' : errorMessage(current)",
  ),
  [2600, 300],
);

code('Build Buy Failure', buyFailureCode, [180, 360]);
code('Build No Offer Failure', noOfferCode, [-40, 300]);

http(
  'Airtable Save Failure',
  {
    method: 'POST',
    url:
      "={{ ($vars.AIRTABLE_BASE_URL || 'https://api.airtable.com/v0') + '/' + $vars.AIRTABLE_BASE_ID + '/' + encodeURIComponent($vars.AIRTABLE_FAILURES_TABLE || 'Failures') }}",
    sendHeaders: true,
    headerParameters: {
      parameters: [
        { name: 'Authorization', value: '=Bearer {{ $vars.AIRTABLE_TOKEN }}' },
        { name: 'Content-Type', value: 'application/json' },
        { name: 'Accept', value: 'application/json' },
      ],
    },
    sendBody: true,
    specifyBody: 'json',
    jsonBody: '={{ JSON.stringify({ fields: $json.fields, typecast: true }) }}',
    options: { timeout: 30000 },
  },
  [2820, 360],
  { onError: 'continueRegularOutput', retryOnFail: true, maxTries: 2, waitBetweenTries: 2000 },
);

noOp('Failure Logged', [3040, 360]);

connect('Manual Trigger', 'Config');
connect('Schedule Trigger', 'Config');
connect('Config', 'HeroSMS Offers');
connect('HeroSMS Offers', 'Pick Cheapest Offer');
connect('Pick Cheapest Offer', 'HeroSMS Buy');
connect('Pick Cheapest Offer', 'Build No Offer Failure', 1);
connect('HeroSMS Buy', 'Normalize Purchase');
connect('HeroSMS Buy', 'Build Buy Failure', 1);
connect('Normalize Purchase', 'Generate Identity');
connect('Normalize Purchase', 'Build Buy Failure', 1);
connect('Generate Identity', 'Telegram Start');
connect('Telegram Start', 'Prepare OTP Loop');
connect('Telegram Start', 'Build Start Failure', 1);
connect('Prepare OTP Loop', 'Wait for OTP');
connect('Prepare OTP Loop', 'Build Start Failure', 1);
connect('Wait for OTP', 'HeroSMS OTP');
connect('HeroSMS OTP', 'Check OTP');
connect('Check OTP', 'OTP Received?');
connect('OTP Received?', 'Telegram Complete');
connect('OTP Received?', 'Attempts Left?', 1);
connect('Attempts Left?', 'Wait for OTP');
connect('Attempts Left?', 'Build Timeout Failure', 1);
connect('Telegram Complete', 'Registration Success?');
connect('Telegram Complete', 'Build Complete Failure', 1);
connect('Registration Success?', 'HeroSMS Finish');
connect('Registration Success?', 'Build Complete Failure', 1);
connect('HeroSMS Finish', 'Open-Teleset Import');
connect('Open-Teleset Import', 'Build Account Record');
connect('Open-Teleset Import', 'Open-Teleset Import (Hex)', 1);
connect('Open-Teleset Import (Hex)', 'Build Account Record');
connect('Build Account Record', 'Airtable Save Account');
connect('Airtable Save Account', 'Done');
connect('Build No Offer Failure', 'Airtable Save Failure');
connect('Build Buy Failure', 'Airtable Save Failure');
connect('Build Start Failure', 'Airtable Save Failure');
connect('Build Timeout Failure', 'Airtable Save Failure');
connect('Build Complete Failure', 'Airtable Save Failure');
connect('Build Start Failure', 'Cancel Activation');
connect('Build Timeout Failure', 'Cancel Activation');
connect('Build Complete Failure', 'Cancel Activation');
connect('Cancel Activation', 'Activation Cancelled');
connect('Airtable Save Failure', 'Failure Logged');

sticky(
  'Setup Notes',
  [
    '## HeroSMS → Telegram → open-teleset → Airtable',
    '',
    'One activation per run. Purchases the cheapest Telegram (service `tg`) number at or below `HEROSMS_MAX_PRICE`, polls for the OTP, registers or signs in via the registration service, imports the session into open-teleset, and writes the result to Airtable.',
    '',
    '### Required environment variables',
    '- `HEROSMS_API_KEY`',
    '- `REGISTRATION_SERVICE_URL` (default http://127.0.0.1:8787)',
    '- `REGISTRATION_AUTH_TOKEN`',
    '- `OPEN_TELESET_API_KEY` + `OPEN_TELESET_BASE_URL`',
    '- `AIRTABLE_TOKEN`, `AIRTABLE_BASE_ID`, `AIRTABLE_ACCOUNTS_TABLE`, `AIRTABLE_FAILURES_TABLE`',
    '- Optional: `HEROSMS_MAX_PRICE` (default 0.50), `MAX_OTP_ATTEMPTS` (36), `OTP_POLL_SECONDS` (10)',
    '',
    'Telegram ToS: only register numbers you are authorized to use. Keep the schedule conservative.',
  ].join('\n'),
  [-920, -420],
  520,
  380,
  4,
);

sticky(
  'Failure paths',
  [
    '### Failure handling',
    '- Start, OTP timeout, completion error and 2FA all cancel the HeroSMS activation (refund path) and write to the **Failures** table.',
    '- If open-teleset import fails, the Telegram account is still recorded with status `registered_needs_import`; merge it manually with the session from the execution data.',
    '- Session strings are never written to Airtable. Treat n8n execution data as secret.',
  ].join('\n'),
  [340, 460],
  460,
  260,
  3,
);

const workflow = {
  name: 'Telegram account factory (HeroSMS → open-teleset → Airtable)',
  nodes,
  connections,
  active: false,
  settings: {
    executionOrder: 'v1',
    saveManualExecutions: true,
    saveDataSuccessExecution: 'all',
    saveDataErrorExecution: 'all',
    callerPolicy: 'workflowsFromSameOwner',
  },
  pinData: {},
  meta: { templateCredsSetupCompleted: true },
  tags: [],
};

writeFileSync(new URL('../n8n/telegram-account-factory.json', import.meta.url), `${JSON.stringify(workflow, null, 2)}\n`);
console.log(`wrote ${nodes.length} nodes to n8n/telegram-account-factory.json`);
