import { createHmac, timingSafeEqual } from 'node:crypto';
import { ApiError } from '../lib/errors.js';

const SESSION_RE = /^[A-Za-z0-9_-]{6,64}$/;

export function waAkgSelected(): boolean {
  return process.env.WHATSAPP_PROVIDER === 'wa-akg';
}

function sessionId(): string {
  const session = process.env.WA_AKG_SESSION_ID || '';
  if (!SESSION_RE.test(session)) {
    throw new ApiError(503, 'integration_error', 'Sessão WA-AKG da Pesmetal não configurada');
  }
  return session;
}

/** Sessão explícita (por conexão) ou a padrão do ambiente. */
export function resolveSession(name?: string): string {
  return name && SESSION_RE.test(name) ? name : sessionId();
}

export async function sendWaAkgText(number: string, text: string, sessionName?: string) {
  const base = process.env.WA_AKG_BASE_URL?.replace(/\/+$/, '');
  const apiKey = process.env.WA_AKG_API_KEY;
  if (!base || !apiKey) throw new ApiError(503, 'integration_error', 'WA-AKG não configurado');
  const session = resolveSession(sessionName);
  const raw = String(number || '').trim();
  const isLid = lidJid.test(raw);
  const digits = raw.replace(/\D/g, '');
  const body = text.trim();
  if ((!isLid && !/^\d{10,15}$/.test(digits)) || !body || body.length > 3000) {
    throw ApiError.validation('Número ou texto inválido para envio pelo WhatsApp');
  }

  const jid = isLid ? raw : digits + '@s.whatsapp.net';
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
    throw ApiError.integration('O WA-AKG não confirmou o envio da mensagem');
  }
  return { key };
}

