import crypto from 'node:crypto';
import { VoiceAgentSession } from '../agent/voiceAgent.js';

/**
 * Attaches Twilio ConversationRelay WebSocket protocol handling to a ws connection.
 *
 * Twilio ConversationRelay inbound messages:
 * - { type: "setup", callSid, sessionId, from, to, direction, customParameters }
 * - { type: "prompt", voicePrompt, lang, last }
 * - { type: "interrupt", utteranceUntilInterrupt, durationUntilInterruptMs }
 * - { type: "dtmf", digit }
 * - { type: "error", description }
 *
 * Twilio ConversationRelay outbound messages:
 * - { type: "text", token: "...", last: boolean }
 * - { type: "end", handoffData?: "..." }
 */
export function attachConversationRelay(
  ws,
  { store, config, tokenDelayMs = 20, fetchImpl = fetch }
) {
  let session = null;
  let callSid = null;
  let isSimulator = false;

  const sendJson = (payload) => {
    if (ws.readyState === 1 /* OPEN */) {
      ws.send(JSON.stringify(payload));
    }
  };

  const ensureSession = (setupMsg = {}) => {
    if (session) return session;
    const customParameters = setupMsg.customParameters || {};
    isSimulator = customParameters.client === 'simulator';
    callSid = setupMsg.callSid || `SIM-${crypto.randomBytes(5).toString('hex')}`;

    const callContext = {
      callSid,
      sessionId: setupMsg.sessionId || `VX-${crypto.randomBytes(4).toString('hex')}`,
      from: setupMsg.from || (isSimulator ? '+14155550100' : 'Unknown'),
      to: setupMsg.to || config.twilio.phoneNumber || '+15550001234',
      direction: setupMsg.direction || 'inbound',
      source: isSimulator ? 'simulator' : 'twilio',
      customParameters,
    };

    store.startCall(callContext);
    session = new VoiceAgentSession({
      callContext,
      store,
      config,
      tokenDelayMs,
      fetchImpl,
    });

    if (isSimulator) {
      sendJson({
        type: 'session_ready',
        callSid,
        welcomeGreeting: config.relay.welcomeGreeting,
        llmProvider: config.llm.provider,
      });
    }

    return session;
  };

  ws.on('message', async (rawData) => {
    let msg;
    try {
      msg = JSON.parse(rawData.toString('utf8'));
    } catch {
      return;
    }

    switch (msg.type) {
      case 'setup': {
        ensureSession(msg);
        break;
      }

      case 'interrupt': {
        const active = ensureSession();
        active.handleInterrupt(msg.utteranceUntilInterrupt || '');
        if (isSimulator) {
          sendJson({
            type: 'interrupted',
            callSid,
            utteranceUntilInterrupt: msg.utteranceUntilInterrupt || '',
          });
        }
        break;
      }

      case 'prompt': {
        const active = ensureSession();
        const promptText = msg.voicePrompt || msg.prompt || '';
        // Fire without awaiting inside message handler so incoming `interrupt`
        // frames can be processed immediately while tokens are streaming.
        active
          .handlePrompt(promptText, {
            onToken: (token, last) => {
              sendJson({
                type: 'text',
                token,
                last: Boolean(last),
              });
            },
            onToolCall: (record) => {
              if (isSimulator) {
                sendJson({
                  type: 'tool_call',
                  callSid,
                  tool: record,
                });
              }
            },
          })
          .catch((err) => {
            store.appendTranscript(callSid, {
              role: 'system',
              type: 'error',
              text: `Agent error: ${err.message}`,
            });
          });
        break;
      }

      case 'dtmf': {
        const active = ensureSession();
        const digit = msg.digit ?? '';
        active
          .handleDtmf(digit, {
            onToken: (token, last) => {
              sendJson({
                type: 'text',
                token,
                last: Boolean(last),
              });
            },
            onToolCall: (record) => {
              if (isSimulator) {
                sendJson({
                  type: 'tool_call',
                  callSid,
                  tool: record,
                });
              }
            },
          })
          .catch(() => {});
        break;
      }

      case 'error': {
        ensureSession();
        store.appendTranscript(callSid, {
          role: 'system',
          type: 'error',
          text: `Twilio ConversationRelay error: ${msg.description || 'Unknown error'}`,
        });
        break;
      }

      default:
        break;
    }
  });

  ws.on('close', () => {
    if (session) {
      session.handleInterrupt('');
    }
    if (callSid) {
      store.endCall(callSid, 'disconnected');
    }
  });
}
