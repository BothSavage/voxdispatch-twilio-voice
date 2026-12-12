import { TOOL_DEFINITIONS, executeTool } from './tools.js';

const SYSTEM_PROMPT = `You are VoxDispatch, a calm, fast, empathetic AI phone receptionist and triage dispatcher for VoxDispatch Care Clinic.
Keep every spoken response concise (1-3 short sentences), natural for phone audio, with no markdown, bullet points, or emojis.
Capabilities:
- Use check_availability when callers ask about open appointment times.
- Use book_appointment once you know the caller's name and reason (and preferred time/department if stated).
- Immediately use escalate_to_human with urgency "critical" for medical emergencies (chest pain, trouble breathing, severe bleeding, stroke symptoms) and advise calling 911 if life-threatening.
- Use send_sms_summary after booking an appointment or when the caller requests a text confirmation.
- If the caller interrupted your previous sentence, acknowledge smoothly and answer their new question without repeating what you already said.`;

function sleep(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (signal) {
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      if (signal.aborted) {
        clearTimeout(timer);
        resolve();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
  });
}

/**
 * Splits a response into natural spoken chunks for low-latency streaming over
 * Twilio ConversationRelay.
 */
export function chunkForSpeech(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const words = clean.split(' ');
  const chunks = [];
  for (let i = 0; i < words.length; i += 3) {
    const slice = words.slice(i, i + 3).join(' ');
    chunks.push(i + 3 < words.length ? `${slice} ` : slice);
  }
  return chunks;
}

export class VoiceAgentSession {
  constructor({
    callContext,
    store,
    config,
    tokenDelayMs = 20,
    fetchImpl = fetch,
  }) {
    this.callContext = callContext;
    this.store = store;
    this.config = config;
    this.tokenDelayMs = tokenDelayMs;
    this.fetchImpl = fetchImpl;

    this.history = [];
    this.activeAbort = null;
    this.generationId = 0;
    this.pendingBooking = {
      callerName: callContext?.customParameters?.callerName || null,
      department: null,
      date: null,
      time: null,
      reason: null,
      lastAppointment: null,
    };
  }

  /**
   * Handle barge-in interruption from Twilio ConversationRelay.
   * Cancels any in-flight token stream immediately.
   */
  handleInterrupt(utteranceUntilInterrupt = '') {
    this.generationId += 1;
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
    if (utteranceUntilInterrupt) {
      this.history.push({
        role: 'assistant',
        content: `${utteranceUntilInterrupt} [interrupted by caller]`,
      });
    }
    this.store.recordInterruption(this.callContext.callSid, utteranceUntilInterrupt);
  }

  async handleDtmf(digit, callbacks = {}) {
    const map = {
      '1': 'I pressed 1 for urgent triage.',
      '2': 'I pressed 2 to check appointment availability.',
      '3': 'I pressed 3 to request an SMS confirmation.',
      '0': 'I pressed 0 to speak to a human dispatcher.',
    };
    const prompt = map[String(digit)] || `I pressed keypad digit ${digit}.`;
    return this.handlePrompt(prompt, callbacks);
  }

