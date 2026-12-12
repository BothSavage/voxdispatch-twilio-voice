import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';

function formatIsoDate(offsetDays = 0) {
  const date = new Date(Date.now() + offsetDays * 86400000);
  return date.toISOString().slice(0, 10);
}

export class MemoryStore extends EventEmitter {
  constructor() {
    super();
    this.calls = new Map();
    this.appointments = [];
    this.escalations = [];
    this.smsLog = [];
    this.slots = this.#createInitialSlots();
  }

  #createInitialSlots() {
    const today = formatIsoDate(0);
    const tomorrow = formatIsoDate(1);
    const dayAfter = formatIsoDate(2);
    return [
      { id: 'slot-1', date: today, time: '10:30 AM', department: 'general', provider: 'Dr. Maya Lin', available: true },
      { id: 'slot-2', date: today, time: '2:00 PM', department: 'general', provider: 'Dr. Maya Lin', available: true },
      { id: 'slot-3', date: today, time: '4:15 PM', department: 'urgent', provider: 'Dr. Devon Brooks', available: true },
      { id: 'slot-4', date: tomorrow, time: '9:00 AM', department: 'general', provider: 'Dr. Maya Lin', available: true },
      { id: 'slot-5', date: tomorrow, time: '11:30 AM', department: 'dental', provider: 'Dr. Elena Rostova', available: true },
      { id: 'slot-6', date: tomorrow, time: '3:00 PM', department: 'urgent', provider: 'Dr. Devon Brooks', available: true },
      { id: 'slot-7', date: dayAfter, time: '10:00 AM', department: 'general', provider: 'Dr. Maya Lin', available: true },
      { id: 'slot-8', date: dayAfter, time: '1:30 PM', department: 'dental', provider: 'Dr. Elena Rostova', available: true },
    ];
  }

  emitUpdate(type, payload) {
    this.emit('update', {
      type,
      timestamp: new Date().toISOString(),
      payload,
    });
  }

  startCall({
    callSid,
    from = 'Unknown',
    to = 'VoxDispatch',
    direction = 'inbound',
    source = 'twilio',
    customParameters = {},
  }) {
    const sid = callSid || `SIM-${crypto.randomBytes(6).toString('hex')}`;
    const existing = this.calls.get(sid);
    if (existing) return existing;

    const call = {
      callSid: sid,
      from,
      to,
      direction,
      source,
      status: 'active',
      startedAt: new Date().toISOString(),
      endedAt: null,
      customParameters,
      interruptions: 0,
      firstTokenLatenciesMs: [],
      transcript: [],
      toolCalls: [],
      escalated: false,
      urgency: 'routine',
    };
    this.calls.set(sid, call);
    this.emitUpdate('call.started', call);
    return call;
  }

  endCall(callSid, reason = 'completed') {
    const call = this.calls.get(callSid);
    if (!call) return null;
    if (call.status !== 'ended') {
      call.status = 'ended';
      call.endReason = reason;
      call.endedAt = new Date().toISOString();
      this.emitUpdate('call.ended', call);
    }
    return call;
  }

  appendTranscript(callSid, entry) {
    const call = this.calls.get(callSid);
    if (!call) return null;
    const record = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      ...entry,
    };
    call.transcript.push(record);
    this.emitUpdate('call.transcript', { callSid, entry: record });
    return record;
  }

  recordInterruption(callSid, utteranceUntilInterrupt = '') {
    const call = this.calls.get(callSid);
    if (!call) return null;
    call.interruptions += 1;
    const entry = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      role: 'system',
      type: 'interrupt',
      text: utteranceUntilInterrupt
        ? `Caller barged in after: "${utteranceUntilInterrupt}"`
        : 'Caller barged in (speech interrupted)',
    };
    call.transcript.push(entry);
    this.emitUpdate('call.interrupt', {
      callSid,
      interruptions: call.interruptions,
      entry,
    });
    return entry;
  }

  recordLatency(callSid, latencyMs) {
    const call = this.calls.get(callSid);
    if (!call || typeof latencyMs !== 'number') return;
    call.firstTokenLatenciesMs.push(Math.round(latencyMs));
  }

  recordToolCall(callSid, { name, args, result, durationMs = 0 }) {
    const call = this.calls.get(callSid);
    const record = {
      id: crypto.randomUUID(),
      callSid,
      timestamp: new Date().toISOString(),
      name,
      args,
      result,
      durationMs,
    };
    if (call) {
      call.toolCalls.push(record);
    }
    this.emitUpdate('call.tool', record);
    return record;
  }

  checkAvailability({ department = '', date = '' } = {}) {
    const deptNorm = String(department || '').trim().toLowerCase();
    const dateNorm = String(date || '').trim().toLowerCase();
    const today = formatIsoDate(0);
    const tomorrow = formatIsoDate(1);

    let targetDate = '';
    if (dateNorm === 'today') targetDate = today;
    else if (dateNorm === 'tomorrow') targetDate = tomorrow;
    else if (/^\d{4}-\d{2}-\d{2}$/.test(dateNorm)) targetDate = dateNorm;

    const matches = this.slots.filter((slot) => {
      if (!slot.available) return false;
      if (deptNorm && deptNorm !== 'any' && !slot.department.includes(deptNorm)) {
        return false;
      }
      if (targetDate && slot.date !== targetDate) {
        return false;
      }
      return true;
    });

    return matches.length > 0 ? matches : this.slots.filter((s) => s.available).slice(0, 4);
  }

  bookAppointment({
    callSid,
    callerName,
    callerPhone,
    reason,
    date,
    time,
    department = 'general',
    slotId,
  }) {
    let slot = null;
    if (slotId) {
      slot = this.slots.find((s) => s.id === slotId && s.available);
    }
    if (!slot && date && time) {
      slot = this.slots.find(
        (s) =>
          s.available &&
          s.date === date &&
          s.time.toLowerCase() === String(time).toLowerCase()
      );
    }
    if (!slot && time) {
      slot = this.slots.find(
        (s) => s.available && s.time.toLowerCase().includes(String(time).toLowerCase())
      );
    }
    if (!slot) {
      const deptNorm = String(department || '').toLowerCase();
      slot =
        this.slots.find((s) => s.available && s.department === deptNorm) ||
        this.slots.find((s) => s.available);
    }

    if (slot) {
      slot.available = false;
    }

    const confirmationCode = `VD-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    const appointment = {
      id: crypto.randomUUID(),
      confirmationCode,
      callSid: callSid || null,
      callerName: callerName || 'Caller',
      callerPhone: callerPhone || 'Unknown',
      reason: reason || 'General consultation',
      department: slot?.department || department || 'general',
      provider: slot?.provider || 'Dr. Maya Lin',
      date: slot?.date || date || formatIsoDate(0),
      time: slot?.time || time || '2:00 PM',
      status: 'confirmed',
      createdAt: new Date().toISOString(),
    };

    this.appointments.unshift(appointment);
    this.emitUpdate('appointment.created', appointment);
    return appointment;
  }

  recordEscalation({ callSid, urgency = 'high', summary, callerPhone }) {
    const escalation = {
      id: crypto.randomUUID(),
      ticketId: `ESC-${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
      callSid: callSid || null,
      urgency,
      summary: summary || 'Caller requested immediate human assistance',
      callerPhone: callerPhone || 'Unknown',
      assignedTeam: urgency === 'critical' ? 'Emergency Dispatch Nurse' : 'On-Call Triage Coordinator',
      status: 'dispatched',
      createdAt: new Date().toISOString(),
    };

    const call = callSid ? this.calls.get(callSid) : null;
    if (call) {
      call.escalated = true;
      call.urgency = urgency;
    }

    this.escalations.unshift(escalation);
    this.emitUpdate('escalation.created', escalation);
    return escalation;
  }

  recordSms({ callSid, to, body, status, sid, mode }) {
    const sms = {
      id: crypto.randomUUID(),
      callSid: callSid || null,
      to,
      body,
      status,
      sid: sid || `SM-SIM-${crypto.randomBytes(4).toString('hex')}`,
      mode: mode || 'simulated',
      createdAt: new Date().toISOString(),
    };
    this.smsLog.unshift(sms);
    this.emitUpdate('sms.sent', sms);
    return sms;
  }

  getSnapshot() {
    const calls = Array.from(this.calls.values()).sort(
      (a, b) => new Date(b.startedAt) - new Date(a.startedAt)
    );
    const allLatencies = calls.flatMap((c) => c.firstTokenLatenciesMs);
    const avgLatencyMs = allLatencies.length
      ? Math.round(allLatencies.reduce((sum, n) => sum + n, 0) / allLatencies.length)
      : 0;

    return {
      stats: {
        totalCalls: calls.length,
        activeCalls: calls.filter((c) => c.status === 'active').length,
        appointmentsCount: this.appointments.length,
        escalationsCount: this.escalations.length,
        smsCount: this.smsLog.length,
        avgFirstTokenLatencyMs: avgLatencyMs,
      },
      calls,
      appointments: this.appointments,
      escalations: this.escalations,
      smsLog: this.smsLog,
      availableSlots: this.slots.filter((s) => s.available),
    };
  }
}
