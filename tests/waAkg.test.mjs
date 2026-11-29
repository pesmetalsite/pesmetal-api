import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import {
  provisionWaAkg, waAkgStatus, waAkgQr, waAkgWebhook, waAkgChats,
  waAkgHistory, waAkgMedia, sendWaAkgText, readWaAkgEvent,
} from '../dist/services/waAkg.js';

test('WA-AKG session, QR, signed webhook, history, text and PDF', async (t) => {
  const session = 'pesmetal-test';
  const number = '5515999990000';
  const jid = number + '@s.whatsapp.net';
  const secret = 'test-secret-with-at-least-forty-characters';
  Object.assign(process.env, {
    WA_AKG_SESSION_ID: session, WA_AKG_WEBHOOK_SECRET: secret,
    WA_AKG_BASE_URL: 'https://gateway.invalid', WA_AKG_API_KEY: 'test-key',
  });
  let status;
  let hook;
  const target = 'https://pesmetal.invalid/webhook/wa-akg';
  const reply = (data) => Response.json({ status: true, data });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const parsed = new URL(url);
    const path = parsed.pathname;
    assert.equal(options.headers['x-api-key'], 'test-key');
    if (path === '/api/sessions/' + session) {
      return status ? reply({ sessionId: session, status }) : new Response(null, { status: 404 });
    }
    if (path === '/api/sessions') {
      assert.deepEqual(JSON.parse(options.body), { name: 'Pesmetal', sessionId: session });
      status = 'DISCONNECTED';
      return reply({});
    }
    if (path.endsWith('/start')) { status = 'CONNECTING'; return reply({}); }
    if (path.endsWith('/qr')) return Response.json({ base64: 'data:image/png;base64,YWJj' });
    if (path === '/api/webhooks/' + session) {
      if (options.method === 'GET') return reply(hook ? [hook] : []);
      const body = JSON.parse(options.body);
      assert.equal(body.url, target);
      assert.equal(body.secret, secret);
      hook = { ...body, isActive: true };
      return reply({});
    }
    if (path === '/api/chat/' + session) return reply([{ jid }, { jid: '123@g.us' }]);
    if (path.endsWith('/search')) {
      assert.equal(parsed.searchParams.get('jid'), jid);
      return reply([{ id: 'first-message', remoteJid: jid, content: 'Oi', timestamp: '2026-11-27T15:00:00Z' }]);
    }
    if (path.endsWith('/send')) {
      assert.equal(decodeURIComponent(path.split('/')[4]), jid);
      assert.deepEqual(JSON.parse(options.body), { message: { text: 'Olá' } });
      assert.ok(options.headers['x-socio-outbound-signature']);
      return reply({ key: { id: 'sent-text', fromMe: true, remoteJid: jid } });
    }
    if (path.endsWith('/media')) {
      assert.equal(options.body.get('type'), 'document');
      const file = options.body.get('file');
      assert.equal(file.type, 'application/pdf');
      assert.equal(file.name, 'orcamento.pdf');
      assert.equal(await file.text(), '%PDF-1.7');
      return reply({ key: { id: 'sent-pdf' } });
    }
    assert.fail('Unexpected request ' + path);
  });

  await provisionWaAkg();
  assert.equal((await waAkgQr()).status, 'connecting');
  status = 'CONNECTED';
  assert.equal(await waAkgStatus(), 'open');
  assert.equal((await waAkgQr()).qr, null);
  await waAkgWebhook(target);
  await waAkgWebhook(target);
  assert.equal(hook.isActive, true);
  assert.equal((await waAkgChats()).length, 1);
  assert.equal((await waAkgHistory(jid, 20))[0].message.conversation, 'Oi');
  assert.equal((await sendWaAkgText(number, 'Olá')).key.id, 'sent-text');
  assert.equal((await waAkgMedia({ number, mediaType: 'document', media: Buffer.from('%PDF-1.7').toString('base64'), fileName: 'orcamento.pdf' })).key.id, 'sent-pdf');

  const raw = Buffer.from(JSON.stringify({
    event: 'message.received', sessionId: session,
    data: { from: jid, id: 'webhook-id', content: 'Resposta' },
  }));
  const signature = 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');
  assert.equal(readWaAkgEvent(raw, signature).data.message.conversation, 'Resposta');
  assert.throws(() => readWaAkgEvent(raw, 'invalid'), { status: 401 });
});
