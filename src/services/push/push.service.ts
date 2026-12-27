import jwt from 'jsonwebtoken';
import { config } from '../../config';
import { query } from '../../db';
import { Message } from '../../models/types';
import { isUserActive } from '../../sockets/socketManager';

/**
 * Notifications for phones whose app is closed or in the background, through Firebase Cloud
 * Messaging (HTTP v1). Off until FIREBASE_SERVICE_ACCOUNT is set. The app draws the notification
 * itself (mobile/android/.../PushService.kt), so only data is sent.
 */
interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri?: string;
}

const readAccount = (): ServiceAccount | null => {
  const raw = config.firebaseServiceAccount.trim();
  if (!raw) return null;
  try {
    const account = JSON.parse(raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8'));
    if (account.project_id && account.client_email && account.private_key) return account;
  } catch {
    // reported below, without the content: it is a secret
  }
  console.error('[Push] FIREBASE_SERVICE_ACCOUNT is not a valid service account key; notifications are off');
  return null;
};

const account = readAccount();
const TIMEOUT_MS = 10_000;
const MAX_TOKEN_LENGTH = 4096;
const MAX_DEVICES = 10;

let access: { token: string; expiresAt: number } | null = null;
let pendingAccess: Promise<string> | null = null;

const getAccessToken = async (): Promise<string> => {
  if (access && access.expiresAt > Date.now() + 60_000) return access.token;
  pendingAccess ??= (async () => {
    const audience = account!.token_uri || 'https://oauth2.googleapis.com/token';
    const assertion = jwt.sign(
      { scope: 'https://www.googleapis.com/auth/firebase.messaging' },
      account!.private_key,
      { algorithm: 'RS256', issuer: account!.client_email, audience, expiresIn: '1h' }
    );
    const res = await fetch(audience, {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Google sign-in failed (${res.status})`);
    const json: any = await res.json();
    access = { token: json.access_token, expiresAt: Date.now() + json.expires_in * 1000 };
    return access.token;
  })().finally(() => {
    pendingAccess = null;
  });
  return pendingAccess;
};

/** Returns true when Google accepted the notification. */
const sendTo = async (token: string, data: Record<string, string>, ttlSeconds: number): Promise<boolean> => {
  const res = await fetch(`${config.fcmEndpoint}/v1/projects/${account!.project_id}/messages:send`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await getAccessToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: { token, data, android: { priority: 'HIGH', ttl: `${ttlSeconds}s` } } }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.ok) return true;
  const body = await res.text();
  if (res.status === 404 || /UNREGISTERED|SENDER_ID_MISMATCH/.test(body)) {
    // The app was uninstalled or belongs to another Firebase project
    await query('DELETE FROM push_tokens WHERE token = $1', [token]);
  } else {
    console.error(`[Push] Refused (${res.status})`);
  }
  return false;
};

const preview = (message: Message): string =>
  message.type === 'image' ? '📷 Photo' : message.type === 'call_log' ? `📞 ${message.content}` : message.content;

export class PushService {
  static get enabled(): boolean {
    return !!account;
  }

  /** Remembers this phone for the signed-in user (a phone belongs to one account at a time). */
  static async register(userId: string, token: string): Promise<void> {
    if (!token || token.length > MAX_TOKEN_LENGTH) throw new Error('Invalid notification token');
    await query(
      `INSERT INTO push_tokens (token, user_id) VALUES ($1, $2)
       ON CONFLICT (token) DO UPDATE SET user_id = excluded.user_id, updated_at = now()`,
      [token, userId]
    );
    await query(
      `DELETE FROM push_tokens WHERE user_id = $1 AND token NOT IN (
         SELECT token FROM push_tokens WHERE user_id = $1 ORDER BY updated_at DESC LIMIT ${MAX_DEVICES})`,
      [userId]
    );
  }

  static async unregister(userId: string, token: string): Promise<void> {
    await query('DELETE FROM push_tokens WHERE token = $1 AND user_id = $2', [token, userId]);
  }

  /** After the user was signed out everywhere. */
  static async unregisterAll(userId: string): Promise<void> {
    await query('DELETE FROM push_tokens WHERE user_id = $1', [userId]);
  }

  /** Sends to every phone of a user. Never throws; returns whether at least one was accepted. */
  static async sendToUser(userId: string, data: Record<string, string>, ttlSeconds: number): Promise<boolean> {
    if (!account) return false;
    try {
      const rows = await query<{ token: string }>(
        `SELECT t.token FROM push_tokens t JOIN users u ON u.id = t.user_id
          WHERE t.user_id = $1 AND u.blocked_at IS NULL`,
        [userId]
      );
      const results = await Promise.all(
        rows.map(({ token }) =>
          sendTo(token, data, ttlSeconds).catch((err) => {
            console.error('[Push] Could not send:', err.message);
            return false;
          })
        )
      );
      return results.includes(true);
    } catch (err: any) {
      console.error('[Push] Could not send:', err.message);
      return false;
    }
  }

  /** Tells the other participants about a new message, unless they have the app on screen. */
  static async notifyMessage(message: Message, participantIds: string[]): Promise<void> {
    const title = message.sender.displayName || message.sender.username;
    await Promise.all(
      participantIds
        .filter((id) => id !== message.sender.id && !isUserActive(id))
        .map((id) =>
          PushService.sendToUser(
            id,
            {
              type: 'message',
              conversationId: message.conversationId,
              messageId: message.id,
              title,
              text: preview(message).slice(0, 300),
            },
            24 * 3600
          )
        )
    );
  }
}
