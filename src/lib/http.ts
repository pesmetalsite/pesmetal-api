/**
 * HTTP helpers
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import { ApiError } from './errors.js';

export function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,PATCH,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key',
    'Access-Control-Max-Age': '86400',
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
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const maxBytes = 1024 * 1024;
    let bytes = 0;
    req.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= maxBytes) {
        chunks.push(chunk);
      } else {
        chunks.length = 0;
        reject(new ApiError(413, 'validation_error', 'Corpo da requisição excede 1 MB'));
      }
    });
    req.on('end', () => {
      if (bytes > maxBytes) return;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

export async function readBody(req: IncomingMessage): Promise<any> {
  const raw = (await readRawBody(req)).toString('utf8');
  if (!raw) return {};
  try { return JSON.parse(raw); }
  catch { return { raw }; }
}

export function getQuery(url: URL) {
  const obj: Record<string, string> = {};
  url.searchParams.forEach((v, k) => { obj[k] = v; });
  return obj;
}