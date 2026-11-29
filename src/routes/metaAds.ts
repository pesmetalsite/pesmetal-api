import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { authenticate } from '../lib/auth.js';
import { q1, qe } from '../lib/db.js';
import { ApiError, asyncHandler } from '../lib/errors.js';
import { json, readBody } from '../lib/http.js';

const dashboardOrigin = 'https://pesmetal.com.br';
type AdAccount = { id: string; name: string };
const graph = 'https://graph.facebook.com';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const version = () => process.env.META_ADS_GRAPH_VERSION || 'v27.0';

function configured() {
  return Boolean(process.env.META_ADS_APP_ID && process.env.META_ADS_APP_SECRET &&
    /^[a-f0-9]{64}$/i.test(process.env.META_ADS_TOKEN_KEY || '') && process.env.API_BASE_URL);
}

function callbackUrl() {
  return new URL('/meta-ads/callback', process.env.API_BASE_URL).href;
}

function encrypt(token: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(process.env.META_ADS_TOKEN_KEY!, 'hex'), iv);
  const encrypted = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
}

function decrypt(value: string) {
  const data = Buffer.from(value, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(process.env.META_ADS_TOKEN_KEY!, 'hex'), data.subarray(0, 12));
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
}

async function readMeta(path: string, params: Record<string, string>, token?: string): Promise<any> {
  const url = new URL('/' + version() + path, graph);
  const form = new URLSearchParams(params);
  const exchange = path === '/oauth/access_token';
  if (token) form.set('appsecret_proof', createHmac('sha256', process.env.META_ADS_APP_SECRET!).update(token).digest('hex'));
  if (!exchange) url.search = form.toString();
  const response = await fetch(url, {
    ...(exchange ? { method: 'POST', body: form } : {}),
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    redirect: 'error', signal: AbortSignal.timeout(12000),
  });
  const body: any = await response.json().catch(() => null);
  if (!response.ok || !body || body.error) throw ApiError.integration('A Meta não autorizou a consulta. Confira as permissões da conta.');
  return body;
}

async function listAccounts(token: string): Promise<{ accounts: AdAccount[]; partial: boolean }> {
  const accounts = new Map<string, AdAccount>();
  let after = '';
  for (let page = 0; page < 10; page++) {
    const result = await readMeta('/me/adaccounts', { fields: 'id,name', limit: '100', ...(after ? { after } : {}) }, token);
    if (!Array.isArray(result.data)) throw ApiError.integration('A Meta retornou uma lista de contas inválida.');
    for (const account of result.data) {
      const id = String(account?.id || '').replace(/^act_/, '');
      if (!/^\d{4,30}$/.test(id)) continue;
      accounts.set(id, { id, name: String(account.name || 'Conta de anúncios ' + id).slice(0, 200) });
    }
    if (!result.paging?.next) return { accounts: [...accounts.values()], partial: false };
    const next = result.paging?.cursors?.after;
    if (typeof next !== 'string' || !next || next === after) break;
    after = next;
  }
  return { accounts: [...accounts.values()], partial: true };
}

export async function resolveAdCampaigns(userId: string, references: { id: string; campaignId: boolean }[]) {
  const groups = [false, true].map(campaignId => ({
    campaignId,
    ids: [...new Set(references.filter(ref => ref.campaignId === campaignId && /^\d{6,30}$/.test(ref.id))
      .map(ref => ref.id))].slice(0, 100),
  }));
  const campaigns = new Map<string, { id: string; name: string }>();
  if (!groups.some(group => group.ids.length) || !configured()) return campaigns;
  const connection = await q1('SELECT token_cipher FROM meta_ads_connections WHERE user_id = $1 AND expires_at > now()', [userId]);
  if (!connection) return campaigns;
  const token = decrypt(connection.token_cipher);
  await Promise.all(groups.flatMap(({ campaignId, ids }) => [0, 50].map(async offset => {
    const batch = ids.slice(offset, offset + 50);
    if (!batch.length) return;
    const result = await readMeta('/', { ids: batch.join(','), fields: campaignId ? 'id,name' : 'campaign{id,name}' }, token)
      .catch(() => null);
    for (const id of batch) {
      const campaign = campaignId ? result?.[id] : result?.[id]?.campaign;
      if (campaign?.id && campaign?.name) campaigns.set(id, campaign);
    }
  })));
  return campaigns;
}

