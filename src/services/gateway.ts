/**
 * WA-AKG — gateway WhatsApp oficial (Baileys + Prisma).
 * Toda comunicação com o WhatsApp passa por aqui. O restante do sistema
 * NÃO deve fazer fetch direto para o WA-AKG.
 *
 * Auth: header X-API-Key (chave do usuário no WA-AKG).
 */
const DEFAULT_URL = 'https://wa-akg-pesmetal-production.up.railway.app';
const DEFAULT_SESSION = process.env.WA_AKG_SESSION || 'pesmetal-crm';

function getBaseUrl(): string {
  return (process.env.WA_AKG_API_URL || DEFAULT_URL).replace(/\/+$/, '');
}
function getApiKey(): string {
  return process.env.WA_AKG_API_KEY || '';
}
function resolveSession(name?: string): string {
  return name || DEFAULT_SESSION;
}

async function call(path: string, method = 'GET', body?: any, timeoutMs = 25000) {
  const baseUrl = getBaseUrl();
  const apiKey = getApiKey();
  if (!baseUrl || !apiKey) {
    throw new Error('WA-AKG não configurado (WA_AKG_API_URL ou WA_AKG_API_KEY ausente).');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': apiKey,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  if (!res.ok) {
    const msg = data?.message || data?.error || `WA-AKG ${res.status}`;
    const err: any = new Error(String(msg));
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function toJid(number: string): string {
  const digits = String(number || '').replace(/\D/g, '');
  if (digits.includes('@')) return String(number);
  return `${digits}@s.whatsapp.net`;
}

/** WA-AKG: CONNECTED | DISCONNECTED | LOGGED_OUT | ZOMBIE | CONNECTING */
export function mapStatus(state?: string): 'connected' | 'disconnected' | 'connecting' | 'error' {
  const s = String(state || '').toUpperCase();
  if (s === 'CONNECTED') return 'connected';
  if (s === 'DISCONNECTED' || s === 'LOGGED_OUT' || s === 'CLOSED') return 'disconnected';
  if (s === 'CONNECTING' || s === 'PAIRING' || s === 'QR' || s === 'OPENING') return 'connecting';
  if (!s) return 'disconnected';
  return 'error';
}

export interface GatewaySession {
  sessionId: string;
  name?: string;
  status?: string;
  qr?: string | null;
  updatedAt?: string;
  [k: string]: any;
}

export const Gateway = {
  session: DEFAULT_SESSION,

  async listSessions(): Promise<GatewaySession[]> {
    const r = await call('/api/sessions');
    return Array.isArray(r?.data) ? r.data : [];
  },

  /** Estado ao vivo (status do manager, não só o do banco). */
  async getSession(sessionId?: string): Promise<GatewaySession> {
    const r = await call(`/api/sessions/${encodeURIComponent(resolveSession(sessionId))}`);
    return r?.data;
  },

  async getQr(sessionId?: string): Promise<{ qr: string | null; base64: string | null; connected?: boolean }> {
    try {
      const r = await call(`/api/sessions/${encodeURIComponent(resolveSession(sessionId))}/qr`);
      return { qr: r?.qr ?? null, base64: r?.base64 ?? null };
    } catch (e: any) {
      if (e?.data?.connected) return { qr: null, base64: null, connected: true };
      throw e;
    }
  },

  async action(sessionId: string | undefined, action: 'start' | 'stop' | 'restart' | 'logout' | 'pair', body?: any) {
    return call(`/api/sessions/${encodeURIComponent(resolveSession(sessionId))}/${action}`, 'POST', body || {});
  },

  async createSession(name: string, sessionId?: string) {
    const r = await call('/api/sessions', 'POST', { name, sessionId });
    return r?.data;
  },

  async getConnectionState(instanceName?: string) {
    if (!getApiKey()) return { state: 'unconfigured', instance: resolveSession(instanceName) };
    try {
      const s = await this.getSession(instanceName);
      return { state: String(s?.status || 'unknown').toLowerCase(), instance: resolveSession(instanceName), me: s?.me || null };
    } catch (e: any) {
      return { state: 'error', instance: resolveSession(instanceName), error: String(e?.message || e) };
    }
  },

  async sendText({ number, text, instanceName }: { number: string; text: string; instanceName?: string }) {
    const jid = toJid(number);
    return call(`/api/messages/${encodeURIComponent(resolveSession(instanceName))}/${encodeURIComponent(jid)}/send`, 'POST', { message: text });
  },

  async sendMedia({ number, mediaType, media, fileName, caption, instanceName }: {
    number: string; mediaType: 'image' | 'document' | 'video' | 'audio'; media: string; fileName?: string; caption?: string; instanceName?: string;
  }) {
    const jid = toJid(number);
    const base64 = String(media || '').replace(/^data:[^;]+;base64,/, '');
    const buffer = Buffer.from(base64, 'base64');
    const mime = mediaType === 'document' ? 'application/pdf'
      : mediaType === 'image' ? 'image/jpeg'
      : mediaType === 'video' ? 'video/mp4'
      : 'audio/ogg';
    const form = new FormData();
    form.append('file', new Blob([buffer], { type: mime }), fileName || `file.${mediaType}`);
    form.append('type', mediaType);
    if (caption) form.append('caption', caption);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45000);
    try {
      const res = await fetch(`${getBaseUrl()}/api/messages/${encodeURIComponent(resolveSession(instanceName))}/${encodeURIComponent(jid)}/media`, {
        method: 'POST',
        headers: { 'X-API-Key': getApiKey() },
        body: form,
        signal: controller.signal,
      });
      const text = await res.text();
      const data = text ? JSON.parse(text) : null;
      if (!res.ok) throw new Error(data?.message || data?.error || `WA-AKG ${res.status}`);
      return data;
    } finally {
      clearTimeout(timer);
    }
  },

  async sendPresence(_number: string, _presence: string, _instanceName?: string) {
    return null;
  },

  /** Webhooks são criados no próprio WA-AKG; mantido por compatibilidade de rotas. */
  async setWebhook(_input: { url: string; events: string[]; enabled?: boolean; instanceName?: string }) {
    throw new Error('Webhooks agora são gerenciados no painel do WA-AKG.');
  },

  async findChats({ instanceName }: { instanceName?: string } = {}): Promise<{ chats: any[]; records: any[] }> {
    const r = await call(`/api/chat/${encodeURIComponent(resolveSession(instanceName))}`);
    const chats = Array.isArray(r?.data) ? r.data : [];
    return { chats, records: chats };
  },

  async findMessages({ number, limit = 10000, instanceName }: { number?: string; limit?: number; instanceName?: string } = {}) {
    if (!number) return { records: [] };
    const jid = toJid(number);
    const r = await call(`/api/chat/${encodeURIComponent(resolveSession(instanceName))}/${encodeURIComponent(jid)}`);
    const records = Array.isArray(r?.data) ? r.data.slice(0, limit) : [];
    return { records };
  },
};

export type { };
