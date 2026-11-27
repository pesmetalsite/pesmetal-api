/**
 * Settings Router refatorado — usa upsert em company_settings/integration_settings.
 */
import { json, readBody } from '../lib/http.js';
import { authenticate } from '../lib/auth.js';
import { q, qe } from '../lib/db.js';
import { ApiError, asyncHandler } from '../lib/errors.js';

const trackingKeys = ['meta_pixel_id', 'google_analytics_id', 'gtm_id'] as const;

async function getAll(table: string) {
  const rows = (await q(`SELECT key, value FROM ${table}`)) as any[];
  return Object.fromEntries(rows.map(r => [r.key, r.value]));
}

async function upsertAll(table: string, body: Record<string, unknown>) {
  for (const [k, v] of Object.entries(body)) {
    await qe(`INSERT INTO ${table} (key, value, updated_at) VALUES ($1, $2, now()) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = now()`,
      [k, v == null ? null : String(v)]);
  }
}

export const settingsRouter = asyncHandler(async (req, res, url) => {
  const user = await authenticate(req);
  if (!user) throw ApiError.unauthorized();
  const path = url.pathname;
  const method = req.method;

  if (path === '/settings/company' && method === 'GET') {
    return json(res, 200, { settings: await getAll('company_settings') });
  }
  if (path === '/settings/company' && method === 'PUT') {
    if (user.role === 'atendente') throw ApiError.forbidden();
    const body = await readBody(req);
    await upsertAll('company_settings', body);
    return json(res, 200, { ok: true });
  }

  if (path === '/settings/integrations' && method === 'GET') {
    const settings = await getAll('integration_settings');
    const out = Object.fromEntries(trackingKeys.map(key => [key, settings[key] ?? '']));
    return json(res, 200, { settings: out });
  }
  if (path === '/settings/integrations' && method === 'PUT') {
    if (user.role === 'atendente') throw ApiError.forbidden();
    const body = await readBody(req);
    const fields = Object.fromEntries(trackingKeys.filter(key => key in body).map(key => [key, body[key]]));
    await upsertAll('integration_settings', fields);
    return json(res, 200, { ok: true });
  }

  throw ApiError.notFound('Endpoint settings');
});
