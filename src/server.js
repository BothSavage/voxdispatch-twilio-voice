import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { loadDotEnv, getConfig } from './config.js';
import { MemoryStore } from './store/memoryStore.js';
import {
  buildConversationRelayTwiml,
  buildRelayWebSocketUrl,
  createOutboundCall,
  isValidE164,
} from './twilio/twiml.js';
import { attachConversationRelay } from './relay/conversationRelay.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '../public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  const contentType = String(req.headers['content-type'] || '').toLowerCase();

  if (contentType.includes('application/json')) {
    try {
      return JSON.parse(raw || '{}');
    } catch {
      return {};
    }
  }
  if (contentType.includes('application/x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(raw));
  }
  return { raw };
}

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function resolvePublicBaseUrl(req, config) {
  if (config.publicUrl) return config.publicUrl;
  const proto = req.headers['x-forwarded-proto'] || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${config.port}`;
  return `${proto}://${host}`;
}

function serveStaticFile(reqPath, res) {
  const safePath = reqPath === '/' ? '/index.html' : reqPath;
  const fullPath = path.resolve(PUBLIC_DIR, `.${safePath}`);
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return true;
  }
  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
    return false;
  }
  const ext = path.extname(fullPath);
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
  });
  fs.createReadStream(fullPath).pipe(res);
  return true;
}

export function createVoxDispatchServer({
  config = getConfig(),
  store = new MemoryStore(),
  tokenDelayMs = 20,
  fetchImpl = fetch,
} = {}) {
  const sseClients = new Set();

  const onStoreUpdate = (event) => {
    const line = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(line);
      } catch {
        sseClients.delete(res);
      }
    }
  };
  store.on('update', onStoreUpdate);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    // CORS headers for easy local / tunnel debugging
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // Health check
    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, {
        status: 'ok',
        service: 'voxdispatch',
        llmProvider: config.llm.provider,
        twilioConfigured: config.twilio.configured,
        publicUrl: config.publicUrl || null,
      });
    }

    // Twilio inbound / outbound voice webhook -> ConversationRelay TwiML
    if ((req.method === 'POST' || req.method === 'GET') && pathname === '/voice/incoming') {
      const body = req.method === 'POST' ? await readBody(req) : {};
      const baseUrl = resolvePublicBaseUrl(req, config);
      const wsUrl = buildRelayWebSocketUrl(baseUrl, '/ws/conversation-relay');

      const callerName = url.searchParams.get('callerName') || body.callerName || '';
      const callMode = url.searchParams.get('mode') || 'inbound';
      const welcomeGreeting = callerName
        ? `Hello ${callerName}, this is VoxDispatch Care Clinic's AI voice agent calling as requested. How can I help you today?`
        : config.relay.welcomeGreeting;

      const twiml = buildConversationRelayTwiml({
        wsUrl,
        welcomeGreeting,
        voice: config.relay.voice,
        language: config.relay.language,
        interruptible: true,
        dtmfDetection: true,
        parameters: {
          callerName,
          callMode,
          from: body.From || '',
        },
      });

      res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
      res.end(twiml);
      return;
    }

    // Trigger outbound judge test call via Twilio REST API
    if (req.method === 'POST' && pathname === '/api/outbound-call') {
      const body = await readBody(req);
      const to = String(body.to || '').trim();
      const callerName = String(body.callerName || '').trim();

      if (!isValidE164(to)) {
        return sendJson(res, 400, {
          ok: false,
          error: 'Please enter a valid E.164 phone number (for example, +14155552671).',
        });
      }

      if (!config.twilio.configured) {
        return sendJson(res, 503, {
          ok: false,
          code: 'TWILIO_NOT_CONFIGURED',
          error:
            'Twilio credentials are not set in .env yet. Add TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_PHONE_NUMBER (plus PUBLIC_URL) to place live outbound calls, or use the Live Local Call Simulator below.',
        });
      }

      const baseUrl = resolvePublicBaseUrl(req, config);
      const qs = new URLSearchParams({ mode: 'outbound' });
      if (callerName) qs.set('callerName', callerName);
      const twimlUrl = `${baseUrl}/voice/incoming?${qs.toString()}`;

      try {
        const call = await createOutboundCall(
          {
            accountSid: config.twilio.accountSid,
            authToken: config.twilio.authToken,
            from: config.twilio.phoneNumber,
            to,
            twimlUrl,
          },
          fetchImpl
        );

        store.startCall({
          callSid: call.sid,
          from: to,
          to: config.twilio.phoneNumber,
          direction: 'outbound-api',
          source: 'twilio',
          customParameters: { callerName },
        });

        return sendJson(res, 200, {
          ok: true,
          callSid: call.sid,
          status: call.status,
          to,
          twimlUrl,
        });
      } catch (err) {
        return sendJson(res, 502, {
          ok: false,
          error: err.message || 'Failed to initiate outbound call via Twilio.',
        });
      }
    }

    // Live & historical calls + appointments + escalations + SMS
    if (req.method === 'GET' && pathname === '/api/calls') {
      return sendJson(res, 200, {
        ...store.getSnapshot(),
        capabilities: {
          llmProvider: config.llm.provider,
          twilioConfigured: config.twilio.configured,
          publicUrl: config.publicUrl || null,
          relayVoice: config.relay.voice,
        },
      });
    }

    // Server-Sent Events stream for real-time operator dashboard updates
    if (req.method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`data: ${JSON.stringify({ type: 'snapshot', payload: store.getSnapshot() })}\n\n`);
      sseClients.add(res);
      req.on('close', () => {
        sseClients.delete(res);
      });
      return;
    }

    // Static dashboard assets
    if (req.method === 'GET' && serveStaticFile(pathname, res)) {
      return;
    }

    sendJson(res, 404, { error: 'Not Found' });
  });

  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
    if (url.pathname === '/ws/conversation-relay') {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    } else {
      socket.destroy();
    }
  });

  wss.on('connection', (ws) => {
    attachConversationRelay(ws, { store, config, tokenDelayMs, fetchImpl });
  });

  server.on('close', () => {
    store.off('update', onStoreUpdate);
    for (const res of sseClients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
    wss.close();
  });

  return { server, wss, store, config };
}

// Start server when run directly
const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  loadDotEnv();
  const config = getConfig();
  const { server } = createVoxDispatchServer({ config });
  server.listen(config.port, config.host, () => {
    const displayHost = config.host === '0.0.0.0' ? 'localhost' : config.host;
    console.log(`\n  VoxDispatch Voice AI Server running at http://${displayHost}:${config.port}`);
    console.log(`  ConversationRelay WebSocket: ws://${displayHost}:${config.port}/ws/conversation-relay`);
    console.log(`  LLM Provider: ${config.llm.provider} | Twilio Live: ${config.twilio.configured ? 'enabled' : 'simulator mode'}\n`);
  });
}
