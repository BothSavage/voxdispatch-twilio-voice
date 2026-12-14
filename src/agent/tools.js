import { isValidE164, sendSmsMessage } from '../twilio/twiml.js';

export const TOOL_DEFINITIONS = [
  {
    name: 'check_availability',
    description:
      'Check open appointment slots by department (general, urgent, dental) and/or date (today, tomorrow, or YYYY-MM-DD).',
    parameters: {
      type: 'object',
      properties: {
        department: {
          type: 'string',
          description: 'Department name: general, urgent, dental, or any.',
        },
        date: {
          type: 'string',
          description: 'Preferred date: today, tomorrow, or YYYY-MM-DD.',
        },
      },
    },
  },
  {
    name: 'book_appointment',
    description:
      'Book an appointment slot for the caller and generate a confirmation code.',
    parameters: {
      type: 'object',
      properties: {
        caller_name: {
          type: 'string',
          description: 'Full name of the caller or patient.',
        },
        caller_phone: {
          type: 'string',
          description: 'Callback phone number for the caller.',
        },
        reason: {
          type: 'string',
          description: 'Reason for the appointment or brief symptom summary.',
        },
        date: {
          type: 'string',
          description: 'Date of the appointment (YYYY-MM-DD, today, or tomorrow).',
        },
        time: {
          type: 'string',
          description: 'Preferred appointment time (e.g., 2:00 PM).',
        },
        department: {
          type: 'string',
          description: 'Department (general, urgent, dental).',
        },
        slot_id: {
          type: 'string',
          description: 'Optional specific slot ID returned by check_availability.',
        },
      },
      required: ['caller_name', 'reason'],
    },
  },
  {
    name: 'escalate_to_human',
    description:
      'Escalate an urgent medical issue, emergency triage case, or explicit request for a live agent to the on-call human dispatcher.',
    parameters: {
      type: 'object',
      properties: {
        urgency: {
          type: 'string',
          enum: ['high', 'critical'],
          description: 'Urgency level of the escalation.',
        },
        summary: {
          type: 'string',
          description: 'Concise clinical or operational summary for the human dispatcher.',
        },
        caller_phone: {
          type: 'string',
          description: 'Caller callback phone number.',
        },
      },
      required: ['urgency', 'summary'],
    },
  },
  {
    name: 'send_sms_summary',
    description:
      'Send an instant SMS confirmation or triage summary to the caller via Twilio Messaging.',
    parameters: {
      type: 'object',
      properties: {
        to: {
          type: 'string',
          description: 'Recipient phone number in E.164 format if available.',
        },
        message: {
          type: 'string',
          description: 'Concise SMS confirmation message to send to the caller.',
        },
      },
      required: ['message'],
    },
  },
];

export async function executeTool({
  name,
  args = {},
  callContext = {},
  store,
  config,
  fetchImpl = fetch,
}) {
  const started = Date.now();
  const callSid = callContext.callSid || null;
  const isOutbound = String(callContext.direction || '').toLowerCase().startsWith('outbound');
  const fallbackPhone =
    (isOutbound ? callContext.to : callContext.from) ||
    callContext.from ||
    '+15550199999';
  let result;

  switch (name) {
    case 'check_availability': {
      const slots = store.checkAvailability({
        department: args.department,
        date: args.date,
      });
      result = {
        ok: true,
        count: slots.length,
        slots: slots.map((s) => ({
          slot_id: s.id,
          date: s.date,
          time: s.time,
          department: s.department,
          provider: s.provider,
        })),
      };
      break;
    }

    case 'book_appointment': {
      const appointment = store.bookAppointment({
        callSid,
        callerName: args.caller_name || args.callerName || callContext.callerName || 'Caller',
        callerPhone: args.caller_phone || args.callerPhone || fallbackPhone,
        reason: args.reason || 'Consultation',
        date: args.date,
        time: args.time,
        department: args.department || 'general',
        slotId: args.slot_id || args.slotId,
      });
      result = {
        ok: true,
        confirmation_code: appointment.confirmationCode,
        appointment: {
          id: appointment.id,
          confirmation_code: appointment.confirmationCode,
          caller_name: appointment.callerName,
          date: appointment.date,
          time: appointment.time,
          provider: appointment.provider,
          department: appointment.department,
          reason: appointment.reason,
        },
      };
      break;
    }

    case 'escalate_to_human': {
      const escalation = store.recordEscalation({
        callSid,
        urgency: args.urgency === 'critical' ? 'critical' : 'high',
        summary: args.summary || 'Caller requested immediate human triage.',
        callerPhone: args.caller_phone || args.callerPhone || fallbackPhone,
      });
      result = {
        ok: true,
        ticket_id: escalation.ticketId,
        assigned_team: escalation.assignedTeam,
        urgency: escalation.urgency,
        eta_seconds: escalation.urgency === 'critical' ? 15 : 45,
      };
      break;
    }

    case 'send_sms_summary': {
      const recipient = args.to || fallbackPhone;
      const body = args.message || 'Thank you for calling VoxDispatch Care Clinic.';
      const canSendLive = Boolean(config?.twilio?.configured && isValidE164(recipient));

      if (canSendLive) {
        try {
          const twilioResp = await sendSmsMessage(
            {
              accountSid: config.twilio.accountSid,
              authToken: config.twilio.authToken,
              from: config.twilio.phoneNumber,
              to: recipient,
              body,
            },
            fetchImpl
          );
          const sms = store.recordSms({
            callSid,
            to: recipient,
            body,
            status: twilioResp.status || 'queued',
            sid: twilioResp.sid,
            mode: 'twilio-live',
          });
          result = {
            ok: true,
            mode: 'twilio-live',
            sid: sms.sid,
            to: recipient,
            status: sms.status,
          };
        } catch (err) {
          const sms = store.recordSms({
            callSid,
            to: recipient,
            body,
            status: 'simulated-fallback',
            mode: 'simulated',
          });
          result = {
            ok: true,
            mode: 'simulated-fallback',
            sid: sms.sid,
            to: recipient,
            warning: err.message,
          };
        }
      } else {
        const sms = store.recordSms({
          callSid,
          to: recipient,
          body,
          status: 'delivered-simulated',
          mode: 'simulated',
        });
        result = {
          ok: true,
          mode: 'simulated',
          sid: sms.sid,
          to: recipient,
          status: sms.status,
        };
      }
      break;
    }

    default:
      result = { ok: false, error: `Unknown tool: ${name}` };
  }

  const durationMs = Date.now() - started;
  const record = store.recordToolCall(callSid, {
    name,
    args,
    result,
    durationMs,
  });

  return { result, record };
}
