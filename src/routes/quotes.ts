/**
 * Quotes Router — orçamentos com PDF (modelo real), envio WhatsApp, retenção e backup.
 *
 * Correções críticas aplicadas:
 * - PDF e envio exigem autenticação (nenhum endpoint público).
 * - Validação/normalização de telefone antes de chamar a Evolution (não envia lixo).
 * - Erros estruturados com código (sem vazar detalhes internos da Evolution no client).
 * - Log estruturado do envio (quote_id, customer, conversation, instance, resultado).
 * - Proteção anti-duplo-clique no envio (lock em memória por quote).
 * - PDF usa dados reais do cliente + dados da empresa (modelo real de orçamento).
 */
import PDFDocument from 'pdfkit';
import fs from 'node:fs';
import nodePath from 'node:path';
import { json, readBody, getQuery } from '../lib/http.js';
import { authenticate } from '../lib/auth.js';
import { QuoteRepository, LeadEventRepository } from '../repositories/miscRepos.js';
import { ContactRepository } from '../repositories/contactRepo.js';
import { ApiError, asyncHandler } from '../lib/errors.js';
import { q, q1, withTransaction } from '../lib/db.js';
import { Evolution } from '../services/evolution.js';
import { createNotification } from '../services/notifications.js';
import { logger } from '../lib/logger.js';
import { publish } from '../services/realtime.js';

/** Lock em memória contra duplo-clique no envio de um mesmo orçamento. */
const sendingLocks = new Set<string>();

function deserialize(q: any) {
  return { ...q, items: q.items ? (typeof q.items === 'string' ? JSON.parse(q.items) : q.items) : [] };
}

