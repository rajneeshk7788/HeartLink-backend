import { query, queryOne, withTransaction } from '../../db';
import {
  CallRecord,
  Conversation,
  Message,
  User,
  callColumns,
  conversationColumns,
  isValidId,
  messageColumns,
  selfUserColumns,
} from '../../models/types';
import { isAdminEmail } from '../../config';
import { escapeLike, parseUserCode } from '../user/user.service';
import { MessageService } from '../message/message.service';
import { AuthService } from '../auth/auth.service';

export interface AdminUser extends User {
  blocked: boolean;
  messageCount: number;
}

export interface AdminUserDetails {
  user: AdminUser;
  blockedAt: Date | null;
  chatCount: number;
  callCount: number;
  photoCount: number;
  /** Devices that are still signed in. */
  deviceCount: number;
  lastSignIn: Date | null;
}

export interface AdminLogEntry {
  id: string;
  action: string;
  targetId: string;
  createdAt: Date;
  adminName: string | null;
  /** Name of the user, or of the people in the chat; null when it has been deleted since. */
  targetName: string | null;
}

export type AdminUserFilter = 'all' | 'online' | 'blocked' | 'new';

export interface AdminStats {
  totalUsers: number;
  newUsersThisWeek: number;
  blockedUsers: number;
  totalChats: number;
  totalMessages: number;
  totalPhotos: number;
  totalCalls: number;
}

const adminUserColumns = `${selfUserColumns('u')}, u.blocked_at IS NOT NULL AS blocked,
  (SELECT count(*)::int FROM messages m WHERE m.sender_id = u.id) AS "messageCount"`;

const page = (limit?: number | null, offset?: number | null): [number, number] => [
  Math.min(Math.max(1, Math.floor(limit || 50)), 100),
  Math.max(0, Math.floor(offset || 0)),
];

/** Everything here is for admins only: callers must check that first (see `checkAdmin` in the resolvers). */
export class AdminService {
  static async getStats(): Promise<AdminStats> {
    return (await queryOne<AdminStats>(
      `SELECT (SELECT count(*)::int FROM users) AS "totalUsers",
              (SELECT count(*)::int FROM users WHERE created_at > now() - interval '7 days') AS "newUsersThisWeek",
              (SELECT count(*)::int FROM users WHERE blocked_at IS NOT NULL) AS "blockedUsers",
              (SELECT count(*)::int FROM conversations) AS "totalChats",
              (SELECT count(*)::int FROM messages) AS "totalMessages",
              (SELECT count(*)::int FROM media) AS "totalPhotos",
              (SELECT count(*)::int FROM call_records) AS "totalCalls"`
    ))!;
  }

  /** All users, newest first; `search` matches name, username, email or exact User ID. */
  static async getUsers(
    search?: string | null,
    limit?: number | null,
    offset?: number | null,
    filter: AdminUserFilter = 'all',
    onlineIds: string[] = []
  ): Promise<AdminUser[]> {
    const pattern = `%${escapeLike((search || '').trim().slice(0, 100))}%`;
    return query<AdminUser>(
      `SELECT ${adminUserColumns} FROM users u
        WHERE (u.username ILIKE $1 OR u.display_name ILIKE $1 OR u.email ILIKE $1 OR u.user_code = $6::integer)
          AND CASE $4::text
                WHEN 'online' THEN u.id = ANY($5::uuid[])
                WHEN 'blocked' THEN u.blocked_at IS NOT NULL
                WHEN 'new' THEN u.created_at > now() - interval '7 days'
                ELSE true END
        ORDER BY u.created_at DESC, u.id LIMIT $2 OFFSET $3`,
      [pattern, ...page(limit, offset), filter, onlineIds, parseUserCode(search || '')]
    );
  }

  static async getUser(userId: string): Promise<AdminUser> {
    const user = isValidId(userId)
      ? await queryOne<AdminUser>(`SELECT ${adminUserColumns} FROM users u WHERE u.id = $1`, [userId])
      : null;
    if (!user) throw new Error('User not found');
    return user;
  }

