/**
 * Notifications Service — tabela `notifications`.
 * Criação com dedupe (evita notificação idêntica para o mesmo lead/evento
 * no último minuto) e leitura/marcação de leitura por usuário.
 */
import { q, q1, qe, driver, portableNowMinusMinutes } from '../lib/db.js';
import { LeadEventRepository } from '../repositories/miscRepos.js';
import { publish } from './realtime.js';

export interface CreateNotificationInput {
  type: string;
  title: string;
  body?: string;
  data?: Record<string, unknown> | null;
  userId?: string | null;
  leadId?: string | null;
  /** Se informado e não duplicado, registra também um lead_event do mesmo tipo. */
  eventType?: string | null;
  eventDescription?: string | null;
  /** Ignora o dedupe por janela (usado para mensagens distintas que devem notificar sempre). */
  skipDedupe?: boolean;
}

export interface NotificationRow {
  id: string;
  user_id: string | null;
  type: string | null;
  title: string;
  body: string | null;
  data: string | null;
  read: number;
  created_at: string;
}

/** Cria uma notificação (dedupe em 60s por lead/type/title). Retorna o id. */
export async function createNotification(input: CreateNotificationInput): Promise<string> {
  const type = input.type || 'info';
  const data: Record<string, unknown> = input.data && typeof input.data === 'object' ? { ...input.data } : {};
  if (input.leadId) data.lead_id = input.leadId;
  const dataStr = Object.keys(data).length ? JSON.stringify(data) : null;

  if (input.leadId && !input.skipDedupe) {
    // Postgres: data::jsonb->>'lead_id' = $3  →  SQLite: data LIKE '%"lead_id":"<id>"%'
    // Em dev SQLite a busca é heurística (suficiente para smoke tests).
    const dataMatch = driver === 'pg'
      ? `data IS NOT NULL AND data::jsonb->>'lead_id' = ?`
      : `data IS NOT NULL AND data LIKE ?`;
    const dataParam = driver === 'pg' ? input.leadId : `%"lead_id":"${input.leadId}"%`;
    const dup = await q1(`
      SELECT id FROM notifications
      WHERE type = ? AND title = ? AND read = 0
        AND ${dataMatch}
        AND created_at > ${portableNowMinusMinutes(1)}
      LIMIT 1
    `, [type, input.title, dataParam]);
    if (dup) return dup.id;
  }

  const id = `notif_${crypto.randomUUID().slice(0, 16)}`;
  await qe(`INSERT INTO notifications (id, user_id, type, title, body, data, read)
              VALUES (?, ?, ?, ?, ?, ?, 0)`,
    [id, input.userId ?? null, type, input.title ?? '', input.body ?? null, dataStr]);
  publish('notifications', 'created', { id, userId: input.userId });

  if (input.leadId && input.eventType) {
    const already = await q1(`
      SELECT id FROM lead_events
      WHERE lead_id = ? AND type = ?
        AND created_at > ${portableNowMinusMinutes(1)}
      LIMIT 1
    `, [input.leadId, input.eventType]);
    if (!already) {
      await LeadEventRepository.insert({
        lead_id: input.leadId,
        type: input.eventType,
        description: input.eventDescription ?? input.title,
      });
    }
  }

  return id;
}

/** Lista as notificações com o estado de leitura do usuário atual. */
export async function listNotifications(userId: string, opts: { all?: boolean; limit?: number; includeGlobal?: boolean } = {}): Promise<NotificationRow[]> {
  const limit = Math.min(Math.max(opts.limit || 50, 1), 200);
  const scope = opts.includeGlobal ? '(n.user_id = $1 OR n.user_id IS NULL)' : 'n.user_id = $1';
  const unread = 'n.read = 0 AND r.notification_id IS NULL';
  const rows = await q(`
    SELECT n.*, CASE WHEN ${unread} THEN 0 ELSE 1 END AS viewer_read
    FROM notifications n
    LEFT JOIN notification_reads r ON r.notification_id = n.id AND r.user_id = $1
    WHERE ${scope} ${opts.all ? '' : 'AND ' + unread}
    ORDER BY viewer_read ASC, n.created_at DESC LIMIT $2`
  , [userId, limit]);
  return rows.map(({ viewer_read, ...row }) => ({ ...row, read: viewer_read })) as NotificationRow[];
}

export async function markNotificationRead(id: string, userId: string, includeGlobal: boolean): Promise<boolean> {
  const scope = includeGlobal ? '(user_id = $1 OR user_id IS NULL)' : 'user_id = $1';
  const row = await q1(`SELECT id FROM notifications WHERE ${scope} AND id = $2`, [userId, id]);
  if (!row) return false;
  await qe(`INSERT INTO notification_reads (user_id, notification_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [userId, id]);
  return true;
}

export async function markAllNotificationsRead(userId: string, includeGlobal: boolean): Promise<number> {
  const scope = includeGlobal ? '(user_id = $1 OR user_id IS NULL)' : 'user_id = $1';
  const result = await qe(`INSERT INTO notification_reads (user_id, notification_id)
    SELECT $1, id FROM notifications WHERE ${scope} AND read = 0 ON CONFLICT DO NOTHING`, [userId]);
  return result.rowCount;
}
