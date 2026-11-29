/**
 * WhatsApp Instances Router — CRUD para múltiplos WhatsApps conectados.
 * Fonte de verdade da conexão: WA-AKG (gateway). O banco guarda apenas metadados
 * (nome, atendente, padrão) e um cache do status.
 */
import { json, readBody } from '../lib/http.js';
import { authenticate } from '../lib/auth.js';
import { q, q1, qe } from '../lib/db.js';
import { ApiError, asyncHandler } from '../lib/errors.js';
import { Gateway, mapStatus } from '../services/gateway.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function persistStatus(id: string, status: string, error: string | null = null) {
  await qe(
    `UPDATE whatsapp_instances
        SET status = $1,
            connected_at = CASE WHEN $1 = 'connected' THEN COALESCE(connected_at, now()) ELSE connected_at END,
            error = $2,
            updated_at = now()
      WHERE id = $3`,
    [status, status === 'error' ? error : null, id],
  );
}

export const instancesRouter = asyncHandler(async (req, res, url) => {
  const user = await authenticate(req);
  if (!user) throw ApiError.unauthorized();
  const path = url.pathname;
  const method = req.method;

  // GET /instances — lista instâncias com status ao vivo do WA-AKG
  if (path === '/instances' && method === 'GET') {
    const rows = (await q(`
      SELECT id, name, sender_name, description, phone, instance_name, webhook_url,
             webhook_events, is_default, status, connected_at, error,
             active, created_at, updated_at
      FROM whatsapp_instances WHERE active = 1 ORDER BY is_default DESC, created_at ASC
    `)) as any[];

    const merged = await Promise.all(rows.map(async (row) => {
      try {
        const s = await Gateway.getSession(row.instance_name);
        const status = mapStatus(s?.status);
        if (status !== row.status) await persistStatus(row.id, status, s?.status);
        return {
          ...row,
          status,
          connected_at: status === 'connected' ? (row.connected_at || new Date().toISOString()) : row.connected_at,
          error: status === 'error' ? String(s?.status || 'unknown') : null,
        };
      } catch {
        return row;
      }
    }));

    return json(res, 200, { instances: merged });
  }

  // POST /instances — cria instância (metadados + sessão no WA-AKG)
  if (path === '/instances' && method === 'POST') {
    if (user.role === 'atendente') throw ApiError.forbidden();
    const body = await readBody(req);
    if (!body.name?.trim()) {
      throw ApiError.validation('name e obrigatorio');
    }
    const instanceName = body.instance_name?.trim()
      || body.name.trim().toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '')
        + '-' + crypto.randomUUID().slice(0, 8);
    const id = `inst_${crypto.randomUUID().slice(0, 16)}`;

    try {
      await Gateway.createSession(body.name.trim(), instanceName);
    } catch (e: any) {
      // Já existente no WA-AKG: segue com os metadados locais
      if (!/exist/i.test(String(e?.message || ''))) {
        return json(res, 502, { error: 'WA-AKG não configurado ou indisponível', detail: String(e?.message || e) });
      }
    }

    await qe(`
      INSERT INTO whatsapp_instances (id, name, sender_name, instance_name, description, phone,
        is_default, status)
      VALUES ($1, $2, $3, $4, $5, $6, $7, 'disconnected')
    `, [
      id, body.name.trim(), body.sender_name?.trim() || body.name.trim(), instanceName,
      body.description || null, body.phone || null,
      body.is_default ? 1 : 0,
    ]);
    return json(res, 201, { id, instance_name: instanceName });
  }

  // GET /instances/:id
  const idMatch = path.match(/^\/instances\/([^\/]+)$/);

  // GET /instances/:id/status — sincroniza o status com o WA-AKG
  const statusMatch = path.match(/^\/instances\/([^\/]+)\/status$/);
  if (statusMatch && method === 'GET') {
    const inst = (await q1(`SELECT * FROM whatsapp_instances WHERE id = $1 AND active = 1`, [statusMatch[1]])) as any;
    if (!inst) throw ApiError.notFound('Instancia');
    try {
      const s = await Gateway.getSession(inst.instance_name);
      const status = mapStatus(s?.status);
      await persistStatus(inst.id, status, s?.status);
      return json(res, 200, {
        instance: { ...inst, status, error: status === 'error' ? String(s?.status) : null },
        state: s?.status || 'unknown',
        me: s?.me || null,
        pairingCode: s?.pairingCode || null,
      });
    } catch (e: any) {
      await persistStatus(inst.id, 'error', String(e?.message || e));
      return json(res, 200, { instance: { ...inst, status: 'error', error: String(e?.message || e) }, state: 'error' });
    }
  }

  if (idMatch && method === 'GET') {
    const row = await q1(`
      SELECT id, name, sender_name, description, phone, instance_name, webhook_url,
             webhook_events, is_default, status, connected_at, error,
             active, created_at, updated_at
      FROM whatsapp_instances WHERE id = $1 AND active = 1
    `, [idMatch[1]]);
    if (!row) throw ApiError.notFound('Instancia');
    return json(res, 200, { instance: row });
  }

  // PUT /instances/:id
  if (idMatch && method === 'PUT') {
    if (user.role === 'atendente') throw ApiError.forbidden();
    const body = await readBody(req);
    const allowed = ['name', 'sender_name', 'description', 'phone', 'is_default'];
    const sets: string[] = [];
    const params: any[] = [];
    for (const k of allowed) {
      if (k in body) {
        sets.push(`${k} = $${params.length + 1}`);
        params.push(k === 'is_default' ? (body[k] ? 1 : 0) : body[k]);
      }
    }
    if (!sets.length) return json(res, 200, { ok: true });
    sets.push(`updated_at = now()`);
    params.push(idMatch[1]);
    await qe(`UPDATE whatsapp_instances SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    return json(res, 200, { ok: true });
  }

  // DELETE /instances/:id — desloga no WA-AKG e desativa a linha
  if (idMatch && method === 'DELETE') {
    if (user.role !== 'admin') throw ApiError.forbidden('Apenas admin');
    const inst = (await q1(`SELECT instance_name FROM whatsapp_instances WHERE id = $1 AND active = 1`, [idMatch[1]])) as any;
    if (inst?.instance_name) {
      try { await Gateway.action(inst.instance_name, 'logout'); } catch { /* segue */ }
    }
    await qe(`UPDATE whatsapp_instances SET active = 0, updated_at = now() WHERE id = $1`, [idMatch[1]]);
    return json(res, 200, { ok: true });
  }

  // POST /instances/:id/qr — QR code ou código de pareamento (WA-AKG)
  const qrMatch = path.match(/^\/instances\/([^\/]+)\/qr$/);
  if (qrMatch && method === 'POST') {
    const instId = qrMatch[1];
    const inst = (await q1(`SELECT * FROM whatsapp_instances WHERE id = $1 AND active = 1`, [instId])) as any;
    if (!inst) throw ApiError.notFound('Instancia');
    const body = await readBody(req).catch(() => ({}));

    try {
      // Pareamento por telefone (código de 8 dígitos)
      if (body?.phone) {
        const digits = String(body.phone).replace(/\D/g, '');
        const r = await Gateway.action(inst.instance_name, 'pair', { phoneNumber: digits });
        await persistStatus(inst.id, 'connecting');
        return json(res, 200, { pairingCode: r?.data?.pairingCode || null, status: 'connecting' });
      }

      // Estado atual
      let session: any = null;
      try { session = await Gateway.getSession(inst.instance_name); } catch { /* sessão ainda não iniciada */ }
      if (mapStatus(session?.status) === 'connected') {
        await persistStatus(inst.id, 'connected');
        return json(res, 200, { status: 'connected' });
      }

      // Tenta o QR; se a sessão não estiver iniciada, inicia e tenta de novo
      let qr = await Gateway.getQr(inst.instance_name).catch((e) => ({ __error: e }));
      if ((qr as any).__error || (!(qr as any).qr && !(qr as any).base64)) {
        try { await Gateway.action(inst.instance_name, 'start'); } catch { /* já pode estar iniciando */ }
        await sleep(1800);
        qr = await Gateway.getQr(inst.instance_name).catch((e) => ({ __error: e }));
      }
      if ((qr as any).connected) {
        await persistStatus(inst.id, 'connected');
        return json(res, 200, { status: 'connected' });
      }
      const image = (qr as any).base64 || (qr as any).qr || null;
      if (!image) {
        const detail = (qr as any).__error?.message || 'QR indisponível no momento. Tente novamente.';
        await persistStatus(inst.id, 'error', detail);
        return json(res, 200, { status: 'waiting', qr: null, error: detail });
      }
      await persistStatus(inst.id, 'connecting');
      return json(res, 200, { qr: image, pairingCode: null, status: 'connecting' });
    } catch (e: any) {
      return json(res, 502, { error: 'Falha ao conectar no WA-AKG', detail: String(e?.message || e) });
    }
  }

  // POST /instances/:id/webhook — gerenciado no painel do WA-AKG
  const webhookMatch = path.match(/^\/instances\/([^\/]+)\/webhook$/);
  if (webhookMatch && method === 'POST') {
    const inst = (await q1(`SELECT * FROM whatsapp_instances WHERE id = $1 AND active = 1`, [webhookMatch[1]])) as any;
    if (!inst) throw ApiError.notFound('Instancia');
    return json(res, 200, {
      ok: true,
      webhook_url: null,
      message: 'Webhooks são gerenciados no painel do WA-AKG.',
    });
  }

  throw ApiError.notFound('Endpoint instances');
});
