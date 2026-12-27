import { query, queryOne } from '../../db';
import { User, isValidId, selfUserColumns } from '../../models/types';
import { isSafeHttpUrl } from '../../utils/validation';

export interface UpdateProfileInput {
  displayName?: string | null;
  bio?: string | null;
  avatar?: string | null;
  gender?: string | null;
  statusMessage?: string | null;
}

const MAX_QUERY_LENGTH = 50;
export const ALLOWED_GENDERS = ['male', 'female', 'non-binary', 'other', 'prefer-not-to-say'];

/** Escape LIKE wildcards so user input is matched literally. */
export const escapeLike = (value: string): string => value.replace(/[\\%_]/g, (c) => `\\${c}`);

/** The 9-digit User ID in a search text ("123 456 789" and "ID: 123-456-789" work too), or null. */
export const parseUserCode = (text: string): string | null => {
  const digits = text.trim().replace(/^(user\s*)?id\s*:?/i, '').replace(/[\s-]/g, '');
  return /^[1-9]\d{8}$/.test(digits) ? digits : null;
};

export class UserService {
  static async findById(userId: string): Promise<User | null> {
    if (!isValidId(userId)) return null;
    return queryOne<User>(`SELECT ${selfUserColumns('u')} FROM users u WHERE u.id = $1`, [userId]);
  }

  /** The user behind a session; null when the account is gone or blocked. */
  static async findActive(userId: string): Promise<User | null> {
    if (!isValidId(userId)) return null;
    return queryOne<User>(`SELECT ${selfUserColumns('u')} FROM users u WHERE u.id = $1 AND u.blocked_at IS NULL`, [
      userId,
    ]);
  }

  /** Ids of everyone this user shares a chat with. */
  static async getContactIds(userId: string): Promise<string[]> {
    if (!isValidId(userId)) return [];
    const rows = await query<{ id: string }>(
      `SELECT DISTINCT other.user_id::text AS id
         FROM conversation_participants mine
         JOIN conversation_participants other
           ON other.conversation_id = mine.conversation_id AND other.user_id <> mine.user_id
        WHERE mine.user_id = $1`,
      [userId]
    );
    return rows.map((r) => r.id);
  }

  /** Finds a person by exact User ID or username: members cannot browse who else is registered. */
  static async findExact(searchText: string, currentUserId: string): Promise<User[]> {
    const username = (searchText || '').trim().replace(/^@/, '').toLowerCase();
    if (!username) return [];
    return query<User>(
      `SELECT ${selfUserColumns('u')} FROM users u WHERE u.id <> $1 AND (u.user_code = $3::integer OR u.username = $2) AND u.blocked_at IS NULL
        ORDER BY u.user_code = $3::integer DESC`,
      [currentUserId, username, parseUserCode(searchText)]
    );
  }

  /** Admins only: browse and search all users. */
  static async searchUsers(searchText: string, currentUserId: string): Promise<User[]> {
    const trimmed = (searchText || '').trim().slice(0, MAX_QUERY_LENGTH);

    if (!trimmed) {
      // Recently active users when there is no search text
      return query<User>(
        `SELECT ${selfUserColumns('u')} FROM users u WHERE u.id <> $1 ORDER BY u.last_seen DESC LIMIT 20`,
        [currentUserId]
      );
    }

    // Email is private: only match on public fields
    const pattern = `%${escapeLike(trimmed)}%`;
    return query<User>(
      `SELECT ${selfUserColumns('u')} FROM users u
        WHERE u.id <> $1 AND (u.user_code = $3::integer OR u.username ILIKE $2 OR u.display_name ILIKE $2)
        ORDER BY (u.user_code = $3::integer) IS TRUE DESC, u.display_name ASC LIMIT 20`,
      [currentUserId, pattern, parseUserCode(trimmed)]
    );
  }

  static async getUserProfile(userId: string): Promise<User | null> {
    return UserService.findById(userId);
  }

  static async updateProfile(userId: string, input: UpdateProfileInput): Promise<User> {
    const current = await UserService.findById(userId);
    if (!current) {
      throw new Error('User not found');
    }

    const next = {
      displayName: current.displayName,
      bio: current.bio,
      avatar: current.avatar,
      gender: current.gender,
      statusMessage: current.statusMessage,
    };

    if (input.displayName !== undefined && input.displayName !== null) {
      const displayName = input.displayName.trim();
      if (!displayName) throw new Error('Display name cannot be empty');
      if (displayName.length > 50) throw new Error('Display name is too long (max 50 characters)');
      next.displayName = displayName;
    }
    if (input.bio !== undefined && input.bio !== null) {
      const bio = input.bio.trim();
      if (bio.length > 500) throw new Error('Bio is too long (max 500 characters)');
      next.bio = bio;
    }
    if (input.avatar !== undefined && input.avatar !== null) {
      const avatar = input.avatar.trim();
      if (avatar && !isSafeHttpUrl(avatar)) {
        throw new Error('Avatar must be an http(s) URL');
      }
      next.avatar = avatar;
    }
    if (input.gender !== undefined && input.gender !== null) {
      if (!ALLOWED_GENDERS.includes(input.gender)) {
        throw new Error(`Gender must be one of: ${ALLOWED_GENDERS.join(', ')}`);
      }
      next.gender = input.gender;
    }
    if (input.statusMessage !== undefined && input.statusMessage !== null) {
      const statusMessage = input.statusMessage.trim();
      if (statusMessage.length > 140) throw new Error('Status message is too long (max 140 characters)');
      next.statusMessage = statusMessage;
    }

    const updated = await queryOne<User>(
      `UPDATE users u SET display_name = $2, bio = $3, avatar = $4, gender = $5, status_message = $6, updated_at = now()
        WHERE u.id = $1
        RETURNING ${selfUserColumns('u')}`,
      [userId, next.displayName, next.bio, next.avatar, next.gender, next.statusMessage]
    );
    return updated!;
  }

  static async setPresence(userId: string, isOnline: boolean): Promise<void> {
    if (!isValidId(userId)) return;
    await query('UPDATE users SET is_online = $2, last_seen = now() WHERE id = $1', [userId, isOnline]);
  }

  /** After a restart nobody is connected yet: clear stale online flags. */
  static async resetAllPresence(): Promise<void> {
    await query('UPDATE users SET is_online = false WHERE is_online = true');
  }
}