  static async getUserDetails(userId: string): Promise<AdminUserDetails> {
    const user = await AdminService.getUser(userId);
    const details = await queryOne<Omit<AdminUserDetails, 'user'>>(
      `SELECT u.blocked_at AS "blockedAt",
              (SELECT count(*)::int FROM conversation_participants WHERE user_id = u.id) AS "chatCount",
              (SELECT count(*)::int FROM call_records WHERE caller_id = u.id OR receiver_id = u.id) AS "callCount",
              (SELECT count(*)::int FROM media WHERE uploader_id = u.id) AS "photoCount",
              (SELECT count(*)::int FROM refresh_tokens WHERE user_id = u.id) AS "deviceCount",
              (SELECT max(created_at) FROM refresh_tokens WHERE user_id = u.id) AS "lastSignIn"
         FROM users u WHERE u.id = $1`,
      [userId]
    );
    if (!details) throw new Error('User not found');
    return { user, ...details };
  }

  /** Chats of one user, or of everybody, most recent first. */
  static async getConversations(
    adminId: string,
    userId?: string | null,
    limit?: number | null,
    offset?: number | null
  ): Promise<Conversation[]> {
    if (userId && !isValidId(userId)) throw new Error('User not found');
    return query<Conversation>(
      `SELECT ${conversationColumns('c', '$1')} FROM conversations c
        WHERE $2::uuid IS NULL OR EXISTS (
          SELECT 1 FROM conversation_participants cp WHERE cp.conversation_id = c.id AND cp.user_id = $2::uuid)
        ORDER BY c.updated_at DESC, c.id LIMIT $3 OFFSET $4`,
      [adminId, userId || null, ...page(limit, offset)]
    );
  }

  /** Messages of any chat, oldest first within the page. Opening a chat is written to the admin log. */
  static async getMessages(
    adminId: string,
    conversationId: string,
    limit?: number | null,
    offset?: number | null
  ): Promise<Message[]> {
    if (!isValidId(conversationId)) throw new Error('Conversation not found');
    if (!offset) await AdminService.log(adminId, 'view_chat', conversationId);
    return query<Message>(
      `SELECT * FROM (
         SELECT ${messageColumns('m', 's')} FROM messages m JOIN users s ON s.id = m.sender_id
          WHERE m.conversation_id = $1 ORDER BY m.created_at DESC, m.id DESC LIMIT $2 OFFSET $3
       ) page ORDER BY "createdAt" ASC, id ASC`,
      [conversationId, ...page(limit, offset)]
    );
  }

  /** Calls of one user, or of everybody, most recent first. */
  static async getCalls(
    userId?: string | null,
    limit?: number | null,
    offset?: number | null
  ): Promise<CallRecord[]> {
    if (userId && !isValidId(userId)) throw new Error('User not found');
    return query<CallRecord>(
      `SELECT ${callColumns('cr', 'ca', 're')} FROM call_records cr
         JOIN users ca ON ca.id = cr.caller_id JOIN users re ON re.id = cr.receiver_id
        WHERE $1::uuid IS NULL OR cr.caller_id = $1::uuid OR cr.receiver_id = $1::uuid
        ORDER BY cr.created_at DESC, cr.id LIMIT $2 OFFSET $3`,
      [userId || null, ...page(limit, offset)]
    );
  }

  /** What admins did, most recent first. */
  static async getLog(limit?: number | null, offset?: number | null): Promise<AdminLogEntry[]> {
    return query<AdminLogEntry>(
      `SELECT l.id::text AS id, l.action, l.target_id::text AS "targetId", l.created_at AS "createdAt",
              a.display_name AS "adminName",
              COALESCE(t.display_name,
                (SELECT string_agg(p.display_name, ' & ' ORDER BY p.display_name)
                   FROM conversation_participants cp JOIN users p ON p.id = cp.user_id
                  WHERE cp.conversation_id = l.target_id)) AS "targetName"
         FROM admin_log l
         LEFT JOIN users a ON a.id = l.admin_id
         LEFT JOIN users t ON t.id = l.target_id
        ORDER BY l.id DESC LIMIT $1 OFFSET $2`,
      page(limit, offset)
    );
  }