export function readWaAkgEvent(raw: Buffer, signature: string | undefined) {
  const secret = process.env.WA_AKG_WEBHOOK_SECRET || '';
  if (secret.length < 40) throw new ApiError(503, 'integration_error', 'Webhook WA-AKG não configurado');
  const expected = Buffer.from('sha256=' + createHmac('sha256', secret).update(raw).digest('hex'));
  const provided = Buffer.from(signature || '');
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    throw ApiError.unauthorized('Assinatura do webhook inválida');
  }

  let payload;
  try { payload = JSON.parse(raw.toString('utf8')); }
  catch { throw ApiError.validation('Evento WA-AKG inválido'); }
  // Qualquer sessão da conta pode entregar eventos; o roteamento por instância
  // acontece em webhook.ts através de payload.sessionId.
  if (payload?.event !== 'message.received' || !SESSION_RE.test(String(payload.sessionId || ''))) return null;

  const data = payload.data;
  const jid = data?.key?.remoteJid || data?.from;
  const providerId = data?.key?.id || data?.id;
  const text = typeof data?.content === 'string' ? data.content : data?.content?.text;
  if (data?.isGroup || data?.fromMe || data?.key?.fromMe ||
    typeof jid !== 'string' || !privateJid.test(jid) ||
    typeof providerId !== 'string' || !/^[\w-]{5,150}$/.test(providerId)) return null;

  const kind = String(data?.type || '').toLowerCase();
  const mediaKeys: Record<string, string> = { image: 'imageMessage', video: 'videoMessage', audio: 'audioMessage', document: 'documentMessage' };
  const mediaKey = mediaKeys[kind];
  const fileUrl = isWaAkgMediaPath(data?.fileUrl, providerId) ? data.fileUrl : null;
  if (!mediaKey && (typeof text !== 'string' || !text.trim())) return null;
  const message = mediaKey
    ? { [mediaKey]: { url: fileUrl, caption: typeof data?.caption === 'string' ? data.caption : undefined } }
    : { conversation: text };
  return {
    event: 'messages.upsert',
    instance: payload.sessionId,
    data: { key: { id: providerId, remoteJid: jid }, message, pushName: data.pushName, referral: data.referral, waAkgMedia: Boolean(mediaKey) },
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

function sessionPath(sessionName?: string): string { return '/api/sessions/' + encodeURIComponent(resolveSession(sessionName)); }

export async function waAkgStatus(sessionName?: string) {
  const session = resolveSession(sessionName);
  const { data } = await gateway(sessionPath(session));
  if (data?.sessionId !== session) throw ApiError.integration('Sessão WA-AKG divergente');
  const status = String(data.status || '').toUpperCase();
  return status === 'CONNECTED' ? 'open' : /CONNECTING|QR|PAIR/.test(status) ? 'connecting' : 'close';
}

/** Cria a sessão no WA-AKG se ainda não existir. */
export async function provisionWaAkg(sessionName?: string, displayName?: string) {
  const session = resolveSession(sessionName);
  try {
    await waAkgStatus(session);
    return session;
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error;
  }
  await gateway('/api/sessions', { name: (displayName || 'Pesmetal').slice(0, 60), sessionId: session });
  return session;
}

export async function waAkgQr(sessionName?: string) {
  const session = resolveSession(sessionName);
  let state = await waAkgStatus(session);
  if (state === 'open') return { status: 'connected', state, qr: null };
  if (state === 'close') {
    await gateway(sessionPath(session) + '/start', {});
    state = 'connecting';
  }
  try {
    const { base64 } = await gateway(sessionPath(session) + '/qr');
    if (typeof base64 !== 'string' || base64.length > 75000 || !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(base64)) {
      throw ApiError.integration('QR Code WA-AKG inválido');
    }
    return { status: 'connecting', state, qr: base64 };
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error;
    return { status: 'waiting', state, qr: null };
  }
}

export async function waAkgLogout(sessionName?: string) {
  const session = resolveSession(sessionName);
  try { await gateway(sessionPath(session) + '/logout', {}); } catch { /* sessão pode já estar parada */ }
}

export async function waAkgWebhook(url: string, sessionName?: string) {
  const secret = process.env.WA_AKG_WEBHOOK_SECRET || '';
  if (secret.length < 40) throw new ApiError(503, 'integration_error', 'Webhook WA-AKG não configurado');
  const path = '/api/webhooks/' + encodeURIComponent(resolveSession(sessionName));
  const { data } = await gateway(path);
  if (!Array.isArray(data)) throw ApiError.integration('WA-AKG retornou configuração de webhook inválida');
  if (!data.some(hook => hook.isActive && hook.url === url && hook.events?.includes('message.received'))) {
    await gateway(path, { name: 'Pesmetal CRM', url, secret, events: ['message.received'] });
  }
}

const privateJid = /^\d{10,15}@(s\.whatsapp\.net|lid)$/;
const lidJid = /^\d{10,15}@lid$/;

export async function waAkgChats(sessionName?: string) {
  const { data } = await gateway('/api/chat/' + encodeURIComponent(resolveSession(sessionName)));
  if (!Array.isArray(data)) throw ApiError.integration('WA-AKG retornou lista de conversas inválida');
  return data.filter(chat => privateJid.test(chat?.jid)).slice(0, 50).map(chat => ({ ...chat, remoteJid: chat.jid }));
}

export async function waAkgHistory(jid: string | undefined, limit: number, sessionName?: string) {
  if (!jid || !privateJid.test(jid)) return [];
  const session = resolveSession(sessionName);
  const records = [];
  for (let page = 1; page <= 4 && records.length < limit; page += 1) {
    const query = new URLSearchParams({ jid, limit: '100', page: String(page) });
    const { data } = await gateway('/api/messages/' + encodeURIComponent(session) + '/search?' + query);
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

export async function waAkgMedia(input: { number: string; media: string; mediaType: string; fileName?: string; caption?: string; session?: string }) {
  const raw = String(input.number || '').trim();
  const jid = lidJid.test(raw) ? raw : raw.replace(/\D/g, '') + '@s.whatsapp.net';
  if (!privateJid.test(jid)) throw ApiError.validation('Telefone inválido');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(input.media)) throw ApiError.validation('Arquivo WA-AKG deve estar em base64');
  const bytes = Buffer.from(input.media, 'base64');
  if (!bytes.length || bytes.length > 15 * 1024 * 1024) throw ApiError.validation('Arquivo inválido ou acima de 15 MB');
  const form = new FormData();
  form.set('type', input.mediaType);
  const mime = input.mediaType === 'document' && input.fileName?.endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream';
  form.set('file', new Blob([Uint8Array.from(bytes)], { type: mime }), input.fileName || 'arquivo');
  if (input.caption) form.set('caption', input.caption);
  const reply = await gateway('/api/messages/' + encodeURIComponent(resolveSession(input.session)) + '/' + encodeURIComponent(jid) + '/media', form);
  if (reply.status !== true) throw ApiError.integration('O WA-AKG não confirmou o envio do arquivo');
  return { key: reply.data?.key || null };
}

export function isWaAkgMediaPath(path: unknown, providerId: string): path is string {
  if (typeof path !== 'string' || !/^[\w-]{5,150}$/.test(providerId)) return false;
  return new RegExp('^/api/media/[A-Za-z0-9_-]{6,64}-' + providerId + '\\.[a-z0-9]{1,10}$', 'i').test(path);
}

async function archivedMedia(path: string): Promise<Response | null> {
  const bucket = process.env.WA_MEDIA_BUCKET;
  const endpoint = process.env.WA_MEDIA_BUCKET_ENDPOINT;
  const access = process.env.WA_MEDIA_BUCKET_KEY;
  const secret = process.env.WA_MEDIA_BUCKET_SECRET;
  if (!bucket || !endpoint || !access || !secret) return null;
  const file = path.split('/').pop() || '';
  if (!/^[\w.-]{1,200}$/.test(file)) return null;
  try {
    const { S3Client, GetObjectCommand } = await import('@aws-sdk/client-s3');
    const s3 = new S3Client({
      region: process.env.WA_MEDIA_BUCKET_REGION || 'auto', endpoint, forcePathStyle: false,
      credentials: { accessKeyId: access, secretAccessKey: secret },
    });
    const obj: any = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: 'media/' + file }));
    if (!obj?.Body) return null;
    const bytes: Uint8Array = await obj.Body.transformToByteArray();
    return new Response(Buffer.from(bytes), {
      status: 200,
      headers: { 'Content-Type': obj.ContentType || 'application/octet-stream', 'Content-Length': String(bytes.length) },
    });
  } catch { return null; }
}

export async function downloadWaAkgMedia(path: string, providerId: string): Promise<Response> {
  if (!isWaAkgMediaPath(path, providerId)) throw ApiError.notFound('Anexo');
  const base = process.env.WA_AKG_BASE_URL;
  const key = process.env.WA_AKG_API_KEY;
  if (base && key) {
    try {
      const response = await fetch(new URL(path, base), {
        headers: { 'x-api-key': key }, redirect: 'error', signal: AbortSignal.timeout(15000),
      });
      if (response.ok && response.body) return response;
    } catch { /* cai para o arquivo arquivado */ }
  }
  const archived = await archivedMedia(path);
  if (archived) return archived;
  throw ApiError.notFound('Anexo no WA-AKG');
}
