import { Server, Socket } from 'socket.io';
import { UserService } from '../services/user/user.service';
import { config } from '../config';
import { ADMIN_ROOM, activeSockets, getOnlineUserIds, leaving, onlineUsers } from './socketManager';

/** Presence is shared only with people the user chats with, and with admins. */
const announce = async (io: Server, userId: string, event: string, data: object): Promise<void> => {
  const contacts = await UserService.getContactIds(userId);
  io.to([ADMIN_ROOM, ...contacts.map((id) => `user:${id}`)]).emit(event, data);
};

const logError = (err: any) => console.error('[Presence]', err.message);

const goOffline = async (io: Server, userId: string): Promise<void> => {
  const lastSeen = new Date().toISOString();
  await UserService.setPresence(userId, false).catch(logError);
  await announce(io, userId, 'user:offline', { userId, isOnline: false, lastSeen }).catch(logError);
};

/** The app of one device came on screen or left it. People stay "active" for a minute after leaving. */
const setActive = (
  io: Server,
  userId: string,
  socketId: string,
  active: boolean,
  graceMs = config.activeGraceMs
): void => {
  const sockets = activeSockets.get(userId) || new Set<string>();
  const wasActive = sockets.size > 0;
  if (active) sockets.add(socketId);
  else sockets.delete(socketId);

  if (sockets.size > 0) {
    activeSockets.set(userId, sockets);
    if (wasActive) return;
    const timer = leaving.get(userId);
    if (timer) {
      clearTimeout(timer);
      leaving.delete(userId);
      return; // never went offline for the others
    }
    UserService.setPresence(userId, true).catch(logError);
    announce(io, userId, 'user:online', { userId, isOnline: true, lastSeen: new Date().toISOString() }).catch(logError);
  } else if (wasActive) {
    activeSockets.delete(userId);
    leaving.set(
      userId,
      setTimeout(() => {
        leaving.delete(userId);
        void goOffline(io, userId);
      }, graceMs)
    );
  }
};

export const registerPresenceHandlers = (io: Server, socket: Socket): void => {
  const userId: string = socket.data.userId;
  if (!userId) return;

  // Add socket ID to user's set of connections
  if (!onlineUsers.has(userId)) {
    onlineUsers.set(userId, new Set());
  }
  const userSockets = onlineUsers.get(userId)!;
  userSockets.add(socket.id);

  // Join personal room for targeted events
  socket.join(`user:${userId}`);
  if (socket.data.isAdmin) socket.join(ADMIN_ROOM);

  const visibleOnlineIds = async (): Promise<string[]> => {
    if (socket.data.isAdmin) return getOnlineUserIds();
    const contacts = new Set(await UserService.getContactIds(userId));
    return getOnlineUserIds().filter((id) => id === userId || contacts.has(id));
  };

  // Apps say whether they are on screen; versions that do not are treated as open while connected
  setActive(io, userId, socket.id, socket.handshake.auth?.active !== false);
  socket.on('app:state', (payload: { active?: boolean } = {}) => {
    setActive(io, userId, socket.id, payload?.active !== false);
  });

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
  socket.on('disconnect', (reason) => {
    // Blocked, deleted or signed out by an admin: gone at once
    setActive(io, userId, socket.id, false, reason === 'server namespace disconnect' ? 0 : undefined);
    const currentSockets = onlineUsers.get(userId);
    currentSockets?.delete(socket.id);
    if (!currentSockets?.size) onlineUsers.delete(userId);
  });
};
