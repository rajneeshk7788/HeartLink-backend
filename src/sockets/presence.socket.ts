import { Server, Socket } from 'socket.io';
import { UserService } from '../services/user/user.service';
import { ADMIN_ROOM, onlineUsers, getOnlineUserIds } from './socketManager';

/** Presence is shared only with people the user chats with, and with admins. */
const announce = async (io: Server, userId: string, event: string, data: object): Promise<void> => {
  const contacts = await UserService.getContactIds(userId);
  io.to([ADMIN_ROOM, ...contacts.map((id) => `user:${id}`)]).emit(event, data);
};

export const registerPresenceHandlers = (io: Server, socket: Socket): void => {
  const userId: string = socket.data.userId;
  if (!userId) return;

  // Add socket ID to user's set of connections
  if (!onlineUsers.has(userId)) {
    onlineUsers.set(userId, new Set());
  }
  const userSockets = onlineUsers.get(userId)!;
  const wasOffline = userSockets.size === 0;
  userSockets.add(socket.id);

  // Join personal room for targeted events
  socket.join(`user:${userId}`);
  if (socket.data.isAdmin) socket.join(ADMIN_ROOM);

  const visibleOnlineIds = async (): Promise<string[]> => {
    if (socket.data.isAdmin) return getOnlineUserIds();
    const contacts = new Set(await UserService.getContactIds(userId));
    return getOnlineUserIds().filter((id) => id === userId || contacts.has(id));
  };
  const logError = (err: any) => console.error('[Presence]', err.message);

  // If user just came online from 0 active connections
  if (wasOffline) {
    const now = new Date();
    UserService.setPresence(userId, true).catch((err) =>
      console.error('[Presence] Failed to mark online:', err.message)
    );
    announce(io, userId, 'user:online', { userId, isOnline: true, lastSeen: now.toISOString() }).catch(logError);
  }

  // Push the list of online contacts to the newly connected client
  visibleOnlineIds()
    .then((onlineUserIds) => socket.emit('presence:sync', { onlineUserIds }))
    .catch(logError);

  // Client asks which of its contacts are online
  socket.on('users:get_online', (callback?: (onlineUserIds: string[]) => void) => {
    visibleOnlineIds()
      .then((onlineList) => {
        if (typeof callback === 'function') callback(onlineList);
        else socket.emit('users:online_list', onlineList);
      })
      .catch(logError);
  });

  // Handle disconnect
  socket.on('disconnect', async () => {
    const currentSockets = onlineUsers.get(userId);
    if (!currentSockets) return;
    currentSockets.delete(socket.id);
    if (currentSockets.size === 0) {
      onlineUsers.delete(userId);
      const lastSeen = new Date();
      try {
        await UserService.setPresence(userId, false);
      } catch (err: any) {
        console.error('[Presence] Failed to mark offline:', err.message);
      }
      await announce(io, userId, 'user:offline', {
        userId,
        isOnline: false,
        lastSeen: lastSeen.toISOString(),
      }).catch(logError);
    }
  });
};
