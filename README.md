# VoxDispatch — Real-Time Twilio ConversationRelay Voice AI Agent

**Twilio Voice AI Hackathon · Track 1 (Voice AI Agents)**

**VoxDispatch** is a low-latency AI phone receptionist and emergency/appointment triage dispatcher powered by **Twilio ConversationRelay** (`<Connect><ConversationRelay>` + WebSockets), structured LLM tool calling, natural barge-in interruption handling, instant SMS confirmations, and a live operator dashboard with a built-in **Local Call Simulator**.

---

## Key Features

- **Native Twilio ConversationRelay Protocol (`/ws/conversation-relay`)**: Handles `setup`, `prompt`, `interrupt`, `dtmf`, and `error` frames and streams chunked `{ type: "text", token, last }` responses for sub-second first-token speech latency.
- **Natural Barge-In Interruption Handling**: Incoming `interrupt` frames immediately abort in-flight token generation via `AbortController`, record `utteranceUntilInterrupt` in conversation history, and keep turn state clean.
- **Structured Tool Execution**:
  - `check_availability` — queries live clinic appointment slots by department and date
  - `book_appointment` — books slots and issues confirmation codes (`VD-XXXX`)
  - `escalate_to_human` — dispatches critical/high-urgency medical triage tickets (`ESC-XXXX`)
  - `send_sms_summary` — sends instant SMS confirmations via Twilio Messaging API (with automatic simulated fallback when running locally without credentials)
- **Pluggable LLM Backend (Zero-Key Ready)**: Automatically uses OpenAI (`OPENAI_API_KEY`) or Google Gemini (`GEMINI_API_KEY`) when configured, or falls back to a fast built-in deterministic triage/booking engine so judges can test immediately with zero API keys.
- **Outbound Judge Test Calls (`POST /api/outbound-call`)**: Judges can enter their phone number in the dashboard to receive a live outbound call from VoxDispatch.
- **Live Operator Console + Browser Call Simulator**: Real-time SSE dashboard streaming transcripts, tool call JSON traces, barge-in counts, appointments, escalations, and SMS logs — plus an interactive browser simulator that speaks the exact Twilio ConversationRelay wire protocol.

---

## Architecture

```
Caller Phone / Browser Simulator
        │
        ├── POST /voice/incoming ──▶ TwiML <Response><Connect><ConversationRelay url="wss://.../ws/conversation-relay"/></Connect></Response>
        │
        └── WS /ws/conversation-relay (setup, prompt, interrupt, dtmf ⇄ streaming text tokens)
                    │
                    ▼
            VoiceAgentSession (OpenAI / Gemini / Fast Built-in Triage Engine)
                    │
        ┌───────────┼───────────────┬──────────────────┐
        ▼           ▼               ▼                  ▼
check_availability  book_appointment  escalate_to_human  send_sms_summary (Twilio SMS)
        │           │               │                  │
        └───────────┴───────────────┴──────────────────┘
                    │
                    ▼
         MemoryStore + SSE (/api/events) ──▶ Operator Web Dashboard (/)
```

---

## Quick Start (Zero API Keys Required)

```bash
npm install
npm test
npm start
```

Open **http://localhost:3000** in your browser.

1. Click **Start Simulated Call** in the **Live Local Call Simulator** panel.
2. Click any of the **Quick Judge Test Scenarios** (e.g., *Check Availability*, *Book Appointment + SMS*, or *Emergency Triage*) — or type / use Mic Input.
3. While the agent is streaming a reply, click **Barge-In / Interrupt** to send a real Twilio `interrupt` frame and watch generation cancel mid-sentence.
4. Inspect live transcripts, structured tool call JSON, booked appointments, escalations, and SMS confirmations in the right-hand Operator Console.

---

## Live Twilio Phone Setup (Inbound & Outbound Calls)

### 1. Configure Environment Variables

Copy `.env.example` to `.env` and fill in your credentials:

```bash
cp .env.example .env
```

