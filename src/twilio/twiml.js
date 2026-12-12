/**
 * Twilio ConversationRelay TwiML generator and REST API helpers
 * (Outbound Calls + SMS confirmations) using native Node fetch.
 */

export function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Derive the WebSocket URL for Twilio ConversationRelay from an HTTP(S) base URL.
 */
export function buildRelayWebSocketUrl(baseUrl, path = '/ws/conversation-relay') {
  const clean = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!clean) {
    throw new Error('A public base URL is required to build the ConversationRelay WebSocket URL.');
  }
  const wsBase = clean.startsWith('https://')
    ? `wss://${clean.slice('https://'.length)}`
    : clean.startsWith('http://')
      ? `ws://${clean.slice('http://'.length)}`
      : clean.startsWith('wss://') || clean.startsWith('ws://')
        ? clean
        : `wss://${clean}`;
  return `${wsBase}${path.startsWith('/') ? path : `/${path}`}`;
}

/**
 * Generate valid Twilio TwiML connecting the call to ConversationRelay.
 *
 * Docs: https://www.twilio.com/docs/voice/twiml/connect/conversationrelay
 */
export function buildConversationRelayTwiml({
  wsUrl,
  welcomeGreeting = "Hello, thank you for calling VoxDispatch Care Clinic. I'm your AI receptionist. How can I help you today?",
  voice = 'Google.en-US-Chirp3-HD-Aoede',
  language = 'en-US',
  interruptible = true,
  dtmfDetection = true,
  parameters = {},
} = {}) {
  if (!wsUrl) {
    throw new Error('wsUrl is required to generate ConversationRelay TwiML.');
  }

  const attrs = [
    `url="${escapeXml(wsUrl)}"`,
    `welcomeGreeting="${escapeXml(welcomeGreeting)}"`,
    `voice="${escapeXml(voice)}"`,
    `language="${escapeXml(language)}"`,
    `interruptible="${interruptible ? 'true' : 'false'}"`,
    `dtmfDetection="${dtmfDetection ? 'true' : 'false'}"`,
  ];

  const paramEntries = Object.entries(parameters).filter(
    ([, val]) => val !== undefined && val !== null && val !== ''
  );

  if (paramEntries.length === 0) {
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<Response>',
      '  <Connect>',
      `    <ConversationRelay ${attrs.join(' ')} />`,
      '  </Connect>',
      '</Response>',
    ].join('\n');
  }

  const paramXml = paramEntries
    .map(
      ([name, value]) =>
        `      <Parameter name="${escapeXml(name)}" value="${escapeXml(value)}" />`
    )
    .join('\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Response>',
    '  <Connect>',
    `    <ConversationRelay ${attrs.join(' ')}>`,
    paramXml,
    '    </ConversationRelay>',
    '  </Connect>',
    '</Response>',
  ].join('\n');
}

function createTwilioAuthHeader(accountSid, authToken) {
  return `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`;
}

export function isValidE164(phone) {
  return /^\+[1-9]\d{6,14}$/.test(String(phone || '').trim());
}

/**
 * Trigger an outbound voice call via Twilio REST API.
 */
export async function createOutboundCall(
  {
    accountSid,
    authToken,
    from,
    to,
    twimlUrl,
    twiml,
  },
  fetchImpl = fetch
) {
  if (!accountSid || !authToken || !from) {
    throw new Error(
      'Twilio credentials (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER) are not configured.'
    );
  }
  if (!isValidE164(to)) {
    throw new Error('Destination phone number must be in E.164 format (e.g. +14155552671).');
  }

  const endpoint = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Calls.json`;
  const form = new URLSearchParams();
  form.set('To', to.trim());
  form.set('From', from.trim());
  if (twimlUrl) {
    form.set('Url', twimlUrl);
    form.set('Method', 'POST');
  } else if (twiml) {
    form.set('Twiml', twiml);
  } else {
    throw new Error('Either twimlUrl or twiml must be provided.');
  }

  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      Authorization: createTwilioAuthHeader(accountSid, authToken),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.message || `Twilio Calls API failed with status ${res.status}`);
  }
  return data;
}

/**
 * Send an SMS confirmation via Twilio REST API.
 */
export async function sendSmsMessage(
  { accountSid, authToken, from, to, body },
  fetchImpl = fetch
) {
  if (!accountSid || !authToken || !from) {
    throw new Error('Twilio SMS credentials are not configured.');
  }
  if (!isValidE164(to)) {
    throw new Error('SMS destination must be in E.164 format (e.g. +14155552671).');
  }

  const endpoint = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`;
  const form = new URLSearchParams();
  form.set('To', to.trim());
  form.set('From', from.trim());
  form.set('Body', String(body || '').slice(0, 1600));

  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      Authorization: createTwilioAuthHeader(accountSid, authToken),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.message || `Twilio Messages API failed with status ${res.status}`);
  }
  return data;
}
