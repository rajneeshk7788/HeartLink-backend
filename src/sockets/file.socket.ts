import crypto from 'crypto';
import { Server, Socket } from 'socket.io';
import { MessageService } from '../services/message/message.service';
import { isUserActive } from './socketManager';

/**
 * Sending an APK straight from one phone to the other (WebRTC data channel). The server only
 * introduces the two phones; the file never passes through it and nothing is stored.
 *
 * client -> server
 *   file:offer   { conversationId, name, size }  ack: { ok, transferId } | { ok: false, message }
 *   file:accept  { transferId }                  ack: boolean
 *   file:signal  { transferId, data }            (session descriptions and ICE candidates)
 *   file:close   { transferId, reason }          (done, declined, cancelled, failed)
 *
 * server -> client
 *   file:incoming { transferId, conversationId, from: { id, displayName }, name, size }
 *   file:accepted { transferId }
 *   file:signal   { transferId, data }
 *   file:closed   { transferId, reason }
 */
interface Transfer {
  id: string;
  senderId: string;
  senderSocketId: string;
  receiverId: string;
  receiverSocketId?: string;
  timer?: NodeJS.Timeout;
}

const ACCEPT_WITHIN_MS = 60_000;
const MAX_BYTES = 2 * 1024 ** 3;
const REASONS = ['done', 'declined', 'cancelled', 'failed'];
const transfers = new Map<string, Transfer>();

/** The bare file name, without folders or invisible characters; null unless it is an APK. */
const cleanName = (name: unknown): string | null => {
  if (typeof name !== 'string') return null;
  const base = (name.split(/[\\/]/).pop() || '').replace(/[\p{C}<>:"|?*]/gu, '').trim();
  return /^[^.].*\.apk$/i.test(base) ? `${base.slice(0, -4).slice(0, 100)}.apk` : null;
};

export const registerFileHandlers = (io: Server, socket: Socket): void => {
  const userId: string = socket.data.userId;

  /** The other end, once accepted; before that every device of the receiver. */
  const otherEnd = (t: Transfer): string =>
    t.senderSocketId === socket.id ? t.receiverSocketId || `user:${t.receiverId}` : t.senderSocketId;

  /** Only the two devices taking part, or a receiving device that has not answered yet. */
  const mine = (transferId: unknown): Transfer | null => {
    const t = typeof transferId === 'string' ? transfers.get(transferId) : undefined;
    if (!t) return null;
    const isReceiver = t.receiverSocketId ? t.receiverSocketId === socket.id : t.receiverId === userId;
    return t.senderSocketId === socket.id || isReceiver ? t : null;
  };

  const close = (t: Transfer, reason: string) => {
    if (!transfers.delete(t.id)) return;
    clearTimeout(t.timer);
    io.to([t.senderSocketId, t.receiverSocketId || `user:${t.receiverId}`]).emit('file:closed', {
      transferId: t.id,
      reason,
    });
  };

  socket.on('file:offer', async (payload: any, ack?: (result: object) => void) => {
    const answer = (result: object) => typeof ack === 'function' && ack(result);
    try {
      const { conversationId, size } = payload || {};
      const name = cleanName(payload?.name);
      if (!name) return answer({ ok: false, message: 'Only APK files can be sent' });
      if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_BYTES) {
        return answer({ ok: false, message: 'This file is empty or too large (max 2 GB)' });
      }
      const participants = await MessageService.getParticipantIds(String(conversationId || ''));
      const receiverId = participants.find((id) => id !== userId);
      if (!participants.includes(userId) || !receiverId) return answer({ ok: false, message: 'Chat not found' });
      if ([...transfers.values()].some((t) => t.senderId === userId || t.receiverId === userId)) {
        return answer({ ok: false, message: 'Another file is being sent. Please wait until it is finished.' });
      }
      if (!isUserActive(receiverId)) {
        return answer({ ok: false, message: 'Your friend must have the app open to receive a file.' });
      }

      const transfer: Transfer = { id: crypto.randomUUID(), senderId: userId, senderSocketId: socket.id, receiverId };
      transfer.timer = setTimeout(() => close(transfer, 'no-answer'), ACCEPT_WITHIN_MS);
      transfers.set(transfer.id, transfer);
      answer({ ok: true, transferId: transfer.id });
      io.to(`user:${receiverId}`).emit('file:incoming', {
        transferId: transfer.id,
        conversationId,
        from: { id: userId, displayName: socket.data.user?.displayName || 'Someone' },
        name,
        size,
      });
    } catch (err: any) {
      console.error('[FileSocket] offer error:', err.message);
      answer({ ok: false, message: 'Could not send the file' });
    }
  });

  socket.on('file:accept', (payload: { transferId?: string } = {}, ack?: (ok: boolean) => void) => {
    const t = mine(payload?.transferId);
    const ok = !!t && t.receiverId === userId && !t.receiverSocketId;
    if (t && ok) {
      clearTimeout(t.timer);
      t.receiverSocketId = socket.id;
      socket.to(`user:${userId}`).emit('file:closed', { transferId: t.id, reason: 'other-device' });
      io.to(t.senderSocketId).emit('file:accepted', { transferId: t.id });
    }
    if (typeof ack === 'function') ack(ok);
  });

  socket.on('file:signal', (payload: { transferId?: string; data?: unknown } = {}) => {
    const t = mine(payload?.transferId);
    if (!t?.receiverSocketId || !payload.data) return;
    io.to(otherEnd(t)).emit('file:signal', { transferId: t.id, data: payload.data });
  });

  socket.on('file:close', (payload: { transferId?: string; reason?: string } = {}) => {
    const t = mine(payload?.transferId);
    if (t) close(t, REASONS.includes(payload.reason || '') ? payload.reason! : 'cancelled');
  });

  socket.on('disconnect', () => {
    for (const t of transfers.values()) {
      if (t.senderSocketId === socket.id || t.receiverSocketId === socket.id) close(t, 'failed');
    }
  });
};
