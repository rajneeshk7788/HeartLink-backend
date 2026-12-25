/**
 * Copies accounts, chats, photos and call history from this PC's database into an
 * EMPTY hosted one. The source is only read. Everything is copied, or nothing is.
 *
 * Put the target in backend/.env (git-ignored), then run: npm run db:copy
 *   TARGET_DATABASE_URL=postgresql://...
 *
 * The demo users (alice/bob/charlie) and their chats are skipped: their password is
 * public. Login sessions are not copied, so everyone signs in again with their password.
 * The target needs its tables first (start the backend against it once).
 */
require('dotenv').config();
const { Pool } = require('pg');

const DEMO = ['alice@example.com', 'bob@example.com', 'charlie@example.com'];
const source = process.env.DATABASE_URL;
const target = process.env.TARGET_DATABASE_URL;
const isLocal = (u) => ['localhost', '127.0.0.1', '[::1]'].includes(new URL(u).hostname);

// Parents before children; $1 = demo emails
const KEEP_USERS = 'SELECT id FROM users WHERE email <> ALL($1)';
const KEEP_CHATS = `SELECT c.id FROM conversations c WHERE NOT EXISTS (
  SELECT 1 FROM conversation_participants p WHERE p.conversation_id = c.id AND p.user_id NOT IN (${KEEP_USERS}))`;
const TABLES = [
  ['users', `id IN (${KEEP_USERS})`],
  ['conversations', `id IN (${KEEP_CHATS})`],
  ['conversation_participants', `conversation_id IN (${KEEP_CHATS})`],
  ['messages', `conversation_id IN (${KEEP_CHATS})`],
  ['message_reads', `message_id IN (SELECT id FROM messages WHERE conversation_id IN (${KEEP_CHATS}))`],
  ['message_hides', `message_id IN (SELECT id FROM messages WHERE conversation_id IN (${KEEP_CHATS}))`],
  ['media', `conversation_id IN (${KEEP_CHATS})`],
  ['call_records', `caller_id IN (${KEEP_USERS}) AND receiver_id IN (${KEEP_USERS})`],
];

(async () => {
  if (!source || !target) throw new Error('Set DATABASE_URL and TARGET_DATABASE_URL in backend/.env');
  if (source === target) throw new Error('Source and target are the same database');
  const from = new Pool({ connectionString: source, max: 1 });
  const to = new Pool({ connectionString: target, max: 1, ssl: isLocal(target) ? undefined : { rejectUnauthorized: true } });
  const tx = await to.connect();
  try {
    const { rows: ready } = await tx.query("SELECT to_regclass('public.media') IS NOT NULL AS ok");
    if (!ready[0].ok) throw new Error('The target has no tables yet: start the backend against it once first');
    await tx.query('BEGIN');
    await tx.query('LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE');
    const { rows: existing } = await tx.query('SELECT count(*)::int AS n FROM users');
    if (existing[0].n > 0) throw new Error(`The target already has ${existing[0].n} user(s); nothing was copied`);

    const lastMessages = [];
    for (const [table, where] of TABLES) {
      const { rows } = await from.query(`SELECT * FROM ${table} WHERE ${where}`, [DEMO]);
      for (const row of rows) {
        if (table === 'users') Object.assign(row, { is_online: false, reset_password_token: null, reset_password_expires: null });
        if (table === 'conversations') {
          lastMessages.push([row.id, row.last_message_id]);
          row.last_message_id = null; // messages do not exist yet
        }
        if (table === 'call_records' && !lastMessages.some(([id]) => id === row.conversation_id)) row.conversation_id = null;
        const cols = Object.keys(row);
        await tx.query(
          `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
          Object.values(row)
        );
      }
      console.log(`${table.padEnd(26)} ${rows.length}`);
    }
    for (const pair of lastMessages) await tx.query('UPDATE conversations SET last_message_id = $2 WHERE id = $1', pair);
    await tx.query('COMMIT');
    console.log('Copied. Now remove TARGET_DATABASE_URL from backend/.env.');
  } catch (err) {
    await tx.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    tx.release();
    await Promise.all([from.end(), to.end()]);
  }
})().catch((err) => {
  console.error('Copy failed:', err.message);
  process.exitCode = 1;
});
