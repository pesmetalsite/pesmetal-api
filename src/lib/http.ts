/**
 * HTTP helpers — CORS restritivo + headers de segurança.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

const ALLOWED_ORIGINS = new Set([
  'https://pesmetal.com.br',
  'https://www.pesmetal.com.br',
  'https://admin-pesmetal.com.br',
  // Deploys Vercel do site e do admin (origens reais de browser).
  'https://site-8cjnm4f2g-consecom.vercel.app',
  'https://admin-c1yo6epcl-consecom.vercel.app',
  'http://localhost:3000',
  'http://localhost:3001',
  'http://localhost:4000',
]);

export function corsHeaders(origin?: string) {
  const allowOrigin = origin && ALLOWED_ORIGINS.has(origin) ? origin : 'https://pesmetal.com.br';
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Vary': 'Origin',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,PATCH,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
  };
}

/** Headers de segurança obrigatórios em todas as respostas. */
export function securityHeaders() {
  return {
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'geolocation=(), microphone=(), camera=()',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  };
}

export function json(res: ServerResponse, status: number, body: any) {
  if (!res.getHeader('Content-Type')) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
  }
  res.writeHead(status);
  res.end(JSON.stringify(body));
}

export async function readRawBody(req: IncomingMessage): Promise<Buffer> {
  // Limite de 1MB para prevenir DoS por payload grande
  const MAX_BODY_SIZE = 1024 * 1024;
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalSize = 0;
    req.on('data', c => {
      totalSize += c.length;
      if (totalSize > MAX_BODY_SIZE) {
        req.destroy();
        reject(new Error('Payload too large'));
        return;
      }
      chunks.push(Buffer.from(c));
    });
    req.on('end', () => {
      resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

export async function readBody(req: IncomingMessage): Promise<any> {
  const raw = (await readRawBody(req)).toString('utf8');
  if (!raw) return {};
  try { return JSON.parse(raw); }
  catch { throw new Error('JSON invalido'); }
}

export function getQuery(url: URL) {
  const obj: Record<string, string> = {};
  url.searchParams.forEach((v, k) => { obj[k] = v; });
  return obj;
}