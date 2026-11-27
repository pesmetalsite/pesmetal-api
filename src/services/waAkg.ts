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
export function waAkgSession(): string { return sessionId(); }

async function gateway(path: string, body?: FormData | Record<string, unknown>): Promise<any> {
  const base = process.env.WA_AKG_BASE_URL?.replace(/\/+$/, '');
  const key = process.env.WA_AKG_API_KEY;
  if (!base || !key) throw new ApiError(503, 'integration_error', 'WA-AKG não configurado');
  const multipart = body instanceof FormData;
  const response = await fetch(base + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-api-key': key, accept: 'application/json', ...(multipart ? {} : { 'content-type': 'application/json' }) },
    body: multipart ? body : body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(multipart ? 40000 : 15000),
  });
  if (response.status === 404) throw ApiError.notFound('Recurso WA-AKG');
  const result: any = await response.json().catch(() => null);
  if (!response.ok || !result || result.status === false) throw ApiError.integration('Falha na comunicação com WA-AKG');
  return result;
}

function sessionPath(): string { return '/api/sessions/' + encodeURIComponent(sessionId()); }

export async function waAkgStatus() {
  const { data } = await gateway(sessionPath());
  if (data?.sessionId !== sessionId()) throw ApiError.integration('Sessão WA-AKG divergente');
  const status = String(data.status || '').toUpperCase();
  return status === 'CONNECTED' ? 'open' : /CONNECTING|QR|PAIR/.test(status) ? 'connecting' : 'close';
}

export async function provisionWaAkg() {
  try { await waAkgStatus(); }
  catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error;
    await gateway('/api/sessions', { name: 'Pesmetal', sessionId: sessionId() });
  }
}

export async function waAkgQr() {
  let state = await waAkgStatus();
  if (state === 'open') return { status: 'connected', state, qr: null };
  if (state === 'close') {
    await gateway(sessionPath() + '/start', {});
    state = 'connecting';
  }
  try {
    const { base64 } = await gateway(sessionPath() + '/qr');
    if (typeof base64 !== 'string' || base64.length > 75000 || !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(base64)) {
      throw ApiError.integration('QR Code WA-AKG inválido');
    }
    return { status: 'connecting', state, qr: base64 };
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error;
    return { status: 'waiting', state, qr: null };
  }
}

export async function waAkgWebhook(url: string) {
  const secret = process.env.WA_AKG_WEBHOOK_SECRET || '';
  if (secret.length < 40) throw new ApiError(503, 'integration_error', 'Webhook WA-AKG não configurado');
  const path = '/api/webhooks/' + encodeURIComponent(sessionId());
  const { data } = await gateway(path);
  if (!Array.isArray(data)) throw ApiError.integration('WA-AKG retornou configuração de webhook inválida');
  if (!data.some(hook => hook.isActive && hook.url === url && hook.events?.includes('message.received'))) {
    await gateway(path, { name: 'Pesmetal CRM', url, secret, events: ['message.received'] });
  }
}

const privateJid = /^\d{10,15}@s\.whatsapp\.net$/;

export async function waAkgChats() {
  const { data } = await gateway('/api/chat/' + encodeURIComponent(sessionId()));
  if (!Array.isArray(data)) throw ApiError.integration('WA-AKG retornou lista de conversas inválida');
  return data.filter(chat => privateJid.test(chat?.jid)).slice(0, 50).map(chat => ({ ...chat, remoteJid: chat.jid }));
}

export async function waAkgHistory(jid: string | undefined, limit: number) {
  if (!jid || !privateJid.test(jid)) return [];
  const records = [];
  for (let page = 1; page <= 4 && records.length < limit; page += 1) {
    const query = new URLSearchParams({ jid, limit: '100', page: String(page) });
    const { data } = await gateway('/api/messages/' + encodeURIComponent(sessionId()) + '/search?' + query);
    if (!Array.isArray(data)) throw ApiError.integration('WA-AKG retornou histórico inválido');
    for (const row of data) {
      if (row?.remoteJid !== jid || typeof row.id !== 'string' || typeof row.content !== 'string' || !row.content.trim()
        || /audio|image|video|sticker|document|contact|location|reaction|protocol|poll/i.test(String(row.type || ''))) continue;
      const rawTime = Number(row.timestamp);
      const timestamp = Number.isFinite(rawTime) ? rawTime : Date.parse(row.timestamp);
      if (!Number.isFinite(timestamp) || timestamp <= 0 || timestamp > 8640000000000000) continue;
      records.push({
        key: { remoteJid: jid, id: row.id, fromMe: row.fromMe === true },
        message: { conversation: row.content }, timestamp, pushName: row.pushName,
      });
    }
    if (data.length < 100) break;
  }
  return records.slice(0, limit);
}

export async function waAkgMedia(input: { number: string; media: string; mediaType: string; fileName?: string; caption?: string }) {
  const jid = input.number.replace(/\D/g, '') + '@s.whatsapp.net';
  if (!privateJid.test(jid)) throw ApiError.validation('Telefone inválido');
  const bytes = Buffer.from(input.media, 'base64');
  if (!bytes.length || bytes.length > 15 * 1024 * 1024) throw ApiError.validation('Arquivo inválido ou acima de 15 MB');
  const form = new FormData();
  form.set('type', input.mediaType);
  const mime = input.mediaType === 'document' && input.fileName?.endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream';
  form.set('file', new Blob([Uint8Array.from(bytes)], { type: mime }), input.fileName || 'arquivo');
  if (input.caption) form.set('caption', input.caption);
  const reply = await gateway('/api/messages/' + encodeURIComponent(sessionId()) + '/' + encodeURIComponent(jid) + '/media', form);
  if (reply.status !== true) throw ApiError.integration('O WA-AKG não confirmou o envio do arquivo');
  return { key: reply.data?.key || null };
}