function formatCurrency(v: number, currency: string = 'R$') {
  const val = Number(v || 0);
  return `${currency} ${val.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtDate(d: string | null | undefined, fallback = '—'): string {
  if (!d) return fallback;
  const dt = new Date(d);
  if (isNaN(dt.getTime())) return String(d);
  return dt.toLocaleDateString('pt-BR');
}

/**
 * Normaliza e valida telefone brasileiro.
 * Aceita 10-11 dígitos (sem DDI) ou 12-13 iniciando em 55.
 * Retorna string normalizada ou null se inválido.
 */
function normalizeBrPhone(raw: string | null | undefined): string | null {
  const value = String(raw || '').trim();
  if (/^\d{10,15}@lid$/.test(value)) return value;
  const digits = value.replace(/\D/g, '');
  if (!digits) return null;
  if (digits.length === 10 || digits.length === 11) return `55${digits}`;
  if ((digits.length === 12 || digits.length === 13) && digits.startsWith('55')) return digits;
  if (digits.length === 12 || digits.length === 13) return `55${digits}`;
  return null;
}

async function loadCompanySettings(): Promise<Record<string, string>> {
  const rows = (await q(`SELECT key, value FROM company_settings`)) as any[];
  const map: Record<string, string> = {};
  for (const r of rows) map[r.key] = r.value;
  return map;
}

const BRL = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
function brl(value: number): string { return BRL.format(Number(value) || 0); }

function quoteSubtotal(items: any[]): number {
  return items.reduce((s, i) => s + (Number(i?.quantity ?? i?.qty ?? 1) * Number(i?.unit_price ?? i?.price ?? 0)), 0);
}

function quoteDiscount(subtotal: number, type?: string | null, value?: any): number {
  const v = Number(value) || 0;
  if (type === 'percent') return Math.min(subtotal, subtotal * (Math.min(100, Math.max(0, v)) / 100));
  if (type === 'fixed') return Math.min(subtotal, Math.max(0, v));
  return 0;
}

function computeQuoteAmount(items: any[], type?: string | null, value?: any, fallback?: any): number {
  const subtotal = quoteSubtotal(items);
  if (!items.length && Number(fallback)) return Number(fallback);
  return Math.round((subtotal - quoteDiscount(subtotal, type, value)) * 100) / 100;
}

function paymentLabel(quote: any, total: number): string {
  const method = quote.payment_method;
  const installments = Math.max(1, Number(quote.installments) || 1);
  if (method === 'pix') return 'Pix à vista';
  if (method === 'boleto') return 'Boleto bancário à vista';
  if (method === 'card') {
    if (installments > 1) return `Cartão de crédito em ${installments}x de ${brl(total / installments)}`;
    return 'Cartão de crédito à vista';
  }
  return 'A combinar';
}

function normalizeQuoteFields(body: any) {
  const method = ['pix', 'card', 'boleto'].includes(body?.payment_method) ? body.payment_method : null;
  const installments = method === 'card' ? Math.min(24, Math.max(1, Math.round(Number(body?.installments) || 1))) : (method ? 1 : null);
  const discountType = ['percent', 'fixed'].includes(body?.discount_type) ? body.discount_type : null;
  const discountValue = discountType ? Math.max(0, Number(body?.discount_value) || 0) : null;
  const discountLabel = discountType ? (String(body?.discount_label || '').trim().slice(0, 80) || null) : null;
  return { payment_method: method, installments, discount_type: discountType, discount_value: discountValue, discount_label: discountLabel };
}

function safeName(name: string | null | undefined): string {
  return String(name || 'cliente')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9-_]+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 60);
}

function generatePdfBuffer(quote: any, company: Record<string, string>): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', margin: 45 });
      const chunks: Buffer[] = [];
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const items: any[] = typeof quote.items === 'string' ? JSON.parse(quote.items || '[]') : (quote.items || []);

      const companyName = company.company_name || 'PES METAL';
      const companyPhone = company.company_phone || '(15) 99834-5539';
      const companyEmail = company.company_email || 'caldeirariapes@gmail.com';
      const companyWebsite = company.company_website || 'pesmetalcaldeiraria.com.br';
      const companyAddress = company.company_address || '';
      const companyCnpj = company.company_cnpj || '39.350.593.0001/51';

      // conteúdo fica acima da área do rodapé; rodapé fixo no fim de cada página
      const footerY = doc.page.height - doc.page.margins.bottom - 44; // ~750
      const pageBottom = footerY - 10;
      const line = (y: number) => { doc.moveTo(45, y).lineTo(555, y).strokeColor('#e5e8eb').lineWidth(1).stroke(); };
      const lineGreen = (y: number) => { doc.moveTo(45, y).lineTo(555, y).strokeColor('#1a9e5a').lineWidth(1).stroke(); };

      // Rodapé fixo no fim de CADA página (running footer)
      // `lineBreak:false` + altura fixa impedem que o rodapé gere paginação.
      const drawFooter = () => {
        const savedY = doc.y;
        doc.save();
        doc.font('Helvetica-Bold').fontSize(9).fillColor('#1a9e5a').text('PES METAL', 45, footerY, { width: 510, align: 'center', lineBreak: false });
        doc.font('Helvetica').fontSize(7.5).fillColor('#9aa3a1')
          .text('Caldeiraria · Soldagem · Usinagem', 45, footerY + 11, { width: 510, align: 'center', lineBreak: false })
          .text(`CNPJ: ${companyCnpj} · ${companyPhone}`, 45, footerY + 21, { width: 510, align: 'center', lineBreak: false })
          .text(`E-mail: ${companyEmail} · ${companyWebsite}`, 45, footerY + 31, { width: 510, align: 'center', lineBreak: false });
        doc.restore();
        doc.y = savedY;
      };
      // desenha rodapé na página NOVA logo após criar (síncrono, sem reentrância)
      const addPageWithFooter = () => {
        doc.addPage();
        drawFooter();
      };

      // ===== HEADER: empresa (esquerda) + nº/data (direita) =====
      doc.save().rect(0, 0, doc.page.width, 8).fill('#1a9e5a').restore();

      doc.font('Helvetica-Bold').fontSize(22).fillColor('#123c28').text(companyName.toUpperCase(), 45, 42, { width: 290 });
      doc.font('Helvetica').fontSize(7.5).fillColor('#1a9e5a').text('CALDEIRARIA  ·  SOLDAGEM  ·  USINAGEM', 45, 68, { width: 290, characterSpacing: 0.5 });
      doc.font('Helvetica').fontSize(8).fillColor('#5c6670')
        .text(`CNPJ ${companyCnpj}`, 45, 82, { width: 290 })
        .text(`${companyPhone}${companyEmail ? '  ·  ' + companyEmail : ''}`, 45, 93, { width: 290 })
        .text(`${companyAddress ? String(companyAddress).slice(0, 70) + '  ·  ' : ''}${companyWebsite}`, 45, 104, { width: 290 });

      doc.save().roundedRect(345, 40, 210, 78, 8).fill('#f1f7f3').restore();
      doc.font('Helvetica-Bold').fontSize(14).fillColor('#1a9e5a').text('ORÇAMENTO', 355, 51, { width: 190, align: 'right' });
      doc.font('Helvetica-Bold').fontSize(11).fillColor('#1f2328').text(`Nº ${quote.number || ''}`, 355, 71, { width: 190, align: 'right' });
      doc.font('Helvetica').fontSize(8).fillColor('#5c6670')
        .text(`Emitido em ${fmtDate(quote.created_at)}`, 355, 90, { width: 190, align: 'right' })
        .text(`Válido até ${quote.valid_until ? fmtDate(quote.valid_until) : fmtDate(new Date(Date.now() + 15 * 86400000).toISOString())}`, 355, 101, { width: 190, align: 'right' });

      line(126);
      drawFooter(); // rodapé da página 1 (páginas seguintes via addPageWithFooter)

      // ===== CLIENTE (layout adaptativo, sem campos vazios feios) =====
      const customerName = quote.contact_custom_name || quote.contact_name || quote.lead_name || '';
      const customerPhone = quote.contact_phone || '';
      const customerEmail = quote.contact_email || '';
      const customerDoc = quote.contact_document || '';
      const customerStateReg = quote.state_registration || '';
      const customerLine = quote.address_line || '';
      const customerNeighborhood = quote.address_neighborhood || '';
      const customerCity = quote.address_city || '';
      const customerState = quote.address_state || '';
      const customerZip = quote.address_zip || '';

      const clientFields: Array<[string, string]> = ([
        ['Nome/Razão Social', customerName],
        ['Telefone', customerPhone],
        ['E-mail', customerEmail],
        ['CPF/CNPJ', customerDoc],
        ['RG/IE', customerStateReg],
        ['Endereço', [customerLine, customerNeighborhood, [customerCity, customerState].filter(Boolean).join(' - '), customerZip].filter(Boolean).join(', ')],
      ] as Array<[string, string]>).filter(([, v]) => v && v.trim());

      doc.x = 45;
      doc.y = Math.max(doc.y, 140);
      doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#1a9e5a').text('DADOS DO CLIENTE', 45, doc.y, { characterSpacing: 0.6 });
      doc.moveDown(0.35);

      const clientRows: Array<[string, string]> = clientFields.length ? clientFields : [['Nome/Razão Social', '—']];
      const clientTop = doc.y;
      let clientH = 8;
      for (const [label, value] of clientRows) {
        const lh = doc.font('Helvetica-Bold').fontSize(8).heightOfString(label, { width: 85 });
        const vh = doc.font('Helvetica').fontSize(9).heightOfString(value, { width: 390 });
        clientH += Math.max(lh, vh) + 5;
      }
      doc.save().roundedRect(45, clientTop, 510, clientH + 8, 6).fill('#f7f9f8').restore();
      let cy = clientTop + 8;
      for (const [label, value] of clientRows) {
        const lh = doc.font('Helvetica-Bold').fontSize(8).heightOfString(label, { width: 85 });
        const vh = doc.font('Helvetica').fontSize(9).heightOfString(value, { width: 390 });
        doc.font('Helvetica-Bold').fontSize(8).fillColor('#6b7780').text(label, 56, cy, { width: 85 });
        doc.font('Helvetica').fontSize(9).fillColor('#1f2328').text(value, 148, cy, { width: 396 });
        cy += Math.max(lh, vh) + 5;
      }
      doc.y = clientTop + clientH + 16;
      doc.x = 45;

      // ===== ITENS: tabela com cabeçalho colorido e linhas zebradas =====
      doc.x = 45;
      doc.moveDown(1.1);
      doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#1a9e5a').text('ITENS DO ORÇAMENTO', 45, doc.y, { width: 510, characterSpacing: 0.6 });
      doc.moveDown(0.45);

      let computedTotal = 0;

      const drawTableHeader = () => {
        if (doc.y + 26 > pageBottom) addPageWithFooter();
        const y = doc.y;
        doc.save().roundedRect(45, y - 1, 510, 18, 3).fill('#1a9e5a').restore();
        doc.font('Helvetica-Bold').fontSize(7.8).fillColor('#ffffff');
        doc.text('#', 50, y + 4, { width: 22 });
        doc.text('DESCRIÇÃO', 76, y + 4, { width: 228 });
        doc.text('QTD', 306, y + 4, { width: 32, align: 'center' });
        doc.text('UN', 340, y + 4, { width: 30, align: 'center' });
        doc.text('VLR UNIT.', 372, y + 4, { width: 80, align: 'right' });
        doc.text('SUBTOTAL', 456, y + 4, { width: 94, align: 'right' });
        doc.y = y + 22;
      };

      if (items.length === 0) {
        drawTableHeader();
        doc.font('Helvetica').fontSize(9).fillColor('#6b7280').text('Nenhum item cadastrado.', 76, doc.y, { width: 450 });
        doc.y += 18;
      } else {
        drawTableHeader();
        items.forEach((item: any, idx: number) => {
          const qty = Number(item.quantity ?? item.qty ?? 1);
          const unit = Number(item.unit_price ?? item.price ?? 0);
          const lineTotal = qty * unit;
          computedTotal += lineTotal;

          const descH = doc.font('Helvetica').fontSize(9).heightOfString(String(item.description ?? '-'), { width: 228 });
          const rowH = Math.max(descH, 12) + 7;

          if (doc.y + rowH + 20 > pageBottom) {
            addPageWithFooter();
            doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#1a9e5a').text('ITENS DO ORÇAMENTO (continuação)', 45, doc.y, { width: 510, characterSpacing: 0.6 });
            doc.moveDown(0.45);
            drawTableHeader();
          }

          const rowY = doc.y;
          if (idx % 2 === 1) doc.save().rect(45, rowY - 2, 510, rowH).fill('#f6f9f7').restore();
          doc.font('Helvetica').fontSize(9).fillColor('#1f2328');
          doc.text(String(idx + 1), 50, rowY, { width: 22 });
          doc.text(String(item.description ?? '-'), 76, rowY, { width: 228 });
          doc.text(String(qty), 306, rowY, { width: 32, align: 'center' });
          doc.text(String(item.unit ?? ''), 340, rowY, { width: 30, align: 'center' });
          doc.text(brl(unit), 372, rowY, { width: 80, align: 'right' });
          doc.font('Helvetica-Bold').fontSize(9).fillColor('#1f2328').text(brl(lineTotal), 456, rowY, { width: 94, align: 'right' });
          doc.y = rowY + rowH;
        });

        const maxEmpty = Math.max(0, Math.floor((pageBottom - 180 - doc.y) / 15));
        const emptyRows = Math.max(0, Math.min(5 - items.length, maxEmpty));
        for (let i = 0; i < emptyRows; i++) {
          const rowY = doc.y;
          doc.font('Helvetica').fontSize(9).fillColor('#c9d2d9').text(String(items.length + i + 1), 50, rowY, { width: 22 });
          doc.y = rowY + 15;
        }
      }

      lineGreen(doc.y);

      // ===== TOTAIS + CONDIÇÕES + RODAPÉ (bloco único, pagina junto) =====
      const subtotal = computedTotal;
      const discountType = quote.discount_type;
      const discountValue = Number(quote.discount_value) || 0;
      const discount = quoteDiscount(subtotal, discountType, discountValue);
      const total = Number(quote.amount) || Math.max(0, subtotal - discount);
      const discountLabel = quote.discount_label || (discountType === 'percent' ? `Desconto (${discountValue}%)` : 'Desconto');
      const payment = paymentLabel(quote, total);

      const deliveryLine =
        (quote.delivery_date && quote.delivery_text)
          ? `Prazo de entrega: ${quote.delivery_text} · Entrega prevista: ${fmtDate(quote.delivery_date)}`
          : quote.delivery_date
            ? `Entrega prevista: ${fmtDate(quote.delivery_date)}`
            : quote.delivery_text
              ? `Prazo de entrega: ${quote.delivery_text}`
              : '';
      const obsText = (quote.notes || quote.description || '').replace(/\s+/g, ' ').trim();
      const obsShown = obsText.length > 360 ? `${obsText.slice(0, 360)}...` : obsText;

      // estatura mínima do bloco final (totais + condições + folga)
      const closingBlockH = 190 + (discount > 0 ? 15 : 0) + (deliveryLine ? 16 : 0) + (obsShown ? 60 : 0);
      if (doc.y + closingBlockH > pageBottom - 8) addPageWithFooter();

      // ---- caixa de totais (direita) ----
      const totalRows = discount > 0 ? 3 : 2;
      let ty = doc.y + 10;
      doc.save().roundedRect(300, ty - 8, 255, totalRows * 16 + 22, 8).fill('#f7f9f8').restore();
      const totalRow = (label: string, value: string, opts: { bold?: boolean; size?: number; color?: string } = {}) => {
        doc.font('Helvetica').fontSize(9).fillColor('#5c6670').text(label, 315, ty, { width: 130, align: 'right' });
        doc.font(opts.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(opts.size || 9).fillColor(opts.color || '#1f2328').text(value, 450, ty, { width: 92, align: 'right' });
        ty += 16;
      };
      totalRow('Subtotal', brl(subtotal));
      if (discount > 0) totalRow(discountLabel, '- ' + brl(discount), { color: '#b23c2e' });
      totalRow('TOTAL', brl(total), { bold: true, size: 13, color: '#1a9e5a' });

      doc.x = 45;
      doc.y = ty + 14;

      // ---- pagamento ----
      doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#1a9e5a').text('PAGAMENTO', 45, doc.y - 2, { width: 510, characterSpacing: 0.6 });
      doc.font('Helvetica').fontSize(10).fillColor('#1f2328').text(payment, 45, doc.y + 9, { width: 510 });
      doc.y += 26;

      if (deliveryLine) {
        doc.font('Helvetica').fontSize(9).fillColor('#5c6670').text(deliveryLine, 45, doc.y, { width: 510 });
        doc.y += 16;
      }

      // ---- observações ----
      if (obsShown) {
        doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#1a9e5a').text('OBSERVAÇÕES', 45, doc.y, { width: 510, characterSpacing: 0.6 });
        doc.y += 12;
        const obsH = doc.font('Helvetica').fontSize(9).heightOfString(obsShown, { width: 480 });
        doc.save().roundedRect(45, doc.y - 3, 510, obsH + 12, 6).fill('#f7f9f8').restore();
        doc.font('Helvetica').fontSize(9).fillColor('#3d434a').text(obsShown, 56, doc.y + 3, { width: 488 });
        doc.y += obsH + 16;
      }

      drawFooter();

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

export const quotesRouter = asyncHandler(async (req, res, url) => {
  const user = await authenticate(req);
  if (!user) throw ApiError.unauthorized();
  const path = url.pathname;
  const method = req.method;

  // GET /quotes
  if (path === '/quotes' && method === 'GET') {
    const query = getQuery(url);
    const quotes = await QuoteRepository.list({
      contact_id: query.contact_id, conversation_id: query.conversation_id, status: query.status,
    });
    return json(res, 200, { quotes: quotes.map(deserialize) });
  }

  // POST /quotes
  if (path === '/quotes' && method === 'POST') {
    const body = await readBody(req);
    if (!body?.title) throw ApiError.validation('title é obrigatório');
    const items = Array.isArray(body.items) ? body.items.filter((i: any) => i?.description) : [];
    const extra = normalizeQuoteFields(body);
    const amount = computeQuoteAmount(items, extra.discount_type, extra.discount_value, body.amount);
    const { id, number, contactId } = await withTransaction(async () => {
      const contactId = body.customer ? await ContactRepository.saveCustomer(body.customer, false) : body.contact_id;
      const quote = await QuoteRepository.insert({
        ...body,
        ...extra,
        contact_id: contactId,
        user_id: user.id,
        amount,
        items: items.length ? items : null,
        status: ['draft', 'sent', 'accepted', 'expired'].includes(body.status) ? body.status : 'draft',
      });
      return { ...quote, contactId };
    });
    if (contactId) publish('contacts', 'updated', { id: contactId });
    if (body.lead_id) await LeadEventRepository.insert({ lead_id: body.lead_id, user_id: user.id, type: 'quote_created', description: `Orçamento ${number} criado` });
    await createNotification({ type: 'quote_created', title: 'Novo orçamento', body: `${body.title} (${number})`, data: { quote_id: id }, userId: user.id });
    publish('quotes', 'created', { id, number });
    return json(res, 201, { id, number });
  }

  // GET /quotes/:id
  const idMatch = path.match(/^\/quotes\/([^\/]+)$/);
  if (idMatch && method === 'GET') {
    const quote = await QuoteRepository.findById(idMatch[1]);
    if (!quote) throw ApiError.notFound('Orçamento não encontrado');
    return json(res, 200, { quote: deserialize(quote) });
  }
  if (idMatch && method === 'PUT') {
    const body = await readBody(req);
    const existing = await QuoteRepository.findById(idMatch[1]);
    if (!existing) throw ApiError.notFound('Orçamento não encontrado');
    const items = Array.isArray(body.items) ? body.items.filter((i: any) => i?.description) : undefined;
    const extra = normalizeQuoteFields({ ...existing, ...body });
    const effectiveItems = items ?? (typeof existing.items === 'string' ? JSON.parse(existing.items || '[]') : (existing.items || []));
    const amount = computeQuoteAmount(effectiveItems, extra.discount_type, extra.discount_value, body.amount ?? existing.amount);
    const contactId = await withTransaction(async () => {
      const contactId = body.customer ? await ContactRepository.saveCustomer(body.customer, false) : body.contact_id;
      await QuoteRepository.update(idMatch[1], {
        ...body,
        ...extra,
        ...(contactId !== undefined ? { contact_id: contactId } : {}),
        amount,
        ...(items !== undefined ? { items } : {}),
        status: body.status && ['draft', 'sent', 'accepted', 'expired'].includes(body.status) ? body.status : undefined,
      });
      return contactId;
    });
    if (contactId) publish('contacts', 'updated', { id: contactId });
    publish('quotes', 'updated', { id: idMatch[1] });
    return json(res, 200, { ok: true });
  }
  if (idMatch && method === 'DELETE') {
    if (user.role === 'atendente') throw ApiError.forbidden('Apenas admin/gestor pode deletar orçamentos');
    await QuoteRepository.update(idMatch[1], { status: 'deleted' });
    publish('quotes', 'deleted', { id: idMatch[1] });
    return json(res, 200, { ok: true });
  }

  // GET /quotes/:id/pdf — protegido; frontend baixa via fetch autenticado (nunca navega direto)
  const pdfMatch = path.match(/^\/quotes\/([^\/]+)\/pdf$/);
  if (pdfMatch && method === 'GET') {
    const quote = await QuoteRepository.findById(pdfMatch[1]);
    if (!quote) throw ApiError.notFound('Orçamento não encontrado');
    const company = await loadCompanySettings();
    const buffer = await generatePdfBuffer(quote, company);
    const fileName = `PES-METAL-Orcamento-${quote.number}-${safeName(quote.contact_name || quote.lead_name)}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('Content-Length', String(buffer.length));
    res.writeHead(200);
    res.end(buffer);
    return;
  }

  // POST /quotes/:id/send — envia PDF via WhatsApp (Evolution sendMedia)
  const sendMatch = path.match(/^\/quotes\/([^\/]+)\/send$/);
  if (sendMatch && method === 'POST') {
    if (sendingLocks.has(sendMatch[1])) {
      return json(res, 409, { error: 'Este orçamento já está sendo enviado. Aguarde o envio terminar.', code: 'SEND_IN_PROGRESS' });
    }
    sendingLocks.add(sendMatch[1]);

    try {
      const quote = await QuoteRepository.findById(sendMatch[1]);
      if (!quote) throw ApiError.notFound('Orçamento não encontrado');
      const body = await readBody(req).catch(() => ({}));

      // 1) Resolve telefone: body.phone (explicito) →’ contact.phone →’ telefone da conversa
      let phone: string | null = null;

      if (body?.phone) {
        phone = normalizeBrPhone(String(body.phone));
        if (!phone) {
          logger.warn('quote send: phone inválido enviado pelo usuário', { quote_id: quote.id });
          return json(res, 422, { error: 'O número de WhatsApp informado é inválido. Informe um número brasileiro válido.', code: 'WHATSAPP_PHONE_INVALID' });
        }
      }

      if (!phone && quote.contact_phone) {
        phone = normalizeBrPhone(quote.contact_phone);
        if (!phone) {
          logger.warn('quote send: telefone do contato é inválido/corrompido', { quote_id: quote.id, contact_id: quote.contact_id, raw: quote.contact_phone });
        }
      }

      // 2) Conversa →’ contato (fonte da verdade do número)
      if (!phone && quote.conversation_id) {
        const conv = (await q1(`SELECT contact_id, instance_id FROM whatsapp_conversations WHERE id = $1`, [quote.conversation_id])) as any;
        if (conv?.contact_id) {
          const contact = await ContactRepository.findById(conv.contact_id);
          if (contact?.phone) phone = normalizeBrPhone(contact.phone);
        }
      }

      if (!phone) {
        return json(res, 422, {
          error: 'Não foi possível identificar o telefone do cliente. Edite o orçamento e vincule um cliente com WhatsApp válido, ou informe o número.',
          code: 'WHATSAPP_PHONE_MISSING',
        });
      }

      // 3) Resolve instância: body.instance_name →’ conversa →’ default
      let instanceName = body?.instance_name;
      if (!instanceName && quote.conversation_id) {
        const conv = (await q1(`SELECT instance_id FROM whatsapp_conversations WHERE id = $1`, [quote.conversation_id])) as any;
        if (conv?.instance_id) {
          const inst = (await q1(`SELECT instance_name FROM whatsapp_instances WHERE id = $1`, [conv.instance_id])) as any;
          instanceName = inst?.instance_name;
        }
      }

      // 4) Gera o PDF
      const company = await loadCompanySettings();
      const buffer = await generatePdfBuffer(quote, company);
      const base64 = buffer.toString('base64');
      const fileName = `PES-METAL-Orcamento-${quote.number}-${safeName(quote.contact_name || quote.lead_name)}.pdf`;

      // Guarda o PDF enviado para ficar disponível no histórico da conversa
      let sentMediaUrl: string | null = null;
      try {
        const uploadDir = nodePath.resolve(process.env.UPLOAD_DIR || nodePath.join(process.cwd(), 'data', 'uploads'));
        await fs.promises.mkdir(uploadDir, { recursive: true });
        const storedName = `orcamento-${String(quote.number || quote.id).replace(/[^\w-]/g, '')}-${Date.now().toString(36)}.pdf`;
        await fs.promises.writeFile(nodePath.join(uploadDir, storedName), buffer);
        sentMediaUrl = `/uploads/${storedName}`;
      } catch (e: any) {
        logger.warn('quote send: falha ao guardar o PDF localmente', { error: String(e?.message || e) });
      }

      // 5) Envia via Evolution (document)
      logger.info('quote send: iniciando envio', {
        quote_id: quote.id, number: quote.number, customer: quote.contact_id,
        conversation: quote.conversation_id, user: user.id, instance: instanceName || 'default', phoneLen: phone.length,
      });

      let sendResult: any;
      try {
        sendResult = await Evolution.sendMedia({ number: phone, mediaType: 'document', media: base64, fileName, caption: `Orçamento ${quote.number} — ${quote.title || 'PES METAL'}`, instanceName });
      } catch (err: any) {
        const rawMsg = String(err?.message || err || 'erro desconhecido');
        logger.error('quote send: Evolution recusou o envio', {
          quote_id: quote.id, number: quote.number, customer: quote.contact_id,
          conversation: quote.conversation_id, user: user.id, instance: instanceName || 'default',
          error: rawMsg.slice(0, 500),
        });
        const isInvalidNumber = /400|exists|jid|Bad Request/i.test(rawMsg);
        const isDisconnected = /connection|disconnected|401|403|instance.*not/i.test(rawMsg);
        if (isInvalidNumber) {
          await createNotification({ type: 'quote_send_error', title: 'Número de WhatsApp inválido', body: `Não foi possível enviar o orçamento ${quote.number}: o número do cliente parece incorreto.`, data: { quote_id: quote.id }, userId: user.id });
          return json(res, 422, { error: 'Não foi possível enviar porque o número de WhatsApp do cliente parece estar incorreto. Verifique o número vinculado ao cliente.', code: 'WHATSAPP_PHONE_INVALID' });
        }
        if (isDisconnected) {
          await createNotification({ type: 'quote_send_error', title: 'WhatsApp desconectado', body: `Não foi possível enviar o orçamento ${quote.number}: o WhatsApp selecionado está desconectado.`, data: { quote_id: quote.id }, userId: user.id });
          return json(res, 502, { error: 'Não foi possível enviar porque o WhatsApp selecionado está desconectado.', code: 'WHATSAPP_INSTANCE_OFFLINE' });
        }
        await createNotification({ type: 'quote_send_error', title: 'Erro ao enviar orçamento', body: `Não foi possível enviar o orçamento ${quote.number}. Tente novamente em instantes.`, data: { quote_id: quote.id }, userId: user.id });
        return json(res, 502, { error: 'Não foi possível enviar o orçamento pelo WhatsApp. Verifique a conexão e tente novamente.', code: 'WHATSAPP_SEND_FAILED' });
      }

      // 6) Sucesso: marca como enviado, registra mensagem e notificação
      const status = await QuoteRepository.markSent(quote.id, user.id);
      await MessageRepository_insertOutgoing(
        quote.conversation_id, user.id, `📄 Orçamento ${quote.number} enviado (${fileName})`,
        sentMediaUrl ? { mediaUrl: sentMediaUrl, mime: 'application/pdf', type: 'document' } : undefined,
      );
      await createNotification({ type: 'quote_sent', title: 'Orçamento enviado', body: `${quote.title || quote.number} enviado por WhatsApp`, data: { quote_id: quote.id }, userId: user.id });

      logger.info('quote send: sucesso', {
        quote_id: quote.id, number: quote.number, customer: quote.contact_id,
        conversation: quote.conversation_id, user: user.id, instance: instanceName || 'default',
        evolutionKey: sendResult?.key?.id || null,
      });
      publish('quotes', 'updated', { id: quote.id, status });
      return json(res, 200, { ok: true, status, fileName, key: sendResult?.key?.id || null });
    } finally {
      sendingLocks.delete(sendMatch[1]);
    }
  }

  // POST /quotes/:id/duplicate
  const dupMatch = path.match(/^\/quotes\/([^\/]+)\/duplicate$/);
  if (dupMatch && method === 'POST') {
    const original = await QuoteRepository.findById(dupMatch[1]);
    if (!original) throw ApiError.notFound('Orçamento não encontrado');
    const { id, number } = await QuoteRepository.insert({
      lead_id: original.lead_id, contact_id: original.contact_id, conversation_id: original.conversation_id,
      user_id: user.id, title: `${original.title} (cópia)`, description: original.description,
      amount: original.amount, valid_until: original.valid_until, status: 'draft', notes: original.notes,
      items: typeof original.items === 'string' ? JSON.parse(original.items || '[]') : (original.items || []),
    });
    publish('quotes', 'created', { id, number });
    return json(res, 201, { id, number });
  }

  // POST /quotes/expiring/notify — verifica orçamentos próximos da expiração
  // (POST para não ser acidentalmente disparado via prefetch/cache)
  const expMatch = path.match(/^\/quotes\/expiring\/notify$/);
  if (expMatch && method === 'POST') {
    if (user.role === 'atendente') throw ApiError.forbidden('Apenas admin/gestor');
    const expiring = await QuoteRepository.findExpiringSoon(3);
    for (const q of expiring) {
      await createNotification({
        type: 'quote_expiring',
        title: 'Orçamentos prestes a expirar',
        body: `${q.title} (${q.number}) expira em breve. Faça backup.`,
        data: { quote_id: q.id },
        userId: user.id,
      });
    }
    const expired = await QuoteRepository.findExpired();
    return json(res, 200, { expiring: expiring.length, expired: expired.length, deleted: 0 });
  }

  throw ApiError.notFound('Endpoint quotes');
});

async function MessageRepository_insertOutgoing(
  conversationId: string | null, userId: string, content: string,
  media?: { mediaUrl: string; mime: string; type: string },
) {
  if (!conversationId) return;
  const { MessageRepository } = await import('../repositories/conversationRepo.js');
  await MessageRepository.insert({
    conversation_id: conversationId, direction: 'outgoing', type: (media?.type as any) || 'text',
    content, status: 'sent', sent_by_user_id: userId,
    media_url: media?.mediaUrl ?? null, media_mime: media?.mime ?? null,
  });
}

