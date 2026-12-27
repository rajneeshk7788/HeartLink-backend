import { Server } from 'socket.io';

let ioInstance: Server | null = null;

// Map of userId -> Set of socketIds (supports multiple tabs / devices per user)
export const onlineUsers = new Map<string, Set<string>>();

export const setIO = (io: Server): void => {
  ioInstance = io;
};

export const getIO = (): Server => {
  if (!ioInstance) {
    throw new Error('Socket.IO has not been initialized');
  }
  return ioInstance;
};

export const emitToUser = (userId: string, event: string, data: any): void => {
  if (ioInstance) {
    ioInstance.to(`user:${userId}`).emit(event, data);
  }
};

/** Emit once to every device of every listed user (socket.io de-duplicates across rooms). */
export const emitToUsers = (userIds: string[], event: string, data: any): void => {
  if (ioInstance && userIds.length > 0) {
    ioInstance.to(userIds.map((id) => `user:${id}`)).emit(event, data);
  }
};

/** Room of every connected admin device. */
export const ADMIN_ROOM = 'admins';

/** Drops all connections of a user (blocked or deleted). */
export const disconnectUser = (userId: string): void => {
  ioInstance?.in(`user:${userId}`).disconnectSockets(true);
};

export const emitToConversation = (conversationId: string, event: string, data: any): void => {
  if (ioInstance) {
    ioInstance.to(`conversation:${conversationId}`).emit(event, data);
  }
};

/** Connected with at least one device, even if the app is in the background. */
export const isUserConnected = (userId: string): boolean => !!onlineUsers.get(userId)?.size;

/** Devices that have the app on screen right now, per user. */
export const activeSockets = new Map<string, Set<string>>();
/** Users who left the app less than config.activeGraceMs ago: still shown as active. */
export const leaving = new Map<string, NodeJS.Timeout>();

/** Has the app on screen right now. */
export const isUserActive = (userId: string): boolean => !!activeSockets.get(userId)?.size;

/** Shown as "Active now": the app is open, or was until a moment ago. */
export const isUserOnline = (userId: string): boolean => isUserActive(userId) || leaving.has(userId);

export const getOnlineUserIds = (): string[] => [...new Set([...activeSockets.keys(), ...leaving.keys()])];
