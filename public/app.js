(() => {
  const state = {
    snapshot: null,
    selectedCallSid: null,
    ws: null,
    simCallSid: null,
    speakingBuffer: '',
    isSpeaking: false,
    recognition: null,
  };

  const els = {
    pillSse: document.getElementById('pill-sse'),
    pillLlm: document.getElementById('pill-llm'),
    pillTwilio: document.getElementById('pill-twilio'),
    kpiActive: document.getElementById('kpi-active'),
    kpiAppt: document.getElementById('kpi-appointments'),
    kpiEsc: document.getElementById('kpi-escalations'),
    kpiSms: document.getElementById('kpi-sms'),
    kpiLatency: document.getElementById('kpi-latency'),
    simState: document.getElementById('sim-state'),
    btnStart: document.getElementById('btn-start-call'),
    btnInterrupt: document.getElementById('btn-interrupt'),
    btnEnd: document.getElementById('btn-end-call'),
    btnMic: document.getElementById('btn-mic'),
    chkTts: document.getElementById('chk-tts'),
    simForm: document.getElementById('sim-form'),
    simInput: document.getElementById('sim-input'),
    btnSend: document.getElementById('btn-send'),
    simLiveText: document.getElementById('sim-live-text'),
    wireLog: document.getElementById('wire-log'),
    callSelect: document.getElementById('call-select'),
    callMeta: document.getElementById('call-meta'),
    transcriptList: document.getElementById('transcript-list'),
    toolList: document.getElementById('tool-list'),
    appointmentsList: document.getElementById('appointments-list'),
    escalationsList: document.getElementById('escalations-list'),
    smsList: document.getElementById('sms-list'),
    tabCountAppt: document.getElementById('tab-count-appt'),
    tabCountEsc: document.getElementById('tab-count-esc'),
    outboundForm: document.getElementById('outbound-form'),
    outboundPhone: document.getElementById('outbound-phone'),
    outboundName: document.getElementById('outbound-name'),
    outboundStatus: document.getElementById('outbound-status'),
  };

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function appendWireLog(dir, msg) {
    const time = new Date().toLocaleTimeString();
    const line = `[${time}] ${dir} ${JSON.stringify(msg)}\n`;
    els.wireLog.textContent = (line + els.wireLog.textContent).slice(0, 6000);
  }

  function setSimBadge(label, cls) {
    els.simState.textContent = label;
    els.simState.className = `badge ${cls}`;
  }

  function speakText(text) {
    if (!els.chkTts.checked || !('speechSynthesis' in window)) return;
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      utter.rate = 1.05;
      window.speechSynthesis.speak(utter);
    } catch {
      // ignore TTS failures
    }
  }

  function stopTts() {
    if ('speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
  }

  function updateSimControls(connected) {
    els.btnStart.disabled = connected;
    els.btnEnd.disabled = !connected;
    els.btnInterrupt.disabled = !connected;
    els.simInput.disabled = !connected;
    els.btnSend.disabled = !connected;
    els.btnMic.disabled = !connected || !('webkitSpeechRecognition' in window || 'SpeechRecognition' in window);
    document.querySelectorAll('.dtmf-btn').forEach((b) => {
      b.disabled = !connected;
    });
  }

  function startSimulatedCall() {
    if (state.ws) return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/ws/conversation-relay`);
    state.ws = ws;
    state.simCallSid = `SIM-${Math.random().toString(16).slice(2, 10).toUpperCase()}`;
    state.speakingBuffer = '';

    ws.addEventListener('open', () => {
      setSimBadge('Connected', 'badge-live');
      updateSimControls(true);
      const setupFrame = {
        type: 'setup',
        callSid: state.simCallSid,
        sessionId: `VX-${Date.now()}`,
        from: '+14155550199',
        to: '+15550001234',
        direction: 'inbound',
        customParameters: { client: 'simulator' },
      };
      ws.send(JSON.stringify(setupFrame));
      appendWireLog('OUT ->', setupFrame);
      state.selectedCallSid = state.simCallSid;
      els.simInput.focus();
    });

    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      appendWireLog('IN  <-', msg);

      if (msg.type === 'session_ready') {
        els.simLiveText.textContent = msg.welcomeGreeting;
        speakText(msg.welcomeGreeting);
        refreshSnapshot();
      } else if (msg.type === 'text') {
        if (!state.isSpeaking) {
          state.isSpeaking = true;
          state.speakingBuffer = '';
          setSimBadge('Agent Speaking', 'badge-speaking');
        }
        state.speakingBuffer += msg.token || '';
        els.simLiveText.textContent = state.speakingBuffer;
        if (msg.last) {
          state.isSpeaking = false;
          setSimBadge('Listening', 'badge-live');
          speakText(state.speakingBuffer);
        }
      } else if (msg.type === 'interrupted') {
        state.isSpeaking = false;
        stopTts();
        setSimBadge('Interrupted', 'badge-interrupted');
      }
    });

    ws.addEventListener('close', () => {
      state.ws = null;
      state.isSpeaking = false;
      stopTts();
      setSimBadge('Idle', 'badge-idle');
      updateSimControls(false);
      refreshSnapshot();
    });
  }

  function endSimulatedCall() {
    if (state.ws) {
      state.ws.close();
      state.ws = null;
    }
  }

  function sendPrompt(text) {
    const clean = String(text || '').trim();
    if (!clean) return;
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      startSimulatedCall();
      setTimeout(() => sendPrompt(clean), 250);
      return;
    }
    if (state.isSpeaking) {
      triggerInterrupt();
    }
    state.speakingBuffer = '';
    const frame = {
      type: 'prompt',
      voicePrompt: clean,
      lang: 'en-US',
      last: true,
    };
    state.ws.send(JSON.stringify(frame));
    appendWireLog('OUT ->', frame);
  }

  function triggerInterrupt() {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
    stopTts();
    const frame = {
      type: 'interrupt',
      utteranceUntilInterrupt: state.speakingBuffer.trim() || '(mid-response)',
      durationUntilInterruptMs: 650,
    };
    state.ws.send(JSON.stringify(frame));
    appendWireLog('OUT ->', frame);
    state.isSpeaking = false;
    setSimBadge('Interrupted', 'badge-interrupted');
  }

  function sendDtmf(digit) {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
    const frame = { type: 'dtmf', digit: String(digit) };
    state.ws.send(JSON.stringify(frame));
    appendWireLog('OUT ->', frame);
  }

  function renderSnapshot(data) {
    state.snapshot = data;
    const stats = data.stats || {};
    els.kpiActive.textContent = stats.activeCalls ?? 0;
    els.kpiAppt.textContent = stats.appointmentsCount ?? 0;
    els.kpiEsc.textContent = stats.escalationsCount ?? 0;
    els.kpiSms.textContent = stats.smsCount ?? 0;
    els.kpiLatency.textContent = `${stats.avgFirstTokenLatencyMs ?? 0} ms`;
    els.tabCountAppt.textContent = stats.appointmentsCount ?? 0;
    els.tabCountEsc.textContent = (stats.escalationsCount ?? 0) + (stats.smsCount ?? 0);

    if (data.capabilities) {
      els.pillLlm.textContent = `LLM: ${data.capabilities.llmProvider}`;
      els.pillTwilio.textContent = data.capabilities.twilioConfigured
        ? 'Twilio: Live Enabled'
        : 'Twilio: Simulator Mode';
      els.pillTwilio.className = data.capabilities.twilioConfigured
        ? 'pill pill-ok'
        : 'pill pill-muted';
    }

    const calls = data.calls || [];
    if (!state.selectedCallSid && calls.length > 0) {
      state.selectedCallSid = calls[0].callSid;
    }

    els.callSelect.innerHTML = calls.length
      ? calls
          .map(
            (c) =>
              `<option value="${escapeHtml(c.callSid)}" ${c.callSid === state.selectedCallSid ? 'selected' : ''}>${escapeHtml(c.callSid)} (${escapeHtml(c.status)} · ${escapeHtml(c.source)})</option>`
          )
          .join('')
      : '<option value="">No calls recorded yet</option>';

    const activeCall = calls.find((c) => c.callSid === state.selectedCallSid) || calls[0];
    if (activeCall) {
      els.callMeta.textContent = `${activeCall.direction} · ${activeCall.from} · ${activeCall.interruptions} barge-ins`;
      renderTranscript(activeCall);
      renderTools(activeCall);
    }

    renderAppointments(data.appointments || []);
    renderEscalations(data.escalations || []);
    renderSms(data.smsLog || []);
  }

  function renderTranscript(call) {
    if (!call.transcript || call.transcript.length === 0) {
      els.transcriptList.innerHTML = '<div class="empty-state">Waiting for caller utterance...</div>';
      return;
    }
    els.transcriptList.innerHTML = call.transcript
      .map((item) => {
        const cls =
          item.role === 'caller'
            ? 'bubble-caller'
            : item.role === 'assistant'
              ? 'bubble-assistant'
              : 'bubble-system';
        const label =
          item.role === 'caller' ? 'Caller' : item.role === 'assistant' ? 'VoxDispatch AI' : 'Event';
        const time = new Date(item.timestamp).toLocaleTimeString();
        return `
          <div class="bubble ${cls}">
            <div class="bubble-meta"><strong>${label}</strong><span>${time}</span></div>
            <div>${escapeHtml(item.text)}</div>
          </div>`;
      })
      .join('');
    els.transcriptList.scrollTop = els.transcriptList.scrollHeight;
  }

  function renderTools(call) {
    if (!call.toolCalls || call.toolCalls.length === 0) {
      els.toolList.innerHTML = '<div class="empty-state">No tool calls invoked on this call yet.</div>';
      return;
    }
    els.toolList.innerHTML = call.toolCalls
      .slice()
      .reverse()
      .map(
        (t) => `
          <div class="tool-card">
            <div class="tool-card-head">
              <span class="tool-name">${escapeHtml(t.name)}()</span>
              <span class="call-meta">${t.durationMs} ms</span>
            </div>
            <pre class="tool-json">${escapeHtml(JSON.stringify({ args: t.args, result: t.result }, null, 2))}</pre>
          </div>`
      )
      .join('');
  }

  function renderAppointments(items) {
    if (!items.length) {
      els.appointmentsList.innerHTML = '<div class="empty-state">No appointments booked yet.</div>';
      return;
    }
    els.appointmentsList.innerHTML = items
      .map(
        (a) => `
          <div class="data-card">
            <div class="tool-card-head">
              <strong>${escapeHtml(a.callerName)} · ${escapeHtml(a.confirmationCode)}</strong>
              <span class="badge badge-live">${escapeHtml(a.status)}</span>
            </div>
            <div>${escapeHtml(a.date)} at ${escapeHtml(a.time)} with <strong>${escapeHtml(a.provider)}</strong> (${escapeHtml(a.department)})</div>
            <div class="call-meta">Reason: ${escapeHtml(a.reason)} · Phone: ${escapeHtml(a.callerPhone)}</div>
          </div>`
      )
      .join('');
  }

  function renderEscalations(items) {
    if (!items.length) {
      els.escalationsList.innerHTML = '<div class="empty-state">No escalations dispatched.</div>';
      return;
    }
    els.escalationsList.innerHTML = items
      .map(
        (e) => `
          <div class="data-card">
            <div class="tool-card-head">
              <strong>${escapeHtml(e.ticketId)} · ${escapeHtml(e.assignedTeam)}</strong>
              <span class="badge badge-interrupted">${escapeHtml(e.urgency)}</span>
            </div>
            <div>${escapeHtml(e.summary)}</div>
            <div class="call-meta">Caller: ${escapeHtml(e.callerPhone)} · ${new Date(e.createdAt).toLocaleTimeString()}</div>
          </div>`
      )
      .join('');
  }

  function renderSms(items) {
    if (!items.length) {
      els.smsList.innerHTML = '<div class="empty-state">No SMS confirmations sent yet.</div>';
      return;
    }
    els.smsList.innerHTML = items
      .map(
        (s) => `
          <div class="data-card">
            <div class="tool-card-head">
              <strong>To: ${escapeHtml(s.to)}</strong>
              <span class="badge badge-speaking">${escapeHtml(s.mode)}</span>
            </div>
            <div>${escapeHtml(s.body)}</div>
            <div class="call-meta">SID: ${escapeHtml(s.sid)} · ${new Date(s.createdAt).toLocaleTimeString()}</div>
          </div>`
      )
      .join('');
  }

  async function refreshSnapshot() {
    try {
      const res = await fetch('/api/calls');
      const data = await res.json();
      renderSnapshot(data);
    } catch {
      // ignore transient network errors
    }
  }

  function connectSse() {
    const es = new EventSource('/api/events');
    es.onopen = () => {
      els.pillSse.textContent = 'Live Stream Connected';
      els.pillSse.className = 'pill pill-ok';
    };
    es.onmessage = () => {
      refreshSnapshot();
    };
    es.onerror = () => {
      els.pillSse.textContent = 'Reconnecting...';
      els.pillSse.className = 'pill pill-muted';
    };
  }

  // Event wiring
  els.btnStart.addEventListener('click', startSimulatedCall);
  els.btnEnd.addEventListener('click', endSimulatedCall);
  els.btnInterrupt.addEventListener('click', triggerInterrupt);

  els.simForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const val = els.simInput.value.trim();
    if (!val) return;
    els.simInput.value = '';
    sendPrompt(val);
  });

  document.querySelectorAll('.chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      sendPrompt(chip.dataset.prompt);
    });
  });

  document.querySelectorAll('.dtmf-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      sendDtmf(btn.dataset.digit);
    });
  });

  els.callSelect.addEventListener('change', () => {
    state.selectedCallSid = els.callSelect.value;
    if (state.snapshot) renderSnapshot(state.snapshot);
  });

  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
      document.querySelectorAll('.tab-content').forEach((c) => c.classList.remove('active'));
      tab.classList.add('active');
      document.getElementById(`tab-${tab.dataset.tab}`).classList.add('active');
    });
  });

  els.btnMic.addEventListener('click', () => {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) return;
    const rec = new SpeechRec();
    rec.lang = 'en-US';
    rec.interimResults = false;
    rec.onstart = () => {
      els.btnMic.textContent = 'Listening...';
    };
    rec.onresult = (event) => {
      const transcript = event.results?.[0]?.[0]?.transcript;
      if (transcript) sendPrompt(transcript);
    };
    rec.onend = () => {
      els.btnMic.textContent = 'Mic Input';
    };
    rec.start();
  });

  els.outboundForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const to = els.outboundPhone.value.trim();
    const callerName = els.outboundName.value.trim();
    els.outboundStatus.className = 'status-box hidden';

    try {
      const res = await fetch('/api/outbound-call', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ to, callerName }),
      });
      const data = await res.json();
      if (res.ok && data.ok) {
        els.outboundStatus.textContent = `Call initiated! SID: ${data.callSid} (status: ${data.status}). Answer your phone to speak with VoxDispatch.`;
        els.outboundStatus.className = 'status-box ok';
        refreshSnapshot();
      } else {
        els.outboundStatus.textContent = data.error || 'Unable to place outbound call.';
        els.outboundStatus.className = 'status-box err';
      }
    } catch (err) {
      els.outboundStatus.textContent = `Request failed: ${err.message}`;
      els.outboundStatus.className = 'status-box err';
    }
  });

  refreshSnapshot();
  connectSse();
})();