  /**
   * Process a caller prompt, run any needed tool calls, and stream tokens via onToken.
   */
  async handlePrompt(voicePrompt, { onToken, onToolCall } = {}) {
    const text = String(voicePrompt || '').trim();
    if (!text) return { text: '', interrupted: false, toolCalls: [] };

    // Cancel any previous in-flight generation
    if (this.activeAbort) {
      this.activeAbort.abort();
    }
    const myGenId = ++this.generationId;
    const abortController = new AbortController();
    this.activeAbort = abortController;
    const startedAt = Date.now();

    this.history.push({ role: 'user', content: text });
    this.store.appendTranscript(this.callContext.callSid, {
      role: 'caller',
      text,
    });

    const executedTools = [];
    const runTool = async (name, args) => {
      const { result, record } = await executeTool({
        name,
        args,
        callContext: this.callContext,
        store: this.store,
        config: this.config,
        fetchImpl: this.fetchImpl,
      });
      executedTools.push(record);
      if (onToolCall) onToolCall(record);
      return result;
    };

    let replyText = '';
    const provider = this.config?.llm?.provider || 'fallback';

    try {
      if (provider === 'openai' && this.config?.llm?.openaiApiKey) {
        replyText = await this.#runOpenAI(runTool, abortController.signal);
      } else if (provider === 'gemini' && this.config?.llm?.geminiApiKey) {
        replyText = await this.#runGemini(runTool, abortController.signal);
      } else {
        replyText = await this.#runFallbackEngine(text, runTool);
      }
    } catch (err) {
      if (abortController.signal.aborted || myGenId !== this.generationId) {
        return { text: '', interrupted: true, toolCalls: executedTools };
      }
      // Graceful fallback if external LLM call errors out mid-call
      replyText = await this.#runFallbackEngine(text, runTool);
    }

    if (abortController.signal.aborted || myGenId !== this.generationId) {
      return { text: '', interrupted: true, toolCalls: executedTools };
    }

    const chunks = chunkForSpeech(replyText);
    let emitted = '';
    let firstTokenRecorded = false;

    for (let i = 0; i < chunks.length; i++) {
      if (abortController.signal.aborted || myGenId !== this.generationId) {
        return { text: emitted.trim(), interrupted: true, toolCalls: executedTools };
      }
      const token = chunks[i];
      const isLast = i === chunks.length - 1;
      if (!firstTokenRecorded) {
        firstTokenRecorded = true;
        this.store.recordLatency(this.callContext.callSid, Date.now() - startedAt);
      }
      emitted += token;
      if (onToken) {
        onToken(token, isLast);
      }
      if (!isLast && this.tokenDelayMs > 0) {
        await sleep(this.tokenDelayMs, abortController.signal);
      }
    }

    if (abortController.signal.aborted || myGenId !== this.generationId) {
      return { text: emitted.trim(), interrupted: true, toolCalls: executedTools };
    }

    this.history.push({ role: 'assistant', content: replyText });
    this.store.appendTranscript(this.callContext.callSid, {
      role: 'assistant',
      text: replyText,
    });
    if (this.activeAbort === abortController) {
      this.activeAbort = null;
    }

    return { text: replyText, interrupted: false, toolCalls: executedTools };
  }

  async #runOpenAI(runTool, signal) {
    const messages = [
      { role: 'system', content: SYSTEM_PROMPT },
      ...this.history.slice(-12),
    ];

