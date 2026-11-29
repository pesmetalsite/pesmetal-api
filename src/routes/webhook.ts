/**
 * Webhook da Evolution API — refatorado com idempotência + anti-loop.
 */
import { json, readBody, readRawBody } from '../lib/http.js';
import { q1, qe } from '../lib/db.js';
import { findOrCreateContactId, createLead, recordEvent } from '../services/crm.js';
import { ConversationRepository, MessageRepository } from '../repositories/conversationRepo.js';
import { startAutomation, processIncomingMessage } from '../services/automation.js';
import { createNotification } from '../services/notifications.js';
import { readWaAkgEvent, waAkgSelected } from '../services/waAkg.js';
import { publish } from '../services/realtime.js';
import { logger } from '../lib/logger.js';
import { checkRateLimit } from '../lib/rateLimit.js';
import crypto from 'node:crypto';

/**
 * Verifica a chave `apikey` enviada pela Evolution API em cada webhook.
 *
 * A Evolution API v2 NÃO assina o body com HMAC — em vez disso, envia
 * a `apikey` da instância em cada requisição de webhook. Comparamos em
 * tempo constante contra `EVOLUTION_API_KEY` (ou fallback `AUTHENTICATION_API_KEY`).
 *
 * Sem `EVOLUTION_API_KEY` configurado, o webhook é rejeitado em
 * qualquer ambiente (fail closed).
 *
 * Fontes:
 *   https://doc.evolution-api.com/
 *   https://github.com/EvolutionAPI/evolution-api
 */
function verifyWebhookSignature(req: any, _rawBody: string): boolean {
  const expected = process.env.EVOLUTION_API_KEY || process.env.AUTHENTICATION_API_KEY;
  if (!expected) {
    // Fail closed: sem chave configurada, sempre rejeita.
    return false;
  }
  const provided =
    (req.headers['apikey'] as string | undefined) ||
    (req.headers['x-api-key'] as string | undefined) ||
    (req.headers['authorization'] as string | undefined)?.replace(/^Bearer\s+/i, '');
  if (!provided) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
  } catch {
    return false;
  }
}

function isBusinessHour(): boolean {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Sao_Paulo', weekday: 'short', hour: 'numeric', hourCycle: 'h23',
  }).formatToParts();
  const day = parts.find(part => part.type === 'weekday')?.value;
  const hour = Number(parts.find(part => part.type === 'hour')?.value);
  if (day === 'Sat' || day === 'Sun') return false;
  return hour >= 8 && hour < 18;
}

async function getSetting(key: string): Promise<string | null> {
  return ((await q1(`SELECT value FROM company_settings WHERE key = $1`, [key])) as any)?.value ?? null;
}

/** Resolve o nome da instância Evolution para envios (multi-instância). */
async function resolveInstanceName(instanceId?: string): Promise<string | undefined> {
  if (instanceId) {
    const inst = (await q1(`SELECT instance_name FROM whatsapp_instances WHERE id = $1 AND active = 1`, [instanceId])) as any;
    if (inst?.instance_name) return inst.instance_name;
  }
  const def = (await q1(`SELECT instance_name FROM whatsapp_instances WHERE active = 1 AND is_default = 1 ORDER BY created_at ASC LIMIT 1`)) as any;
  if (def?.instance_name) return def.instance_name;
  return process.env.EVOLUTION_INSTANCE || undefined;
}

async function resolveInstanceId(value?: string): Promise<string | undefined> {
  if (!value) return undefined;
  const inst = (await q1(`SELECT id FROM whatsapp_instances WHERE active = 1 AND (id = $1 OR instance_name = $1) LIMIT 1`, [value])) as any;
  return inst?.id;
}

