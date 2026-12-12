import fs from 'node:fs';
import path from 'node:path';

/**
 * Lightweight zero-dependency .env loader.
 * Does not override environment variables already set in process.env.
 */
export function loadDotEnv(envPath = path.resolve(process.cwd(), '.env')) {
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}

export function getConfig(env = process.env) {
  const providerPref = (env.LLM_PROVIDER || 'auto').toLowerCase();
  let activeProvider = 'fallback';

  if (providerPref === 'openai' && env.OPENAI_API_KEY) {
    activeProvider = 'openai';
  } else if (providerPref === 'gemini' && env.GEMINI_API_KEY) {
    activeProvider = 'gemini';
  } else if (providerPref === 'auto') {
    if (env.OPENAI_API_KEY) activeProvider = 'openai';
    else if (env.GEMINI_API_KEY) activeProvider = 'gemini';
    else activeProvider = 'fallback';
  }

  return {
    port: Number(env.PORT || 3000),
    host: env.HOST || '0.0.0.0',
    publicUrl: (env.PUBLIC_URL || '').replace(/\/+$/, ''),
    twilio: {
      accountSid: env.TWILIO_ACCOUNT_SID || '',
      authToken: env.TWILIO_AUTH_TOKEN || '',
      phoneNumber: env.TWILIO_PHONE_NUMBER || '',
      configured: Boolean(
        env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_PHONE_NUMBER
      ),
    },
    llm: {
      provider: activeProvider,
      openaiApiKey: env.OPENAI_API_KEY || '',
      openaiModel: env.OPENAI_MODEL || 'gpt-4o-mini',
      geminiApiKey: env.GEMINI_API_KEY || '',
      geminiModel: env.GEMINI_MODEL || 'gemini-2.5-flash',
    },
    relay: {
      voice: env.RELAY_VOICE || 'Google.en-US-Chirp3-HD-Aoede',
      language: env.RELAY_LANGUAGE || 'en-US',
      welcomeGreeting:
        env.RELAY_WELCOME_GREETING ||
        "Hello, thank you for calling VoxDispatch Care Clinic. I'm your AI receptionist. How can I help you today?",
    },
  };
}
