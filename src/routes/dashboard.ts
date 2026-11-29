/**
 * Dashboard Router — métricas, gráficos, funil.
 */
import { json, getQuery } from '../lib/http.js';
import { authenticate } from '../lib/auth.js';
import { q, q1, portableCount, portableDate, portableNowMinusDays } from '../lib/db.js';
import { resolveAdCampaigns } from './metaAds.js';
import { ApiError, asyncHandler } from '../lib/errors.js';

async function count(sql: string, ...args: any[]): Promise<number> {
  const row = (await q1(sql, args)) as any;
  return Number(row?.c ?? 0);
}

export const dashboardRouter = asyncHandler(async (req, res, url) => {
  const user = await authenticate(req);
  if (!user) throw ApiError.unauthorized();
  const path = url.pathname;
  const method = req.method;
  if (method !== 'GET') throw ApiError.validation('Apenas GET');

  if (path === '/dashboard/overview') {
    const from = url.searchParams.get('from') || '';
    const to = url.searchParams.get('to') || '';
    const validDay = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value)
      && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
    if (!validDay(from) || !validDay(to) || from > to) throw ApiError.validation('Informe um período válido.');
    const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const [metrics, sources] = await Promise.all([
      q1(`WITH period AS (
        SELECT ($1::date::timestamp AT TIME ZONE 'America/Sao_Paulo') AS start_at,
               (($2::date + 1)::timestamp AT TIME ZONE 'America/Sao_Paulo') AS stop_at,
               ($3::date::timestamp AT TIME ZONE 'America/Sao_Paulo') AS today_at,
               (($3::date + 1)::timestamp AT TIME ZONE 'America/Sao_Paulo') AS tomorrow_at
      )
      SELECT
        (SELECT COUNT(*)::int FROM leads, period WHERE created_at >= today_at AND created_at < tomorrow_at) AS leads_today,
        (SELECT COUNT(*)::int FROM quotes, period WHERE created_at >= start_at AND created_at < stop_at AND status <> 'deleted') AS quotes,
        COUNT(l.id)::int AS leads_period,
        COUNT(*) FILTER (WHERE l.stage_id = 'stage_atend' AND l.status = 'active')::int AS in_attendance,
        COUNT(*) FILTER (WHERE l.stage_id IS NOT NULL AND l.stage_id <> 'stage_new')::int AS qualified,
        COUNT(*) FILTER (WHERE l.stage_id = 'stage_neg' AND l.status = 'active')::int AS negotiations,
        COUNT(*) FILTER (WHERE l.status = 'won')::int AS won,
        COUNT(*) FILTER (WHERE l.status = 'lost')::int AS lost
      FROM period LEFT JOIN leads l ON l.created_at >= start_at AND l.created_at < stop_at`, [from, to, today]),
      q(`WITH grouped AS (
        SELECT
          CASE
            WHEN attribution.origin = 'ad_referral' THEN 'meta_ads'
            WHEN attribution.origin = 'message_tag' THEN 'campaign_link'
            WHEN LOWER(COALESCE(l.source, '')) IN ('whatsapp', 'wa-akg') THEN 'whatsapp'
            WHEN LOWER(COALESCE(l.source, '')) IN ('site', 'site_form', 'web') THEN 'site'
            WHEN LOWER(COALESCE(l.source, '')) IN ('manual', 'crm') THEN 'manual'
            ELSE 'unknown'
          END AS source,
          attribution.reference_id AS reference,
          attribution.account_id AS account
        FROM leads l
        LEFT JOIN LATERAL (
          SELECT a.origin, a.reference_id, a.account_id
          FROM whatsapp_ad_attribution a WHERE a.lead_id = l.id
            AND a.created_at < (($2::date + 1)::timestamp AT TIME ZONE 'America/Sao_Paulo')
          ORDER BY CASE WHEN a.origin = 'ad_referral' THEN 0 ELSE 1 END, a.created_at, a.message_id LIMIT 1
        ) attribution ON true
        WHERE l.created_at >= ($1::date::timestamp AT TIME ZONE 'America/Sao_Paulo')
          AND l.created_at < (($2::date + 1)::timestamp AT TIME ZONE 'America/Sao_Paulo')
      )
      SELECT source, reference, account, COUNT(*)::int AS leads
      FROM grouped GROUP BY source, reference, account ORDER BY leads DESC, source, reference`, [from, to]),
    ]);
    return json(res, 200, { metrics, sources, period: { from, to, today } });
  }

  if (path === '/dashboard/lead-report') {
    const days = Number(url.searchParams.get('days') || 30);
    if (![7, 30, 90].includes(days)) throw ApiError.validation('Período inválido');
    const since = new Date(Date.now() - days * 86400000).toISOString();
    const rows = await q(`WITH cohort AS (
      SELECT l.id, NULLIF(TRIM(l.campaign), '') AS campaign,
        COALESCE(NULLIF(TRIM(l.source), ''), 'unknown') AS source,
        a.origin, a.reference_id,
        COALESCE(progress.started, FALSE) AS started,
        COALESCE(progress.replied, FALSE) AS replied,
        COALESCE(progress.finished, FALSE) AS finished
      FROM leads l
      LEFT JOIN LATERAL (
        SELECT origin, reference_id FROM whatsapp_ad_attribution
        WHERE lead_id = l.id ORDER BY CASE WHEN reference_id = 'unknown' THEN 1 ELSE 0 END, created_at, message_id LIMIT 1
      ) a ON true
      LEFT JOIN LATERAL (
        SELECT BOOL_OR(TRUE) AS started,
          BOOL_OR(c.automation_status IN ('completed', 'transferred')) AS finished,
          BOOL_OR(EXISTS (
            SELECT 1 FROM whatsapp_messages incoming
            WHERE incoming.conversation_id = c.id AND incoming.direction = 'incoming'
              AND incoming.created_at > outbound.first_sent
          )) AS replied
        FROM whatsapp_conversations c
        JOIN LATERAL (
          SELECT MIN(e.created_at) AS started_at FROM lead_events e
          WHERE e.lead_id = l.id AND e.type = 'automation_started' AND e.created_at >= c.created_at
        ) automation ON automation.started_at IS NOT NULL
        LEFT JOIN LATERAL (
          SELECT MIN(m.created_at) AS first_sent FROM whatsapp_messages m
          WHERE m.conversation_id = c.id AND m.direction = 'outgoing'
            AND m.sent_by_user_id IS NULL AND m.status IN ('sent', 'delivered', 'read')
            AND m.created_at >= automation.started_at
        ) outbound ON true
        WHERE c.lead_id = l.id
      ) progress ON true
      WHERE l.created_at >= $1
    )
    SELECT campaign, source, origin, reference_id, COUNT(*)::int AS leads,
      COUNT(*) FILTER (WHERE started)::int AS started,
      COUNT(*) FILTER (WHERE replied)::int AS replied,
      COUNT(*) FILTER (WHERE finished)::int AS finished
    FROM cohort GROUP BY campaign, source, origin, reference_id
    ORDER BY replied DESC, leads DESC`, [since]);
    const meta = await resolveAdCampaigns(user.id, rows.filter(row => row.origin === 'ad_referral' || row.origin === 'message_tag')
      .map(row => ({ id: String(row.reference_id || ''), campaignId: row.origin === 'message_tag' }))).catch(() => new Map<string, { id: string; name: string }>());
    const origins = new Map<string, number>();
    const campaigns = new Map<string, { key: string; name: string; source: string; leads: number; replied: number; started: number }>();
    const automation = { leads: 0, started: 0, replied: 0, finished: 0 };
    let unattributed = 0;
    for (const row of rows) {
      const matched = meta.get(row.reference_id);
      const source = row.origin === 'ad_referral' || matched ? 'meta_ads' : row.origin === 'message_tag' ? 'campaign_link' : row.source;
      origins.set(source, (origins.get(source) || 0) + row.leads);
      automation.leads += row.leads;
      automation.started += row.started;
      automation.replied += row.replied;
      automation.finished += row.finished;
      if (!matched && !row.campaign) {
        if (row.origin) unattributed += row.leads;
        continue;
      }
      const key = matched ? 'meta:' + matched.id : source + ':' + row.campaign.toLowerCase();
      const campaign = campaigns.get(key) || { key, name: matched?.name || row.campaign, source, leads: 0, replied: 0, started: 0 };
      campaign.leads += row.leads;
      campaign.replied += row.replied;
      campaign.started += row.started;
      campaigns.set(key, campaign);
    }
    return json(res, 200, { days, automation, unattributed,
      origins: [...origins].map(([source, leads]) => ({ source, leads })).sort((a, b) => b.leads - a.leads),
      campaigns: [...campaigns.values()].sort((a, b) => b.replied - a.replied || b.leads - a.leads || a.name.localeCompare(b.name)).slice(0, 3),
    });
  }

  if (path === '/dashboard/metrics') {
    const q = getQuery(url);
    const dateFrom = q.from || new Date(Date.now() - 30 * 86400000).toISOString();
    const dateTo = q.to || new Date().toISOString();
    const total = Math.max(await count(`SELECT ${portableCount()} as c FROM leads WHERE created_at BETWEEN ? AND ?`, dateFrom, dateTo), 1);
    const won = await count(`SELECT ${portableCount()} as c FROM leads WHERE status = 'won' AND created_at BETWEEN ? AND ?`, dateFrom, dateTo);
    const metrics = {
      leads_today: await count(`SELECT ${portableCount()} as c FROM leads WHERE created_at >= ?`, new Date(new Date().setUTCHours(0, 0, 0, 0)).toISOString()),
      leads_period: await count(`SELECT ${portableCount()} as c FROM leads WHERE created_at BETWEEN ? AND ?`, dateFrom, dateTo),
      qualified: await count(`SELECT ${portableCount()} as c FROM leads WHERE stage_id NOT IN ('stage_new') AND created_at BETWEEN ? AND ?`, dateFrom, dateTo),
      in_attendance: await count(`SELECT ${portableCount()} as c FROM leads WHERE stage_id IN ('stage_atend','stage_orc','stage_neg') AND status = 'active'`),
      quotes: await count(`SELECT ${portableCount()} as c FROM quotes WHERE created_at BETWEEN ? AND ?`, dateFrom, dateTo),
      negotiations: await count(`SELECT ${portableCount()} as c FROM leads WHERE stage_id = 'stage_neg' AND status = 'active'`),
      won,
      lost: await count(`SELECT ${portableCount()} as c FROM leads WHERE status = 'lost' AND created_at BETWEEN ? AND ?`, dateFrom, dateTo),
      conversion_rate: Math.round((won / total) * 100),
      pipeline_value: Number(((await q1(`SELECT COALESCE(SUM(estimated_value),0) as v FROM leads WHERE status = 'active'`)) as any)?.v ?? 0),
      won_value: Number(((await q1(`SELECT COALESCE(SUM(amount),0) as v FROM quotes WHERE status IN ('accepted', 'approved')`)) as any)?.v ?? 0),
    };
    return json(res, 200, { metrics, range: { from: dateFrom, to: dateTo } });
  }

  if (path === '/dashboard/leads-by-period') {
    const rows = await q(`SELECT ${portableDate('created_at')} as day, ${portableCount()} as count FROM leads WHERE created_at >= ${portableNowMinusDays(30)} GROUP BY ${portableDate('created_at')} ORDER BY day ASC`);
    return json(res, 200, { data: rows });
  }

  if (path === '/dashboard/leads-by-source') {
    const rows = await q(`SELECT COALESCE(source, 'site') as source, ${portableCount()} as count FROM leads GROUP BY source ORDER BY count DESC`);
    return json(res, 200, { data: rows });
  }

  if (path === '/dashboard/leads-by-service') {
    const rows = await q(`SELECT COALESCE(s.name, 'Não definido') as service, ${portableCount()} as count FROM leads l LEFT JOIN services s ON s.id = l.service_id GROUP BY s.id ORDER BY count DESC`);
    return json(res, 200, { data: rows });
  }

  if (path === '/dashboard/funnel') {
    const stages = (await q(`SELECT id, name, color, position FROM pipeline_stages WHERE active = 1 ORDER BY position`)) as any[];
    const counts = (await q(`SELECT stage_id, ${portableCount()} as count FROM leads WHERE status = 'active' GROUP BY stage_id`)) as any[];
    const map: Record<string, number> = {};
    for (const c of counts) map[c.stage_id] = c.count;
    return json(res, 200, { data: stages.map(s => ({ id: s.id, name: s.name, color: s.color, count: map[s.id] || 0 })) });
  }

  if (path === '/dashboard/whatsapp-attribution') {
    const days = Number(url.searchParams.get('days') || 30);
    if (![7, 30, 90].includes(days)) throw ApiError.validation('Período inválido');
    const since = new Date(Date.now() - days * 86400000).toISOString();
    const data = await q(`
      SELECT a.origin, a.account_id, a.reference_id,
        COUNT(DISTINCT a.conversation_id)::int AS conversations,
        COUNT(DISTINCT l.id)::int AS leads,
        COUNT(DISTINCT CASE WHEN l.status = 'won' THEN l.id END)::int AS won,
        COUNT(DISTINCT o.id)::int AS quotes,
        COUNT(DISTINCT CASE WHEN o.status IN ('accepted', 'approved') THEN o.id END)::int AS accepted
      FROM whatsapp_ad_attribution a
      LEFT JOIN leads l ON l.id = a.lead_id
      LEFT JOIN quotes o ON o.lead_id = l.id AND o.status != 'deleted'
      WHERE a.created_at >= $1
      GROUP BY a.origin, a.account_id, a.reference_id
      ORDER BY conversations DESC, a.reference_id`, [since]);
    const summary = await q1(`
      SELECT COUNT(DISTINCT c.id)::int AS conversations,
        COUNT(DISTINCT CASE WHEN a.message_id IS NOT NULL THEN c.id END)::int AS attributed
      FROM whatsapp_conversations c
      JOIN whatsapp_messages m ON m.conversation_id = c.id AND m.direction = 'incoming' AND m.created_at >= $1
      LEFT JOIN whatsapp_ad_attribution a ON a.conversation_id = c.id AND a.created_at >= $1`, [since]);
    return json(res, 200, { data, summary, since });
  }

  if (path === '/dashboard/campaigns') {
    const rows = await q(`SELECT COALESCE(campaign, 'Sem campanha') as campaign, COALESCE(source, 'site') as source, ${portableCount()} as leads, SUM(CASE WHEN status='won' THEN 1 ELSE 0 END) as won FROM leads WHERE campaign IS NOT NULL OR source IS NOT NULL GROUP BY campaign, source ORDER BY leads DESC`);
    return json(res, 200, { data: rows });
  }

  throw ApiError.notFound('Endpoint dashboard');
});