export async function webhookHandler(req: any, res: any, url: URL) {
  const path = url.pathname;
  if (path === '/webhook/wa-akg' && req.method === 'POST' && waAkgSelected()) {
    const event = readWaAkgEvent(await readRawBody(req), req.headers['x-webhook-signature']);
    if (event) await queueAutomationInput('inbound:' + event.data.key.remoteJid, () => handleEvolutionEvent(event));
    return json(res, 200, { ok: true });
  }
  if (waAkgSelected()) return json(res, 404, { error: 'Webhook indisponivel' });

  if (path === '/webhook/evolution' && req.method === 'POST') {
    // Rate limit: 200 webhooks/min por IP
    const rl = checkRateLimit(req, { windowMs: 60_000, max: 200 });
    if (!rl.allowed) {
      return json(res, 429, { error: 'Too many requests' });
    }

    // Lê raw body para verificação de assinatura
    let rawBody = '';
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    rawBody = Buffer.concat(chunks).toString('utf8');

    if (!verifyWebhookSignature(req, rawBody)) {
      logger.warn('webhook signature invalid', { ip: req.socket?.remoteAddress });
      return json(res, 401, { error: 'Invalid signature' });
    }

    let body: any;
    try { body = rawBody ? JSON.parse(rawBody) : {}; } catch {
      return json(res, 400, { error: 'Invalid JSON' });
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));

    try {
      await handleEvolutionEvent(body);
    } catch (e: any) {
      logger.error('webhook processing failed', { error: String(e?.message || e) });
    }
    return;
  }

  if (path === '/webhook/evolution' && req.method === 'GET') {
    return json(res, 200, { ok: true, endpoint: 'evolution', method: 'POST expected' });
  }

  // GET/POST /webhook/evolution/:instanceId — webhook de instância específica
  const instMatch = path.match(/^\/webhook\/evolution\/([a-zA-Z0-9_]+)$/);
  if (instMatch) {
    if (req.method === 'GET') {
      return json(res, 200, { ok: true, endpoint: 'evolution-instance', instanceId: instMatch[1], method: 'POST expected' });
    }
    if (req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      let body: any;
      try { body = await readBody(req); } catch { return; }
      try {
        body._instanceId = instMatch[1];
        await handleEvolutionEvent(body);
      } catch (e: any) {
        logger.error('webhook multi-instance failed', { instanceId: instMatch[1], error: String(e?.message || e) });
      }
      return;
    }
  }

  return json(res, 404, { error: 'Webhook não encontrado' });
}