  /** A blocked user is signed out everywhere and cannot sign in until unblocked. */
  static async setBlocked(adminId: string, userId: string, blocked: boolean): Promise<AdminUser> {
    await AdminService.assertNotAdmin(userId);
    await withTransaction(async (tx) => {
      await tx.query('UPDATE users SET blocked_at = CASE WHEN $2 THEN now() END WHERE id = $1', [userId, blocked]);
      if (blocked) await tx.query('DELETE FROM refresh_tokens WHERE user_id = $1', [userId]);
    });
    await AdminService.log(adminId, blocked ? 'block_user' : 'unblock_user', userId);
    return AdminService.getUser(userId);
  }

  /** Ends all of the user's sessions; they can sign in again with their password. */
  static async signOutUser(adminId: string, userId: string): Promise<void> {
    await AdminService.assertNotAdmin(userId);
    await query('DELETE FROM refresh_tokens WHERE user_id = $1', [userId]);
    await AdminService.log(adminId, 'sign_out_user', userId);
  }

  /** For users who forgot their password. Also signs them out everywhere. */
  static async setPassword(adminId: string, userId: string, password: string): Promise<void> {
    await AdminService.assertNotAdmin(userId);
    await AuthService.setPassword(userId, password);
    await AdminService.log(adminId, 'set_password', userId);
  }

  /** Permanently deletes a chat for everyone in it. Returns its members. */
  static async deleteConversation(adminId: string, conversationId: string): Promise<string[]> {
    if (!isValidId(conversationId)) throw new Error('Conversation not found');
    const participantIds = await MessageService.getParticipantIds(conversationId);
    const deleted = await queryOne('DELETE FROM conversations WHERE id = $1 RETURNING id', [conversationId]);
    if (!deleted) throw new Error('Conversation not found');
    await AdminService.log(adminId, 'delete_chat', conversationId);
    return participantIds;
  }

  /** Permanently deletes an account with all of its chats. Returns the chats' other members, to tell their apps. */
  static async deleteUser(
    adminId: string,
    userId: string
  ): Promise<Array<{ conversationId: string; userId: string }>> {
    await AdminService.assertNotAdmin(userId);
    const affected = await withTransaction(async (tx) => {
      const { rows } = await tx.query(
        `SELECT other.conversation_id::text AS "conversationId", other.user_id::text AS "userId"
           FROM conversation_participants mine
           JOIN conversation_participants other
             ON other.conversation_id = mine.conversation_id AND other.user_id <> mine.user_id
          WHERE mine.user_id = $1`,
        [userId]
      );
      await tx.query(
        `DELETE FROM conversations WHERE id IN (SELECT conversation_id FROM conversation_participants WHERE user_id = $1)`,
        [userId]
      );
      await tx.query('DELETE FROM users WHERE id = $1', [userId]);
      return rows;
    });
    await AdminService.log(adminId, 'delete_user', userId);
    return affected;
  }

  static async deleteMessage(adminId: string, messageId: string) {
    const result = await MessageService.deleteMessage(messageId, adminId, true);
    await AdminService.log(adminId, 'delete_message', messageId);
    return result;
  }

  private static async assertNotAdmin(userId: string): Promise<void> {
    const user = await AdminService.getUser(userId);
    if (isAdminEmail(user.email)) throw new Error('Not authorized: admin accounts cannot be blocked or deleted');
  }

  private static async log(adminId: string, action: string, targetId: string): Promise<void> {
    await query('INSERT INTO admin_log (admin_id, action, target_id) VALUES ($1, $2, $3)', [adminId, action, targetId]);
  }
}
