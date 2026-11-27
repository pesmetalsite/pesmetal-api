/**
 * CRM Service — regras de negócio de leads.
 * Usa LeadRepository e ContactRepository.
 */
import { LeadRepository, type LeadRow, type LeadStatus } from '../repositories/leadRepo.js';
import { ContactRepository } from '../repositories/contactRepo.js';
import { StageRepository } from '../repositories/stageRepo.js';
import { LeadEventRepository } from '../repositories/miscRepos.js';
import { upsertTrackingSession, recordMarketingEvent, deriveSourceLabel, type TrackingPayload } from '../lib/tracking.js';
import { pool } from '../lib/db.js';
import { logger } from '../lib/logger.js';

export interface CreateLeadInput {
  name: string;
  phone: string;
  email?: string;
  company?: string;
  service_id?: string;
  description?: string;
  quantity?: string;
  deadline?: string;
  notes?: string;
  source?: string;
  tracking?: TrackingPayload;
  initial_message?: string;
}

export async function findOrCreateContactId(phone: string, data?: Partial<{ name: string; email: string; company: string }>): Promise<string> {
  let contact = await ContactRepository.findByPhone(phone);
  if (contact) {
    if (data && Object.values(data).some(Boolean)) {
      await ContactRepository.update(contact.id, {
        name: data.name ?? contact.name ?? undefined,
        email: data.email ?? contact.email ?? undefined,
        company: data.company ?? contact.company ?? undefined,
      });
    }
    return contact.id;
  }
  return ContactRepository.insert({ phone: phone.replace(/\D/g, ''), ...data });
}

export async function recordEvent(input: { lead_id?: string | null; user_id?: string | null; type: string; payload?: any; description?: string }) {
  if (!input.lead_id) return;
  await LeadEventRepository.insert({
    lead_id: input.lead_id,
    user_id: input.user_id ?? undefined,
    type: input.type,
    payload: input.payload,
    description: input.description,
  });
}

export async function createLead(input: CreateLeadInput): Promise<{ lead_id: string; contact_id: string; is_new: boolean }> {
  const contactId = await findOrCreateContactId(input.phone, { name: input.name, email: input.email, company: input.company });

  // Não duplica lead ativo para o mesmo contato
  const existing = await LeadRepository.findActiveByContactId(contactId);
  if (existing) {
    if (input.source === 'site_form') {
      await recordEvent({
        lead_id: existing.id,
        type: 'site_form_received',
        description: input.description || 'Nova solicitação pelo site',
        payload: { service_id: input.service_id, tracking: input.tracking },
      });
    }
    logger.info('lead already exists, returning', { lead_id: existing.id, contact_id: contactId });
    return { lead_id: existing.id, contact_id: contactId, is_new: false };
  }

  const tracking = input.tracking ?? {};
  const src = deriveSourceLabel(tracking);
  const initialStage = await StageRepository.findInitial();

  const leadId = await LeadRepository.insert({
    contact_id: contactId,
    stage_id: initialStage?.id ?? null,
    service_id: input.service_id ?? null,
    name: input.name,
    company: input.company ?? null,
    email: input.email ?? null,
    phone: input.phone,
    description: input.description ?? null,
    quantity: input.quantity ?? null,
    deadline: input.deadline ?? null,
    notes: input.notes ?? null,
    source: input.source ?? src.source,
    origin: input.source ?? src.source,
    campaign: src.campaign ?? tracking.utm_campaign ?? null,
    adset: src.adset ?? tracking.utm_content ?? null,
    ad_name: src.ad_name ?? tracking.utm_term ?? null,
    landing_page: tracking.landing_page ?? null,
    referrer: tracking.referrer ?? null,
    utm_source: tracking.utm_source ?? null,
    utm_medium: tracking.utm_medium ?? null,
    utm_campaign: tracking.utm_campaign ?? null,
    utm_content: tracking.utm_content ?? null,
    utm_term: tracking.utm_term ?? null,
    fbclid: tracking.fbclid ?? null,
    gclid: tracking.gclid ?? null,
    tracking_session_id: (tracking as any).id ?? null,
  });

  await recordEvent({
    lead_id: leadId,
    type: 'lead_created',
    payload: { source: input.source ?? src.source, campaign: src.campaign },
    description: `Lead criado${input.source ? ` via ${input.source}` : ''}`,
  });

  logger.info('lead created', { lead_id: leadId, source: input.source ?? src.source });
  return { lead_id: leadId, contact_id: contactId, is_new: true };
}

export async function moveLead(leadId: string, stageId: string, userId?: string | null): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [lead] } = await client.query<Pick<LeadRow, 'stage_id' | 'status'>>(
      'SELECT stage_id, status FROM leads WHERE id = $1 FOR UPDATE', [leadId],
    );
    const { rows: [stage] } = await client.query<{ name: string; is_won: number; is_lost: number }>(
      'SELECT name, is_won, is_lost FROM pipeline_stages WHERE id = $1', [stageId],
    );
    if (!lead || !stage) {
      await client.query('ROLLBACK');
      return false;
    }

    if (lead.stage_id !== stageId) {
      const status: LeadStatus = stage.is_won ? 'won' : stage.is_lost ? 'lost' : lead.status;
      await client.query('UPDATE leads SET stage_id = $1, status = $2, updated_at = now() WHERE id = $3',
        [stageId, status, leadId]);
      const events: Array<{ type: string; payload: string | null; description: string }> = [{
        type: 'stage_changed',
        payload: JSON.stringify({ from: lead.stage_id, to: stageId }),
        description: `Movido para ${stage.name}`,
      }];
      if (lead.status !== status) {
        events.unshift({
          type: status === 'won' ? 'deal_won' : 'deal_lost',
          payload: null,
          description: status === 'won' ? 'Negócio fechado' : 'Negócio perdido',
        });
      }
      for (const event of events) {
        await client.query(
          'INSERT INTO lead_events (id, lead_id, user_id, type, payload, description) VALUES ($1, $2, $3, $4, $5, $6)',
          [`ev_${crypto.randomUUID().slice(0, 16)}`, leadId, userId ?? null, event.type, event.payload, event.description],
        );
      }
    }
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function getLeadFull(leadId: string) {
  const lead = await LeadRepository.findFull(leadId);
  if (!lead) return null;
  const events = await LeadEventRepository.listByLead(leadId);
  const stage = lead.stage_id ? await StageRepository.findById(lead.stage_id) : null;
  return { ...lead, stage, events };
}

export async function listLeads(filter: Parameters<typeof LeadRepository.list>[0] = {}) {
  return LeadRepository.list(filter);
}

export async function deleteLead(leadId: string) {
  await LeadRepository.delete(leadId);
}