```env
PORT=3000
PUBLIC_URL=https://<your-tunnel-domain>
TWILIO_ACCOUNT_SID=ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
TWILIO_AUTH_TOKEN=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
TWILIO_PHONE_NUMBER=+15550001234

# Optional: add either OpenAI or Gemini key for full LLM reasoning (or leave blank for built-in engine)
OPENAI_API_KEY=
GEMINI_API_KEY=
```

### 2. Expose Local Server Over HTTPS / WSS

Use **Cloudflare Tunnel** (no account required) or **ngrok**:

```bash
# Option A: Cloudflare Tunnel
cloudflared tunnel --url http://localhost:3000

# Option B: ngrok
ngrok http 3000
```

Copy the generated `https://...` URL into `PUBLIC_URL` in `.env` and restart `npm start`.

### 3. Configure Your Twilio Phone Number (Twilio Console)

1. Go to **Twilio Console → Phone Numbers → Manage → Active numbers** and click your Twilio number.
2. Under **Voice Configuration**:
   - **Configure with**: `Webhook, TwiML Bin, Function, Studio Flow, Proxy Service`
   - **A call comes in**: `Webhook`
   - **URL**: `https://<your-tunnel-domain>/voice/incoming`
   - **HTTP**: `POST`
3. Click **Save configuration**.
4. Call your Twilio phone number — or open the dashboard and enter your phone number in **Outbound Judge Test Call** to have VoxDispatch call you!

---

## API & Protocol Reference

| Endpoint | Method | Description |
| --- | --- | --- |
| `/` | `GET` | Operator Web Dashboard & Live Local Call Simulator |
| `/voice/incoming` | `POST` / `GET` | Returns Twilio `<Connect><ConversationRelay>` TwiML |
| `/ws/conversation-relay` | `WS` | Twilio ConversationRelay bidirectional JSON WebSocket |
| `/api/outbound-call` | `POST` | Triggers an outbound Twilio call `{ "to": "+1...", "callerName": "..." }` |
| `/api/calls` | `GET` | Returns live/historical calls, transcripts, tool traces, appointments, escalations, SMS log |
| `/api/events` | `GET` | Server-Sent Events (SSE) real-time dashboard stream |
| `/api/health` | `GET` | Health & capability check |

---

## < 3 Minute YouTube Demo Script

**0:00 – 0:25 | The Problem & VoxDispatch Overview**
- Show the VoxDispatch Operator Dashboard (`http://localhost:3000`).
- *"Clinic phone lines drop urgent callers into rigid IVR trees. VoxDispatch replaces legacy phone menus with a real-time Twilio ConversationRelay voice agent that books appointments, handles natural barge-in interruptions, escalates emergencies, and texts confirmations automatically."*

**0:25 – 1:15 | Live Appointment Booking + Tool Calling + SMS**
- Either place a live outbound call to your phone via **Outbound Judge Test Call** (or click **Start Simulated Call** with Browser TTS enabled).
- Say: *"Hi, what appointment times do you have available today?"*
- Point to `check_availability()` appearing live in the **Structured Tool Calls** pane.
- Say: *"My name is Jordan Lee. Please book the 2:00 PM general checkup today."*
- Show `book_appointment()` + `send_sms_summary()` firing in real time, the `VD-XXXX` confirmation code, and the **Appointments** tab updating instantly.

**1:15 – 1:55 | Natural Barge-In Interruption + Emergency Triage**
- Trigger a long response, then interrupt mid-sentence (speak over it on the phone or click **Barge-In / Interrupt**).
- Point to the ConversationRelay Wire Log showing the `interrupt` frame canceling token streaming cleanly.
- Say: *"Wait — I'm actually having severe chest pain and trouble breathing."*
- Show `escalate_to_human(urgency: "critical")` + urgent SMS alert dispatching in milliseconds, plus the **Escalations & SMS** tab.

**1:55 – 2:30 | Under the Hood & Wrap-Up**
- Briefly flash `src/twilio/twiml.js` (`<Connect><ConversationRelay>`) and `src/relay/conversationRelay.js` (streaming `text` frames + `AbortController` barge-in).
- *"VoxDispatch runs with a single `npm start`, supports OpenAI, Gemini, or zero-key local simulation, and is 100% open source under MIT."*

---

## License

MIT — see [LICENSE](./LICENSE).
