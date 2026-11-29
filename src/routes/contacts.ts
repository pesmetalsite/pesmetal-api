/**
 * Contacts Router — clientes do orçamento.
 * CRUD sobre a tabela `contacts` (que também serve de vínculo de WhatsApp).
 */
import { json, readBody, getQuery } from '../lib/http.js';
import { authenticate } from '../lib/auth.js';
import { ContactRepository } from '../repositories/contactRepo.js';
import { ApiError, asyncHandler } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { publish } from '../services/realtime.js';
import { qe } from '../lib/db.js';

function normalizePhone(raw: string): string {
  return String(raw || '').replace(/\D/g, '');
}

export const contactsRouter = asyncHandler(async (req, res, url) => {
  const user = await authenticate(req);
  if (!user) throw ApiError.unauthorized();
  const path = url.pathname;
  const method = req.method;
  const body = ['POST', 'PUT', 'PATCH'].includes(method) ? await readBody(req) : {};

  // GET /contacts — listagem + busca
  if (path === '/contacts' && method === 'GET') {
    const q = getQuery(url);
    const contacts = await ContactRepository.list({ search: q.search, customersOnly: q.customers === '1', limit: q.limit ? parseInt(q.limit, 10) : 100 });
    return json(res, 200, { contacts });
  }

  // POST /contacts — cria cliente
  if (path === '/contacts' && method === 'POST') {
    const id = await ContactRepository.saveCustomer(body, true);
    logger.info('contact created', { id, user_id: user.id });
    publish('contacts', 'created', { id });
    return json(res, 201, { id, existing: false });
  }

  // GET /contacts/:id
  const idMatch = path.match(/^\/contacts\/([^\/]+)$/);
  if (idMatch && method === 'GET') {
    const contact = await ContactRepository.findById(idMatch[1]);
    if (!contact) throw ApiError.notFound('Cliente');
    return json(res, 200, { contact });
  }

  // PUT /contacts/:id — atualiza dados do cliente
  if (idMatch && method === 'PUT') {
    const contact = await ContactRepository.findById(idMatch[1]);
    if (!contact) throw ApiError.notFound('Cliente');
    const fields: any = {};
    for (const k of ['name', 'custom_name', 'email', 'company', 'document', 'address_line', 'address_city', 'address_state', 'address_zip', 'address_neighborhood', 'state_registration']) {
      if (k in body) fields[k] = body[k] == null ? null : String(body[k]).trim() || null;
    }
    if ('phone' in body) {
      const digits = normalizePhone(body.phone);
      if (digits) {
        const dup = await ContactRepository.findByPhone(digits);
        if (dup && dup.id !== contact.id) throw ApiError.conflict('Já existe um cliente com este telefone');
        fields.phone = digits;
      }
    }
    await ContactRepository.update(contact.id, fields);
    logger.info('contact updated', { id: contact.id, user_id: user.id });
    publish('contacts', 'updated', { id: contact.id });
    return json(res, 200, { ok: true });
  }

  // DELETE /contacts/:id — exclui cliente (admin/gestor)
  if (idMatch && method === 'DELETE') {
    if (user.role === 'atendente') throw ApiError.forbidden('Apenas admin/gestor pode excluir clientes');
    await qe(`DELETE FROM contacts WHERE id = $1`, [idMatch[1]]);
    publish('contacts', 'deleted', { id: idMatch[1] });
    return json(res, 200, { ok: true });
  }

  // PATCH /contacts/:id/automation — toggle no_automation
  const autoMatch = path.match(/^\/contacts\/([^\/]+)\/automation$/);
  if (autoMatch && method === 'PATCH') {
    const contact = await ContactRepository.findById(autoMatch[1]);
    if (!contact) throw ApiError.notFound('Cliente');
    const noAutomation = body?.no_automation !== undefined ? Boolean(body.no_automation) : !contact.no_automation;
    await ContactRepository.update(contact.id, { no_automation: noAutomation });
    publish('contacts', 'updated', { id: contact.id, no_automation: noAutomation });
    return json(res, 200, { ok: true, no_automation: noAutomation });
  }

  // PATCH /contacts/:id/favorite — toggle is_favorite
  const favMatch = path.match(/^\/contacts\/([^\/]+)\/favorite$/);
  if (favMatch && method === 'PATCH') {
    const contact = await ContactRepository.findById(favMatch[1]);
    if (!contact) throw ApiError.notFound('Cliente');
    const isFavorite = body?.is_favorite !== undefined ? Boolean(body.is_favorite) : !contact.is_favorite;
    await ContactRepository.update(contact.id, { is_favorite: isFavorite });
    publish('contacts', 'updated', { id: contact.id, is_favorite: isFavorite });
    return json(res, 200, { ok: true, is_favorite: isFavorite });
  }

  throw ApiError.notFound('Endpoint contacts');
});