    const tools = TOOL_DEFINITIONS.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));

    for (let round = 0; round < 3; round++) {
      const res = await this.fetchImpl('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        signal,
        headers: {
          Authorization: `Bearer ${this.config.llm.openaiApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: this.config.llm.openaiModel || 'gpt-4o-mini',
          temperature: 0.3,
          max_tokens: 180,
          messages,
          tools,
        }),
      });

      if (!res.ok) {
        throw new Error(`OpenAI API returned ${res.status}`);
      }
      const data = await res.json();
      const message = data.choices?.[0]?.message;
      if (!message) throw new Error('Empty OpenAI response');

      if (message.tool_calls && message.tool_calls.length > 0) {
        messages.push(message);
        for (const call of message.tool_calls) {
          let parsedArgs = {};
          try {
            parsedArgs = JSON.parse(call.function.arguments || '{}');
          } catch {
            parsedArgs = {};
          }
          const toolResult = await runTool(call.function.name, parsedArgs);
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: JSON.stringify(toolResult),
          });
        }
        continue;
      }

      return (message.content || '').trim();
    }

    return "I've updated your request. Is there anything else I can help you with?";
  }

  async #runGemini(runTool, signal) {
    const model = this.config.llm.geminiModel || 'gemini-2.5-flash';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(this.config.llm.geminiApiKey)}`;

    const contents = this.history.slice(-12).map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    }));

    const functionDeclarations = TOOL_DEFINITIONS.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));

    for (let round = 0; round < 3; round++) {
      const res = await this.fetchImpl(url, {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
          contents,
          tools: [{ functionDeclarations }],
          generationConfig: {
            temperature: 0.3,
            maxOutputTokens: 200,
          },
        }),
      });

      if (!res.ok) {
        throw new Error(`Gemini API returned ${res.status}`);
      }
      const data = await res.json();
      const candidateParts = data.candidates?.[0]?.content?.parts || [];
      const fnCalls = candidateParts.filter((p) => p.functionCall);

      if (fnCalls.length > 0) {
        contents.push({ role: 'model', parts: candidateParts });
        const responseParts = [];
        for (const part of fnCalls) {
          const { name, args } = part.functionCall;
          const toolResult = await runTool(name, args || {});
          responseParts.push({
            functionResponse: {
              name,
              response: { result: toolResult },
            },
          });
        }
        contents.push({ role: 'user', parts: responseParts });
        continue;
      }

      const textOut = candidateParts
        .map((p) => p.text || '')
        .join(' ')
        .trim();
      if (textOut) return textOut;
    }

    return "I've updated your request. Is there anything else I can assist you with?";
  }

  /**
   * Fast, deterministic built-in voice triage & booking engine.
   * Requires zero external API keys and invokes the exact same structured tools.
   */
  async #runFallbackEngine(rawText, runTool) {
    const lower = rawText.toLowerCase();

    // Extract name if caller introduces themselves
    const nameMatch = rawText.match(
      /(?:my name is|this is|i am|i'm|name's)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/i
    );
    if (nameMatch) {
      const candidate = nameMatch[1].trim();
      if (!/^(calling|looking|having|feeling|booking|trying|here|okay|good)$/i.test(candidate)) {
        this.pendingBooking.callerName = candidate;
      }
    }

    // Extract department hints
    if (/dental|tooth|dentist|crown|cavity/.test(lower)) {
      this.pendingBooking.department = 'dental';
    } else if (/urgent|fever|sprain|infection|earache|today/.test(lower)) {
      this.pendingBooking.department = 'urgent';
    } else if (/checkup|physical|general|consultation|follow.?up/.test(lower)) {
      this.pendingBooking.department = 'general';
    }

    // Extract date / time hints
    if (/\btoday\b/.test(lower)) this.pendingBooking.date = 'today';
    else if (/\btomorrow\b/.test(lower)) this.pendingBooking.date = 'tomorrow';

    const timeMatch = rawText.match(/\b(\d{1,2}(?::\d{2})?\s*(?:am|pm))\b/i);
    if (timeMatch) {
      this.pendingBooking.time = timeMatch[1].toUpperCase().replace(/\s+/, ' ');
    }

    // 1. Critical medical emergency triage
    if (
      /chest pain|can't breathe|cannot breathe|trouble breathing|shortness of breath|severe bleeding|stroke|unconscious|heart attack|emergency|pressed 1/.test(
        lower
      )
    ) {
      const isCritical =
        /chest pain|can't breathe|cannot breathe|trouble breathing|severe bleeding|stroke|heart attack/.test(
          lower
        );
      const esc = await runTool('escalate_to_human', {
        urgency: isCritical ? 'critical' : 'high',
        summary: `Urgent caller report: "${rawText}"`,
        caller_phone: this.callContext.from,
      });
      await runTool('send_sms_summary', {
        to: this.callContext.from,
        message: `VoxDispatch Urgent Triage Ticket ${esc.ticket_id}: ${esc.assigned_team} has been alerted. If this is life-threatening, call 911 immediately.`,
      });
      if (isCritical) {
        return `This sounds like a medical emergency. If you are in immediate danger, please hang up and call 911 right away. I have also dispatched our ${esc.assigned_team} under ticket ${esc.ticket_id} and texted you a confirmation.`;
      }
      return `I've escalated your call immediately to our ${esc.assigned_team} under ticket ${esc.ticket_id}. Someone will be with you within ${esc.eta_seconds} seconds, and I've sent an SMS summary to your phone.`;
    }

    // 2. Explicit request for a human / operator
    if (/human|representative|operator|real person|transfer|pressed 0/.test(lower)) {
      const esc = await runTool('escalate_to_human', {
        urgency: 'high',
        summary: `Caller requested live human agent: "${rawText}"`,
        caller_phone: this.callContext.from,
      });
      return `No problem at all. I've created priority ticket ${esc.ticket_id} and notified our ${esc.assigned_team} to join the line right away.`;
    }

    // 3. Explicit SMS confirmation request
    if (/(send|text).*(sms|text|confirmation|summary)|pressed 3/.test(lower)) {
      const appt = this.pendingBooking.lastAppointment;
      const msg = appt
        ? `VoxDispatch Confirmation ${appt.confirmation_code}: ${appt.date} at ${appt.time} with ${appt.provider} (${appt.department}).`
        : 'VoxDispatch Care Clinic: Thank you for calling. Reply HELP or call back anytime to manage your visit.';
      const sms = await runTool('send_sms_summary', {
        to: this.callContext.from,
        message: msg,
      });
      return `Done! I've sent that SMS confirmation to your phone with reference ${sms.sid}. Is there anything else I can help with?`;
    }

    // 4. Booking an appointment (if caller asks to book/schedule/confirm a slot)
    if (
      /book|schedule|reserve|confirm|take the|sign me up|put me down/.test(lower) &&
      (this.pendingBooking.time || this.pendingBooking.callerName || /appointment|visit|slot|checkup|dental/.test(lower))
    ) {
      const callerName = this.pendingBooking.callerName || 'Alex Morgan';
      const department = this.pendingBooking.department || 'general';
      const booked = await runTool('book_appointment', {
        caller_name: callerName,
        caller_phone: this.callContext.from,
        reason: rawText,
        date: this.pendingBooking.date || undefined,
        time: this.pendingBooking.time || undefined,
        department,
      });
      this.pendingBooking.lastAppointment = booked.appointment;

      await runTool('send_sms_summary', {
        to: this.callContext.from,
        message: `VoxDispatch Confirmed (${booked.confirmation_code}): ${booked.appointment.date} at ${booked.appointment.time} with ${booked.appointment.provider}.`,
      });

      return `You're all set, ${booked.appointment.caller_name}. I've booked your ${booked.appointment.department} appointment with ${booked.appointment.provider} on ${booked.appointment.date} at ${booked.appointment.time}. Your confirmation code is ${booked.confirmation_code}, and I just texted the details to your phone.`;
    }

    // 5. Checking availability
    if (
      /available|availability|openings|slots|times|when can i|appointment|pressed 2|see a doctor|dentist/.test(
        lower
      )
    ) {
      const avail = await runTool('check_availability', {
        department: this.pendingBooking.department || '',
        date: this.pendingBooking.date || '',
      });
      const top = avail.slots.slice(0, 3);
      const summary = top
        .map((s) => `${s.date} at ${s.time} with ${s.provider}`)
        .join(', or ');
      return `I checked our live schedule and we have openings on ${summary}. Which time works best for you, and what name should I put on the booking?`;
    }

    // 6. Goodbye / wrap-up
    if (/thank you|thanks|goodbye|bye|that's all|all set/.test(lower)) {
      return `You're very welcome! Thank you for calling VoxDispatch Care Clinic, and have a great rest of your day.`;
    }

    // 7. Default helpful greeting / clarification
    return `I can check open clinic appointments, book a visit with instant SMS confirmation, or connect you to urgent triage right away. Would you like to check available times or speak with urgent triage?`;
  }
}