export const metaAdsRouter = asyncHandler(async (req, res, url) => {
  const path = url.pathname;
  if (path === '/meta-ads/callback' && req.method === 'GET') {
    const redirect = (result: string) => {
      res.writeHead(303, { Location: `${dashboardOrigin}/conexoes?meta=${result}`, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
      res.end();
    };
    const state = url.searchParams.get('state') || '';
    if (!configured() || !/^[a-f0-9]{64}$/.test(state)) return redirect('error');
    const pending = await q1('DELETE FROM meta_ads_oauth_states WHERE state_hash = $1 AND expires_at > now() RETURNING user_id', [digest(state)]);
    const code = url.searchParams.get('code');
    if (!pending || !code || code.length > 5000) return redirect('error');
    try {
      const client = { client_id: process.env.META_ADS_APP_ID!, client_secret: process.env.META_ADS_APP_SECRET! };
      const short = await readMeta('/oauth/access_token', { ...client, redirect_uri: callbackUrl(), code });
      const token = await readMeta('/oauth/access_token', { ...client, grant_type: 'fb_exchange_token', fb_exchange_token: short.access_token });
      if (typeof token.access_token !== 'string' || !Number.isFinite(Number(token.expires_in)) || Number(token.expires_in) <= 0) return redirect('error');
      const { accounts: allowed } = await listAccounts(token.access_token);
      if (!allowed.length) return redirect('no-account');
      await qe(`INSERT INTO meta_ads_connections (user_id, token_cipher, account_ids, expires_at)
        VALUES ($1, $2, $3, $4) ON CONFLICT (user_id) DO UPDATE SET token_cipher = excluded.token_cipher,
        account_ids = excluded.account_ids, selected_account_id = NULL, expires_at = excluded.expires_at`,
      [pending.user_id, encrypt(token.access_token), JSON.stringify(allowed), new Date(Date.now() + Number(token.expires_in) * 1000).toISOString()]);
      return redirect('connected');
    } catch { return redirect('error'); }
  }

  const user = await authenticate(req);
  if (!user) throw ApiError.unauthorized();
  res.setHeader('Cache-Control', 'no-store');

  if (path === '/meta-ads/status' && req.method === 'GET') {
    const linked = await q1('SELECT account_ids, expires_at, selected_account_id FROM meta_ads_connections WHERE user_id = $1', [user.id]);
    const connected = Boolean(linked && new Date(linked.expires_at).getTime() > Date.now() && configured());
    return json(res, 200, { configured: configured(), connected, selectedAccount: connected ? linked.selected_account_id : null, accounts: connected ? JSON.parse(linked.account_ids).map((item: AdAccount | string) => typeof item === 'string' ? { id: item, name: 'Conta de anúncios ' + item } : item) : [] });
  }

  if (path === '/meta-ads/connect' && req.method === 'POST') {
    if (!configured()) throw new ApiError(503, 'integration_error', 'O aplicativo Meta da Pesmetal ainda não foi configurado.');
    const state = randomBytes(32).toString('hex');
    await qe('DELETE FROM meta_ads_oauth_states WHERE user_id = $1 OR expires_at <= now()', [user.id]);
    await qe('INSERT INTO meta_ads_oauth_states (state_hash, user_id, expires_at) VALUES ($1, $2, $3)',
      [digest(state), user.id, new Date(Date.now() + 600000).toISOString()]);
    const target = new URL('/' + version() + '/dialog/oauth', 'https://www.facebook.com');
    target.search = new URLSearchParams({ client_id: process.env.META_ADS_APP_ID!, redirect_uri: callbackUrl(),
      state, response_type: 'code', scope: 'ads_read' }).toString();
    return json(res, 200, { url: target.href });
  }

  if (path === '/meta-ads/select' && req.method === 'POST') {
    const { account } = await readBody(req) as { account?: string };
    if (typeof account !== 'string' || !/^\d{4,30}$/.test(account)) throw ApiError.validation('Selecione uma conta de anúncios.');
    const connection = await q1('SELECT account_ids, token_cipher FROM meta_ads_connections WHERE user_id = $1 AND expires_at > now()', [user.id]);
    if (!connection || !JSON.parse(connection.account_ids).some((item: AdAccount | string) => (typeof item === 'string' ? item : item.id) === account)) {
      throw ApiError.forbidden('Esta conta não está disponível para o Facebook conectado.');
    }
    const selected = await q1('UPDATE meta_ads_connections SET selected_account_id = $1 WHERE user_id = $2 AND token_cipher = $3 AND expires_at > now() RETURNING selected_account_id', [account, user.id, connection.token_cipher]);
    if (!selected) throw ApiError.validation('A conexão mudou. Selecione a conta novamente.');
    return json(res, 200, { selectedAccount: selected.selected_account_id });
  }

  if (path === '/meta-ads/disconnect' && req.method === 'POST') {
    await qe('DELETE FROM meta_ads_oauth_states WHERE user_id = $1', [user.id]);
    await qe('DELETE FROM meta_ads_connections WHERE user_id = $1', [user.id]);
    return json(res, 200, { ok: true });
  }

  if (path === '/meta-ads/report' && req.method === 'GET') {
    const connection = configured() ? await q1('SELECT token_cipher, account_ids, selected_account_id FROM meta_ads_connections WHERE user_id = $1 AND expires_at > now()', [user.id]) : null;
    if (!connection) return json(res, 200, { connected: false, accounts: [] });
    const from = url.searchParams.get('from');
    const to = url.searchParams.get('to');
    const adLevel = url.searchParams.get('level') === 'ad';
    const isDay = (day: string) => /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
    if (adLevel && (!from || !to || !isDay(from) || !isDay(to) || from > to)) throw ApiError.validation('Informe um período válido.');
    if (adLevel && !connection.selected_account_id) return json(res, 200, { connected: true, selectionRequired: true, accounts: [] });
    const token = decrypt(connection.token_cipher);
    const { accounts, partial: accountListPartial } = adLevel
      ? { accounts: JSON.parse(connection.account_ids).map((item: AdAccount | string) =>
        typeof item === 'string' ? { id: item, name: 'Conta de anúncios ' + item } : item) as AdAccount[], partial: false }
      : await listAccounts(token);
    const requested = adLevel ? connection.selected_account_id : url.searchParams.get('account');
    const selected = requested ? accounts.find(item => item.id === requested) : accounts[0];
    if (requested && !selected) throw ApiError.forbidden('Esta conta não está disponível para o Facebook conectado.');
    const report = await Promise.all((selected ? [selected] : []).map(async item => {
      try {
        const result = await readMeta('/act_' + item.id + '/insights', {
          ...(adLevel ? { level: 'ad', time_range: JSON.stringify({ since: from, until: to }), limit: '500',
            fields: 'ad_id,ad_name,campaign_name,account_currency,spend,impressions,clicks,inline_link_clicks,actions' }
            : { level: 'campaign', date_preset: 'last_30d', limit: '50',
              fields: 'campaign_id,campaign_name,account_currency,spend,impressions,clicks,actions' }),
        }, token);
        const rows = result.data.map((row: any) => ({
          id: row.ad_id || row.campaign_id, name: row.ad_name || row.campaign_name, campaign: row.campaign_name,
          linkClicks: Number(row.inline_link_clicks || 0), currency: row.account_currency,
          spend: Number(row.spend || 0), impressions: Number(row.impressions || 0), clicks: Number(row.clicks || 0),
          messagingConversations: row.actions?.find((action: any) => action.action_type === 'onsite_conversion.messaging_conversation_started_7d')?.value ?? null,
        }));
        return { ...item, rows, partial: Boolean(result.paging?.next) };
      } catch { return { ...item, unavailable: true, rows: [] }; }
    }));
    return json(res, 200, { connected: true, accounts: report, availableAccounts: accounts, accountListPartial });
  }
  throw ApiError.notFound('Endpoint Meta Ads');
});