async function handleEvolutionEvent(event: any) {
  const eventType = event?.event;
  if (eventType !== 'messages.upsert' && eventType !== 'MESSAGES_UPSERT') return;

  const data = event?.data;
  if (!data) return;
  const msg = data?.message;
  const key = data?.key;
  if (!msg || !key) return;

  // Anti-loop: ignora mensagens enviadas por nós
  if (key?.fromMe) {
    if (key?.id) {
      await qe(`UPDATE whatsapp_messages SET status = COALESCE($1, status) WHERE external_id = $2`, [data?.status || 'sent', key.id]);
    }
    return;
  }

  const remoteJid = key?.remoteJid || '';

  // Ignora grupos
  if (remoteJid.endsWith('@g.us')) {
    logger.debug('group message ignored', { remoteJid });
    return;
  }

  const messageId = key?.id || '';
  const phone = remoteJid.endsWith('@lid') ? remoteJid : remoteJid.split('@')[0].replace(/\D/g, '');
  const pushName = data?.pushName || '';

  if (!phone) return;

  // Idempotência
  if (messageId && await MessageRepository.findByExternalId(messageId)) {
    logger.debug('duplicate webhook ignored', { messageId });
    return;
  }

  const text = msg?.conversation || msg?.extendedTextMessage?.text || msg?.imageMessage?.caption || msg?.documentMessage?.caption || msg?.videoMessage?.caption || '';
  const mediaType: any = msg?.imageMessage ? 'image' : msg?.videoMessage ? 'video' : msg?.audioMessage ? 'audio' : msg?.documentMessage ? 'document' : 'text';
  const mediaUrl = msg?.imageMessage?.url || msg?.documentMessage?.url || msg?.videoMessage?.url || msg?.audioMessage?.url || null;
  const mime = msg?.imageMessage?.mimetype || msg?.documentMessage?.mimetype || msg?.videoMessage?.mimetype || msg?.audioMessage?.mimetype || null;

  const contactId = await findOrCreateContactId(phone, { name: pushName });
  const instanceHint = event?._instanceId || event?.instance || event?.instanceName || data?.instance;
  const instanceId = await resolveInstanceId(instanceHint);
  const instanceName = await resolveInstanceName(instanceId || instanceHint);

  let conv = await ConversationRepository.findOrAdopt(contactId, instanceId);

  // Determina se é uma conversa NOVA (primeira mensagem)
  const isNewConversation = !conv;

  if (!conv) {
    const id = await ConversationRepository.insert({ contact_id: contactId, instance_id: instanceId, status: 'active', automation_status: 'idle' });
    conv = (await ConversationRepository.findById(id))!;
  }

  // Salva a mensagem primeiro
  await MessageRepository.insert({
    external_id: messageId || null,
    conversation_id: conv.id,
    direction: 'incoming',
    type: mediaType,
    content: text,
    media_url: mediaUrl,
    media_mime: mime,
    metadata: event.waAkgMedia ? JSON.stringify({ waAkgMedia: true }) : null,
    status: 'received',
  });

  await qe(
    'UPDATE whatsapp_conversations SET last_message_at = now(), unread_count = COALESCE(unread_count, 0) + 1 WHERE id = $1',
    [conv.id],
  );
  publish('conversations', 'updated', { id: conv.id });

  // Cria lead se não existir
  let leadId = conv.lead_id;
  if (!leadId) {
    const { lead_id } = await createLead({
      name: pushName || phone, phone, source: 'whatsapp', notes: 'Lead criado via WhatsApp',
    });
    leadId = lead_id;
    await ConversationRepository.update(conv.id, { lead_id });
    await recordEvent({ lead_id: leadId, type: 'whatsapp_started', description: 'Conversa WhatsApp iniciada' });
  }

  const referral = data.referral;
  const adId = typeof referral?.source_id === 'string' && /^\d{6,30}$/.test(referral.source_id)
    ? referral.source_id : null;
  const click = typeof referral?.ctwa_clid === 'string' && /^[\w.~-]{8,500}$/.test(referral.ctwa_clid)
    ? referral.ctwa_clid : null;
  const tag = text.match(/\bPESMETA-(1106023905351040|818488398991846)-([0-9]{6,30})\b/i);
  const native = referral?.source_type === 'ad' || Boolean(click);
  const reference = native ? adId : tag?.[2];
  if (messageId && (reference || click)) {
    await qe(`INSERT INTO whatsapp_ad_attribution (message_id, conversation_id, lead_id, origin, account_id, reference_id, click_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (message_id) DO NOTHING`,
      [messageId, conv.id, leadId, native ? 'ad_referral' : 'message_tag', native ? null : tag?.[1] || null, reference || 'unknown', click]);
  }

  // Atualiza última atividade do lead
  if (leadId) {
    await qe(`UPDATE leads SET last_activity_at = now(), updated_at = now() WHERE id = $1`, [leadId]);
  }

  // Obtém dados do contato para notificações
  const contact = (await q1(`SELECT * FROM contacts WHERE id = $1`, [contactId])) as any;
  const displayName = contact?.custom_name || contact?.name || pushName || phone;

  // Notificação popup para NOVA mensagem (sempre mostra, exceto se for lead novo)
  if (!isNewConversation && leadId) {
    // Truncar preview para 80 caracteres
    let preview = text;
    if (preview.length > 80) {
      preview = preview.slice(0, 80) + '...';
    } else if (!preview) {
      preview = mediaType === 'image' ? '📷 Enviou uma imagem'
               : mediaType === 'video' ? '🎥 Enviou um vídeo'
               : mediaType === 'audio' ? '🎤 Enviou um áudio'
               : mediaType === 'document' ? '📎 Enviou um documento'
               : 'Enviou uma mensagem';
    }

    await createNotification({
      type: 'new_message_popup',
      skipDedupe: true,
      title: `Nova mensagem de ${displayName}`,
      body: preview,
      data: { conversation_id: conv.id, lead_id: leadId, message_id: messageId, phone, contact_id: contactId },
      leadId,
    });
  }

  const allowedSender = process.env.WHATSAPP_AUTOMATION_ALLOWED_SENDER?.trim();
  if (allowedSender && phone !== allowedSender) return;
  if (contact?.no_automation || !text.trim() || event.waAkgMedia) return;
  await queueAutomationInput(conv.id, async () => {
    const current = await ConversationRepository.findById(conv.id);
    if (!current || current.status === 'human' || current.status === 'closed' ||
      ['paused', 'completed', 'transferred'].includes(current.automation_status)) return;

    if (current.automation_status === 'idle' && !current.automation_id) {
      const offHoursMsg = !isBusinessHour() ? await getSetting('automation_off_hours_message') : null;
      if (offHoursMsg) {
        const { Evolution } = await import('../services/evolution.js');
        try {
          const number = phone.length <= 11 ? `55${phone}` : phone;
          await Evolution.sendText({ number, text: offHoursMsg, instanceName });
        } catch (error) {
          logger.error('failed to send off-hours message', { error: String(error) });
        }
      }
      await startAutomation(current.id, undefined, instanceName);
    } else if (current.automation_status === 'waiting_input' || current.automation_status === 'running') {
      await processIncomingMessage(current.id, text, instanceName);
    }
    publish('conversations', 'updated', { id: current.id });
  });
}

const automationInputs = new Map<string, Promise<void>>();

async function queueAutomationInput(conversationId: string, work: () => Promise<void>) {
  const previous = automationInputs.get(conversationId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(work);
  automationInputs.set(conversationId, next);
  try {
    await next;
  } finally {
    if (automationInputs.get(conversationId) === next) automationInputs.delete(conversationId);
  }
}
