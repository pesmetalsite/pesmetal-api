import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import pg from 'pg';

test('WhatsApp menu routes every option, blocks outsiders and notifies each distinct message', { skip: !process.env.PESMETAL_ROUTING_TEST_DB }, async (t) => {
  const secret = 'test-only-secret-at-least-forty-characters';
  const session = 'pesmetal-test';
  const original = new URL(process.env.PESMETAL_ROUTING_TEST_DB);
  const schema = 'wa_route_test_' + randomBytes(8).toString('hex');
  const admin = new pg.Pool({ connectionString: original.href });
  await admin.query('CREATE SCHEMA ' + schema);
  t.after(async () => {
    try { await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); }
    finally { await admin.end(); }
  });
  original.searchParams.set('options', '-c search_path=' + schema);
  Object.assign(process.env, {
    DATABASE_URL: original.href, JWT_SECRET: 'test-only-jwt-secret-at-least-32-characters',
    WHATSAPP_PROVIDER: 'wa-akg', WA_AKG_BASE_URL: 'https://test.invalid',
    WA_AKG_API_KEY: 'isolated-test-key', WA_AKG_SESSION_ID: session,
    WA_AKG_WEBHOOK_SECRET: secret, LOG_LEVEL: 'error',
  });
  const { migrate, q, q1, qe } = await import('../dist/lib/db.js');
  const { AutomationRepository } = await import('../dist/repositories/automationRepo.js');
  const { webhookHandler } = await import('../dist/routes/webhook.js');
  assert.equal((await q1('SELECT current_schema() AS schema')).schema, schema);
  await migrate();

  const stages = ['stage_orc', 'stage_atend', 'stage_cald', 'stage_usin', 'stage_sold', 'stage_proj'];
  for (const stage of ['stage_new', ...stages]) {
    await qe('INSERT INTO pipeline_stages (id, name, is_initial) VALUES (?, ?, ?)', [stage, stage, Number(stage === 'stage_new')]);
  }
  await qe("INSERT INTO whatsapp_instances (id, name, instance_name, active) VALUES ('inst_test', 'Teste', ?, 1)", [session]);
  await AutomationRepository.insert({
    id: 'test-routing', name: 'Triagem de teste', trigger: 'new_contact', status: 'active',
    initial_message: 'Menu de teste',
    options: JSON.stringify(stages.map(stage => ({ label: stage, stage_id: stage, transfer_human: true, message: 'Encaminhado' }))),
    instance_ids: JSON.stringify([session]),
  });

  let sent = 0;
  let failNext = false;
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (failNext) { failNext = false; return new Response(null, { status: 502 }); }
    const jid = decodeURIComponent(new URL(url).pathname.split('/')[4]);
    assert.equal(typeof JSON.parse(opts.body).message.text, 'string');
    return Response.json({ status: true, data: { key: { id: 'sent-' + (++sent), fromMe: true, remoteJid: jid } } });
  });
  let messageIndex = 0;
  async function inbound(phone, content, id = 'inbound-' + (++messageIndex), extra = {}) {
    const raw = Buffer.from(JSON.stringify({
      event: 'message.received', sessionId: session,
      data: { id, from: phone + '@s.whatsapp.net', content, pushName: 'Teste', ...extra },
    }));
    const req = new PassThrough();
    req.method = 'POST';
    req.headers = { 'x-webhook-signature': 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex') };
    const res = { getHeader() {}, setHeader() {}, writeHead(code) { this.code = code; }, end() {} };
    const handled = webhookHandler(req, res, new URL('https://api.invalid/webhook/wa-akg'));
    req.end(raw);
    await handled;
    assert.equal(res.code, 200);
    return id;
  }

  for (const [index, stage] of stages.entries()) {
    const phone = '55159999000' + (index + 10);
    process.env.WHATSAPP_AUTOMATION_ALLOWED_SENDER = phone;
    const before = sent;
    await inbound(phone, 'Ola');
    const lead = await q1('SELECT id, stage_id FROM leads WHERE phone = ?', [phone]);
    assert.equal(lead.stage_id, 'stage_new');
    await inbound(phone, String(index + 1));
    assert.deepEqual(await q1('SELECT stage_id, interest FROM leads WHERE id = ?', [lead.id]), { stage_id: stage, interest: stage });
    assert.equal((await q1('SELECT automation_status FROM whatsapp_conversations WHERE lead_id = ?', [lead.id])).automation_status, 'transferred');
    assert.equal(sent, before + 2);
    const id = await inbound(phone, 'Mais detalhes');
    await Promise.all([inbound(phone, 'Mais detalhes', id), inbound(phone, 'Mais detalhes', id)]);
    assert.equal(sent, before + 2);
    const notices = await q("SELECT body FROM notifications WHERE type = 'new_message_popup' AND data LIKE ? ORDER BY created_at", ['%' + lead.id + '%']);
    assert.deepEqual(notices.map(x => x.body), [String(index + 1), 'Mais detalhes']);
  }

  const before = sent;
  await inbound('5515999900077', 'Ola');
  assert.equal(sent, before);
  const neutral = await q1('SELECT stage_id FROM leads WHERE phone = ?', ['5515999900077']);
  assert.equal(neutral.stage_id, 'stage_new');

  const retryPhone = '5515999900088';
  process.env.WHATSAPP_AUTOMATION_ALLOWED_SENDER = retryPhone;
  failNext = true;
  await inbound(retryPhone, 'Ola');
  const contact = await q1('SELECT id FROM contacts WHERE phone = ?', [retryPhone]);
  const retryConv = await q1('SELECT * FROM whatsapp_conversations WHERE contact_id = ?', [contact.id]);
  assert.equal(retryConv.automation_status, 'idle');
  assert.equal(retryConv.automation_id, null);
  await inbound(retryPhone, 'Ola novamente');
  assert.equal((await q1('SELECT current_node FROM whatsapp_conversations WHERE id = ?', [retryConv.id])).current_node, 'menu');

  const attachmentId = 'test-photo-id';
  await inbound(retryPhone, '', attachmentId, {
    type: 'IMAGE', fileUrl: '/api/media/' + session + '-' + attachmentId + '.jpeg',
  });
  const photo = await q1('SELECT type, media_url FROM whatsapp_messages WHERE external_id = ?', [attachmentId]);
  assert.equal(photo.type, 'image');
  assert.equal(photo.media_url, '/api/media/' + session + '-' + attachmentId + '.jpeg');

  const { createNotification, listNotifications, markAllNotificationsRead } = await import('../dist/services/notifications.js');
  const notificationId = await createNotification({ title: 'Compartilhada' });
  await markAllNotificationsRead('test-admin-a', true);
  assert.ok(!(await listNotifications('test-admin-a', { includeGlobal: true })).some(n => n.id === notificationId));
  assert.ok((await listNotifications('test-admin-b', { includeGlobal: true })).some(n => n.id === notificationId));

  await qe(`INSERT INTO users (id,email,name,password_hash,role)
    VALUES ('test-owner','owner@example.invalid','Owner','unused','atendente'),
    ('test-peer','peer@example.invalid','Peer','unused','atendente')`);
  const { QuoteRepository } = await import('../dist/repositories/miscRepos.js');
  await qe("INSERT INTO quotes (id,title,status) VALUES ('approved-test','Teste','accepted')");
  assert.equal(await QuoteRepository.markSent('approved-test', 'test-owner'), 'accepted');

  const { signToken } = await import('../dist/lib/auth.js');
  const { appointmentsRouter } = await import('../dist/routes/appointments.js');
  const { whatsappRouter } = await import('../dist/routes/whatsapp.js');
  async function request(handler, method, path, body, userId = 'test-owner') {
    const req = new PassThrough();
    req.method = method;
    req.headers = { authorization: 'Bearer ' + signToken({ userId, email: userId + '@example.invalid', role: 'atendente' }), host: 'api.invalid' };
    const res = { getHeader() {}, setHeader() {}, writeHead(code) { this.code = code; }, end() {} };
    const promise = handler(req, res, new URL('https://api.invalid' + path));
    req.end(JSON.stringify(body));
    await promise;
    return res.code;
  }
  await qe("INSERT INTO appointments (id,user_id,title,date) VALUES ('test-appointment','test-owner','Teste','2026-12-01')");
  assert.equal(await request(appointmentsRouter, 'PUT', '/appointments/test-appointment', { title: 'Outro' }, 'test-peer'), 403);
  assert.equal(await request(appointmentsRouter, 'PUT', '/appointments/test-appointment', { title: '' }), 422);
  assert.equal(await request(appointmentsRouter, 'PUT', '/appointments/test-appointment', { title: 'Editado', time: null }), 200);

  const prior = sent;
  const path = '/whatsapp/conversations/' + retryConv.id + '/messages';
  const result = await Promise.all([request(whatsappRouter, 'POST', path, { text: 'Resposta', client_id: 'same' }), request(whatsappRouter, 'POST', path, { text: 'Resposta', client_id: 'same' })]);
  assert.deepEqual(result.sort(), [200, 201]);
  assert.equal(sent, prior + 1);

  const taggedId = 'tagged-meta-message';
  await inbound('5515999900077', 'Ola PESMETA-1106023905351040-120012345678', taggedId);
  await inbound('5515999900077', 'Ola PESMETA-1106023905351040-120012345678', taggedId);
  const attribution = await q('SELECT origin, account_id, reference_id FROM whatsapp_ad_attribution WHERE message_id = ?', [taggedId]);
  assert.deepEqual(attribution, [{ origin: 'message_tag', account_id: '1106023905351040', reference_id: '120012345678' }]);
  await inbound('5515999900077', 'Outra campanha', 'native-meta-message', {
    referral: { source_type: 'ad', source_id: '120098765432', ctwa_clid: 'test.click-id' },
  });
  const native = await q1('SELECT origin, reference_id FROM whatsapp_ad_attribution WHERE message_id = ?', ['native-meta-message']);
  assert.deepEqual(native, { origin: 'ad_referral', reference_id: '120098765432' });


  // OAuth uses a mock provider. The database is the isolated schema from this test.
  Object.assign(process.env, {
    META_ADS_APP_ID: 'test-id', META_ADS_APP_SECRET: 'test-only-secret',
    META_ADS_TOKEN_KEY: 'a'.repeat(64), API_BASE_URL: 'https://api.invalid',
  });
  await qe("INSERT INTO users (id,email,name,password_hash,role) VALUES ('test-manager','manager@example.invalid','Manager','unused','gestor')");
  const { metaAdsRouter } = await import('../dist/routes/metaAds.js');
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    if (url.hostname !== 'graph.facebook.com') return previousFetch(input, options);
    if (url.pathname.endsWith('/oauth/access_token')) {
      return Response.json({ access_token: 'mock-token-do-not-store-plain', expires_in: 43200 });
    }
    if (url.pathname.endsWith('/me/adaccounts')) {
      return Response.json(url.searchParams.has('after')
        ? { data: [{ id: 'act_88888888', name: 'Outra empresa' }] }
        : { data: [{ id: 'act_77777777', name: 'Minha conta' }], paging: { next: 'ignored URL', cursors: { after: 'next-page' } } });
    }
    const account = url.pathname.match(/act_(\d+)/)?.[1];
    if (url.pathname.endsWith('/insights')) {
      assert.equal(options.headers.Authorization, 'Bearer mock-token-do-not-store-plain');
      return Response.json({ data: [{ campaign_id: 'ad-' + account, campaign_name: 'Campanha ' + account, spend: '2.35', impressions: '11', clicks: '2' }] });
    }
    return Response.json({ id: 'act_' + account, account_status: 1 });
  };
  async function meta(method, path, userId = 'test-manager', role = 'gestor') {
    const req = new PassThrough();
    req.method = method;
    req.headers = { authorization: 'Bearer ' + signToken({ userId, email: userId + '@example.invalid', role }) };
    const res = {
      getHeader() {}, setHeader() {},
      writeHead(code, headers) { this.code = code; this.headers = headers; },
      end(body) { this.body = body ? JSON.parse(body) : null; },
    };
    await metaAdsRouter(req, res, new URL('https://api.invalid' + path));
    return res;
  }

  const start = await meta('POST', '/meta-ads/connect');
  assert.equal(start.code, 200);
  const consent = new URL(start.body.url);
  assert.equal(consent.origin, 'https://www.facebook.com');
  const callback = '/meta-ads/callback?code=test&state=' + consent.searchParams.get('state');
  assert.match((await meta('GET', callback)).headers.Location, /meta=connected$/);
  assert.match((await meta('GET', callback)).headers.Location, /meta=error$/);
  const stored = await q1('SELECT token_cipher FROM meta_ads_connections WHERE user_id = ?', ['test-manager']);
  assert.ok(stored.token_cipher && !stored.token_cipher.includes('mock-token-do-not-store-plain'));
  const report = await meta('GET', '/meta-ads/report');
  assert.equal(report.code, 200);
  assert.equal(report.body.availableAccounts.length, 2);
  assert.deepEqual(report.body.availableAccounts.map(account => account.id), ['77777777', '88888888']);
  assert.equal(report.body.accounts[0].rows[0].spend, 2.35);
  assert.equal((await meta('GET', '/meta-ads/report?account=88888888')).body.accounts[0].id, '88888888');
  assert.equal((await meta('GET', '/meta-ads/report?account=99999999')).code, 403);
  assert.equal((await meta('GET', '/meta-ads/report', 'test-peer', 'atendente')).body.connected, false);
  assert.equal((await meta('POST', '/meta-ads/disconnect')).code, 200);
  assert.equal((await meta('GET', '/meta-ads/report')).body.connected, false);

});
