import { createHmac, timingSafeEqual } from 'node:crypto';
import { ApiError } from '../lib/errors.js';

export function waAkgSelected(): boolean {
  return process.env.WHATSAPP_PROVIDER === 'wa-akg';
}

function sessionId(): string {
  const session = process.env.WA_AKG_SESSION_ID || '';
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(session)) {
    throw new ApiError(503, 'integration_error', 'SessÃ£o WA-AKG da Pesmetal nÃ£o configurada');
  }
  return session;
}

export async function sendWaAkgText(number: string, text: string) {
  const base = process.env.WA_AKG_BASE_URL?.replace(/\/+$/, '');
  const apiKey = process.env.WA_AKG_API_KEY;
  if (!base || !apiKey) throw new ApiError(503, 'integration_error', 'WA-AKG nÃ£o configurado');
  const session = sessionId();
  const digits = number.replace(/\D/g, '');
  const body = text.trim();
  if (!/^\d{10,15}$/.test(digits) || !body || body.length > 3000) {
    throw ApiError.validation('NÃºmero ou texto invÃ¡lido para envio pelo WhatsApp');
  }

  const jid = digits + '@s.whatsapp.net';
  const timestamp = String(Date.now());
  const signature = createHmac('sha256', apiKey).update([timestamp, session, jid, body].join('\n')).digest('hex');
  const path = '/api/messages/' + encodeURIComponent(session) + '/' + encodeURIComponent(jid) + '/send';
  const response = await fetch(base + path, {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'x-socio-outbound-at': timestamp,
      'x-socio-outbound-signature': signature,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({ message: { text: body } }),
    signal: AbortSignal.timeout(14000),
  });
  const result = await response.json().catch(() => null) as {
    status?: boolean;
    data?: { key?: { fromMe?: boolean; id?: string; remoteJid?: string } };
  } | null;
  const key = result?.data?.key;
  if (!response.ok || result?.status !== true || key?.fromMe !== true
    || typeof key.id !== 'string' || !key.id || (key.remoteJid && key.remoteJid !== jid)) {
    throw ApiError.integration('O WA-AKG nÃ£o confirmou o envio da mensagem');
  }
  return { key };
}

export function readWaAkgEvent(raw: Buffer, signature: string | undefined) {
  const secret = process.env.WA_AKG_WEBHOOK_SECRET || '';
  if (secret.length < 40) throw new ApiError(503, 'integration_error', 'Webhook WA-AKG nÃ£o configurado');
  const expected = Buffer.from('sha256=' + createHmac('sha256', secret).update(raw).digest('hex'));
  const provided = Buffer.from(signature || '');
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    throw ApiError.unauthorized('Assinatura do webhook invÃ¡lida');
  }

  let payload;
  try { payload = JSON.parse(raw.toString('utf8')); }
  catch { throw ApiError.validation('Evento WA-AKG invÃ¡lido'); }
  if (payload?.event !== 'message.received' || payload.sessionId !== sessionId()) return null;

  const data = payload.data;
  const jid = data?.key?.remoteJid || data?.from;
  const providerId = data?.key?.id || data?.id;
  const text = typeof data?.content === 'string' ? data.content : data?.content?.text;
  if (data?.isGroup || data?.fromMe || data?.key?.fromMe ||
    typeof jid !== 'string' || !/^\d{10,15}@s\.whatsapp\.net$/.test(jid) ||
    typeof providerId !== 'string' || !/^[\w-]{5,150}$/.test(providerId) ||
    typeof text !== 'string' || !text.trim()) return null;

  return {
    event: 'messages.upsert',
    instance: payload.sessionId,
    data: { key: { id: providerId, remoteJid: jid }, message: { conversation: text }, pushName: data.pushName },
  };
}
