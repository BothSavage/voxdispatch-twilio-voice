import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import {
  buildConversationRelayTwiml,
  buildRelayWebSocketUrl,
  createOutboundCall,
  isValidE164,
} from '../src/twilio/twiml.js';
import { MemoryStore } from '../src/store/memoryStore.js';
import { executeTool } from '../src/agent/tools.js';
import { getConfig } from '../src/config.js';
import { createVoxDispatchServer } from '../src/server.js';

function startTestServer(options = {}) {
  return new Promise((resolve, reject) => {
    const instance = createVoxDispatchServer({
      config: options.config || getConfig({}),
      store: options.store || new MemoryStore(),
      tokenDelayMs: options.tokenDelayMs ?? 0,
      fetchImpl: options.fetchImpl || fetch,
    });
    instance.server.listen(0, '127.0.0.1', () => {
      const addr = instance.server.address();
      resolve({
        ...instance,
        port: addr.port,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        wsUrl: `ws://127.0.0.1:${addr.port}/ws/conversation-relay`,
        close: () =>
          new Promise((done) => {
            instance.server.close(() => done());
          }),
      });
    });
    instance.server.on('error', reject);
  });
}

describe('TwiML & Twilio REST helpers', () => {
  it('generates valid ConversationRelay TwiML with XML escaping and parameters', () => {
    const twiml = buildConversationRelayTwiml({
      wsUrl: 'wss://demo.trycloudflare.com/ws/conversation-relay',
      welcomeGreeting: 'Welcome to VoxDispatch & Care <Clinic>!',
      voice: 'Google.en-US-Chirp3-HD-Aoede',
      language: 'en-US',
      interruptible: true,
      dtmfDetection: true,
      parameters: { callerName: 'Alex & Sam', callMode: 'outbound' },
    });

    assert.match(twiml, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
    assert.match(twiml, /<Response>/);
    assert.match(twiml, /<Connect>/);
    assert.match(
      twiml,
      /<ConversationRelay url="wss:\/\/demo\.trycloudflare\.com\/ws\/conversation-relay"/
    );
    assert.match(twiml, /welcomeGreeting="Welcome to VoxDispatch &amp; Care &lt;Clinic&gt;!"/);
    assert.match(twiml, /interruptible="true"/);
    assert.match(twiml, /dtmfDetection="true"/);
    assert.match(twiml, /<Parameter name="callerName" value="Alex &amp; Sam" \/>/);
    assert.match(twiml, /<\/Response>$/);
  });

  it('derives wss:// URLs cleanly from https:// base URLs and validates E.164', () => {
    assert.equal(
      buildRelayWebSocketUrl('https://vox.example.com/'),
      'wss://vox.example.com/ws/conversation-relay'
    );
    assert.equal(
      buildRelayWebSocketUrl('http://localhost:3000'),
      'ws://localhost:3000/ws/conversation-relay'
    );
    assert.equal(isValidE164('+14155552671'), true);
    assert.equal(isValidE164('415-555-2671'), false);
  });

  it('triggers Twilio REST outbound call with proper Basic auth and form body', async () => {
    let captured = null;
    const mockFetch = async (url, init) => {
      captured = { url, init };
      return {
        ok: true,
        status: 201,
        json: async () => ({ sid: 'CA1234567890', status: 'queued' }),
      };
    };

    const result = await createOutboundCall(
      {
        accountSid: 'ACtest123',
        authToken: 'secret_token',
        from: '+15550001234',
        to: '+14155552671',
        twimlUrl: 'https://vox.example.com/voice/incoming?mode=outbound',
      },
      mockFetch
    );

    assert.equal(result.sid, 'CA1234567890');
    assert.equal(
      captured.url,
      'https://api.twilio.com/2010-04-01/Accounts/ACtest123/Calls.json'
    );
    assert.equal(captured.init.method, 'POST');
    assert.match(captured.init.headers.Authorization, /^Basic /);
    assert.match(captured.init.body, /To=%2B14155552671/);
    assert.match(captured.init.body, /From=%2B15550001234/);
  });
});

describe('Structured Voice Agent Tool Execution', () => {
  it('executes check_availability, book_appointment, escalate_to_human, and send_sms_summary', async () => {
    const store = new MemoryStore();
    const config = getConfig({});
    const call = store.startCall({ callSid: 'CA_TOOL_TEST', from: '+14155550111' });

    const avail = await executeTool({
      name: 'check_availability',
      args: { department: 'general' },
      callContext: call,
      store,
      config,
    });
    assert.equal(avail.result.ok, true);
    assert.ok(avail.result.slots.length > 0);

    const firstSlot = avail.result.slots[0];
    const booked = await executeTool({
      name: 'book_appointment',
      args: {
        caller_name: 'Jordan Lee',
        reason: 'Annual physical',
        slot_id: firstSlot.slot_id,
      },
      callContext: call,
      store,
      config,
    });
    assert.equal(booked.result.ok, true);
    assert.match(booked.result.confirmation_code, /^VD-/);
    assert.equal(store.appointments.length, 1);

    const esc = await executeTool({
      name: 'escalate_to_human',
      args: { urgency: 'critical', summary: 'Caller reports chest pain' },
      callContext: call,
      store,
      config,
    });
    assert.equal(esc.result.ok, true);
    assert.match(esc.result.ticket_id, /^ESC-/);
    assert.equal(store.escalations.length, 1);

    const sms = await executeTool({
      name: 'send_sms_summary',
      args: { to: '+14155550111', message: 'Appointment confirmed.' },
      callContext: call,
      store,
      config,
    });
    assert.equal(sms.result.ok, true);
    assert.equal(sms.result.mode, 'simulated');
    assert.equal(store.smsLog.length, 1);
    assert.equal(call.toolCalls.length, 4);
  });
});

describe('HTTP Endpoints', () => {
  it('serves TwiML on POST /voice/incoming, health, calls, and validates outbound-call', async () => {
    const srv = await startTestServer();
    try {
      const healthRes = await fetch(`${srv.baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json();
      assert.equal(health.status, 'ok');
      assert.equal(health.llmProvider, 'fallback');

      const twimlRes = await fetch(`${srv.baseUrl}/voice/incoming`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'From=%2B14155550199&CallSid=CA_HTTP_1',
      });
      assert.equal(twimlRes.status, 200);
      assert.match(twimlRes.headers.get('content-type'), /text\/xml/);
      const twiml = await twimlRes.text();
      assert.match(twiml, /<ConversationRelay /);
      assert.match(twiml, /\/ws\/conversation-relay/);

      const badOutbound = await fetch(`${srv.baseUrl}/api/outbound-call`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: 'not-a-phone' }),
      });
      assert.equal(badOutbound.status, 400);

      const unconfiguredOutbound = await fetch(`${srv.baseUrl}/api/outbound-call`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: '+14155552671' }),
      });
      assert.equal(unconfiguredOutbound.status, 503);

      const callsRes = await fetch(`${srv.baseUrl}/api/calls`);
      assert.equal(callsRes.status, 200);
      const snapshot = await callsRes.json();
      assert.ok(Array.isArray(snapshot.calls));
      assert.ok(Array.isArray(snapshot.appointments));
    } finally {
      await srv.close();
    }
  });

  it('places an outbound call when Twilio credentials are configured', async () => {
    const config = getConfig({
      PUBLIC_URL: 'https://vox.example.com',
      TWILIO_ACCOUNT_SID: 'AC123',
      TWILIO_AUTH_TOKEN: 'tok123',
      TWILIO_PHONE_NUMBER: '+15550001234',
    });
    const mockFetch = async () => ({
      ok: true,
      status: 201,
      json: async () => ({ sid: 'CA_OUTBOUND_99', status: 'queued' }),
    });

    const srv = await startTestServer({ config, fetchImpl: mockFetch });
    try {
      const res = await fetch(`${srv.baseUrl}/api/outbound-call`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: '+14155552671', callerName: 'Hackathon Judge' }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.callSid, 'CA_OUTBOUND_99');
    } finally {
      await srv.close();
    }
  });
});

describe('ConversationRelay WebSocket Protocol', () => {
  it('handles setup, prompt, tool execution, and streaming text tokens', async () => {
    const srv = await startTestServer({ tokenDelayMs: 2 });
    try {
      const ws = new WebSocket(srv.wsUrl);
      await new Promise((resolve) => ws.once('open', resolve));

      const received = [];
      const donePromise = new Promise((resolve) => {
        ws.on('message', (data) => {
          const msg = JSON.parse(data.toString('utf8'));
          received.push(msg);
          if (msg.type === 'text' && msg.last === true) {
            resolve();
          }
        });
      });

      ws.send(
        JSON.stringify({
          type: 'setup',
          callSid: 'CA_WS_BOOK_1',
          sessionId: 'VX_1',
          from: '+14155550123',
          to: '+15550001234',
          direction: 'inbound',
        })
      );

      ws.send(
        JSON.stringify({
          type: 'prompt',
          voicePrompt: 'My name is Maya Patel. Please book the 2:00 PM general checkup today.',
          lang: 'en-US',
          last: true,
        })
      );

      await donePromise;
      ws.close();

      const textFrames = received.filter((m) => m.type === 'text');
      assert.ok(textFrames.length >= 2, 'Expected multiple streamed text token frames');
      assert.equal(textFrames.at(-1).last, true);
      const fullReply = textFrames.map((m) => m.token).join('');
      assert.match(fullReply, /Maya Patel/);
      assert.match(fullReply, /VD-/);

      // Verify store recorded the appointment and SMS confirmation
      const snapshot = srv.store.getSnapshot();
      assert.equal(snapshot.appointments.length, 1);
      assert.equal(snapshot.smsLog.length, 1);
    } finally {
      await srv.close();
    }
  });

  it('cancels an in-flight token stream immediately on barge-in interrupt', async () => {
    const srv = await startTestServer({ tokenDelayMs: 35 });
    try {
      const ws = new WebSocket(srv.wsUrl);
      await new Promise((resolve) => ws.once('open', resolve));

      const tokensBeforeInterrupt = [];
      let interruptedSent = false;

      await new Promise((resolve) => {
        ws.on('message', (data) => {
          const msg = JSON.parse(data.toString('utf8'));
          if (msg.type === 'text') {
            tokensBeforeInterrupt.push(msg);
            if (!interruptedSent && tokensBeforeInterrupt.length === 2) {
              interruptedSent = true;
              ws.send(
                JSON.stringify({
                  type: 'interrupt',
                  utteranceUntilInterrupt: tokensBeforeInterrupt.map((t) => t.token).join('').trim(),
                  durationUntilInterruptMs: 300,
                })
              );
              setTimeout(resolve, 140);
            }
          }
        });

        ws.send(
          JSON.stringify({
            type: 'setup',
            callSid: 'CA_WS_BARGE_1',
            from: '+14155550188',
          })
        );
        ws.send(
          JSON.stringify({
            type: 'prompt',
            voicePrompt: 'What appointment times do you have available today?',
            last: true,
          })
        );
      });

      ws.close();

      assert.equal(interruptedSent, true);
      assert.equal(
        tokensBeforeInterrupt.some((t) => t.last === true),
        false,
        'Interrupted stream must NOT emit final last:true token'
      );

      const call = srv.store.calls.get('CA_WS_BARGE_1');
      assert.equal(call.interruptions, 1);
    } finally {
      await srv.close();
    }
  });

  it('handles dtmf keypresses over ConversationRelay and serves the operator dashboard', async () => {
    const srv = await startTestServer({ tokenDelayMs: 0 });
    try {
      const htmlRes = await fetch(`${srv.baseUrl}/`);
      assert.equal(htmlRes.status, 200);
      assert.match(htmlRes.headers.get('content-type'), /text\/html/);
      const html = await htmlRes.text();
      assert.match(html, /VoxDispatch/);

      const ws = new WebSocket(srv.wsUrl);
      await new Promise((resolve) => ws.once('open', resolve));

      const tokens = [];
      const done = new Promise((resolve) => {
        ws.on('message', (data) => {
          const msg = JSON.parse(data.toString('utf8'));
          if (msg.type === 'text') {
            tokens.push(msg.token);
            if (msg.last) resolve();
          }
        });
      });

      ws.send(JSON.stringify({ type: 'setup', callSid: 'CA_WS_DTMF_1', from: '+14155550177' }));
      ws.send(JSON.stringify({ type: 'dtmf', digit: '1' }));

      await done;
      ws.close();

      assert.match(tokens.join(''), /ticket ESC-/i);
      assert.equal(srv.store.escalations.length, 1);
    } finally {
      await srv.close();
    }
  });
});
