import { GraphQLError } from 'graphql';
import { UserService } from '../../services/user/user.service';
import { MessageService } from '../../services/message/message.service';
import { CallService } from '../../services/call/call.service';
import { AdminService, AdminUserFilter } from '../../services/admin/admin.service';
import { isAdminEmail } from '../../config';
import { disconnectUser, emitToUser, emitToUsers, getOnlineUserIds, isUserOnline } from '../../sockets/socketManager';
import { PushService } from '../../services/push/push.service';
import { User } from '../../models/types';

export interface GraphQLContext {
  user: User | null;
}

const checkAuth = (context: GraphQLContext): User => {
  if (!context.user) {
    throw new GraphQLError('Authentication required for this operation', {
      extensions: { code: 'UNAUTHENTICATED' },
    });
  }
  return context.user;
};

const checkAdmin = (context: GraphQLContext): User => {
  const user = checkAuth(context);
  if (!isAdminEmail(user.email)) {
    throw new GraphQLError('Not authorized: admins only', { extensions: { code: 'FORBIDDEN' } });
  }
  return user;
};

interface Page {
  limit?: number;
  offset?: number;
}

/** Converts service errors into client-friendly GraphQL errors. */
const run = async <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (err: any) {
    if (err instanceof GraphQLError) throw err;
    const message: string = err?.message || 'Request failed';
    const code = /not found|access denied/i.test(message)
      ? 'NOT_FOUND'
      : /not authorized/i.test(message)
        ? 'FORBIDDEN'
        : 'BAD_USER_INPUT';
    throw new GraphQLError(message, { extensions: { code } });
  }
};

const idOf = (parent: any): string => String(parent?.id);

const toISO = (value: any): string | null => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};
// Non-null timestamp fields fall back to "now" rather than crashing on partial documents
const toISORequired = (value: any): string => toISO(value) || new Date().toISOString();

/** Plain JSON copy for socket payloads (Dates become ISO strings). */
const serialize = <T>(value: T): T => JSON.parse(JSON.stringify(value));

export const resolvers = {
  User: {
    id: idOf,
    // Email is private: only returned on the requesting user's own record
    email: (parent: any, _: any, context: GraphQLContext) =>
      context.user && idOf(parent) === context.user.id ? parent.email || null : null,
    isOnline: (parent: any) => isUserOnline(idOf(parent)),
    createdAt: (parent: any) => toISORequired(parent.createdAt),
    updatedAt: (parent: any) => toISORequired(parent.updatedAt),
    lastSeen: (parent: any) => toISO(parent.lastSeen),
  },

  AdminUser: {
    isOnline: (parent: any) => isUserOnline(idOf(parent)),
    isAdmin: (parent: any) => isAdminEmail(parent.email),
    createdAt: (parent: any) => toISORequired(parent.createdAt),
    lastSeen: (parent: any) => toISO(parent.lastSeen),
  },

  AdminUserDetails: {
    blockedAt: (parent: any) => toISO(parent.blockedAt),
    lastSignIn: (parent: any) => toISO(parent.lastSignIn),
  },

  AdminLogEntry: {
    createdAt: (parent: any) => toISORequired(parent.createdAt),
  },

  Conversation: {
    id: idOf,
    createdAt: (parent: any) => toISORequired(parent.createdAt),
    updatedAt: (parent: any) => toISORequired(parent.updatedAt),
  },

  UnreadCount: {
    userId: (parent: any) => parent.userId?.toString() || parent.userId,
    count: (parent: any) => parent.count || 0,
  },

  Message: {
    id: idOf,
    conversationId: (parent: any) => parent.conversationId?.toString() || parent.conversationId,
    readBy: (parent: any) => (parent.readBy || []).map((id: any) => id.toString()),
    createdAt: (parent: any) => toISORequired(parent.createdAt),
    updatedAt: (parent: any) => toISORequired(parent.updatedAt),
  },

  CallRecord: {
    id: idOf,
    conversationId: (parent: any) => (parent.conversationId ? parent.conversationId.toString() : null),
    startedAt: (parent: any) => toISO(parent.startedAt),
    endedAt: (parent: any) => toISO(parent.endedAt),
    createdAt: (parent: any) => toISORequired(parent.createdAt),
    updatedAt: (parent: any) => toISORequired(parent.updatedAt),
  },

  Query: {
    GetCurrentUser: async (_: any, __: any, context: GraphQLContext) => checkAuth(context),

    SearchUsers: async (_: any, { query }: { query?: string }, context: GraphQLContext) => {
      const user = checkAuth(context);
      return run(() =>
        isAdminEmail(user.email)
          ? UserService.searchUsers(query || '', user.id)
          : UserService.findExact(query || '', user.id)
      );
    },

    GetUserProfile: async (_: any, { userId }: { userId: string }, context: GraphQLContext) => {
      const user = checkAuth(context);
      const allowed =
        userId === user.id || isAdminEmail(user.email) || (await UserService.getContactIds(user.id)).includes(userId);
      const profile = allowed ? await UserService.getUserProfile(userId) : null;
      if (!profile) {
        throw new GraphQLError('User not found', { extensions: { code: 'NOT_FOUND' } });
      }
      return profile;
    },

    GetConversations: async (_: any, __: any, context: GraphQLContext) => {
      const user = checkAuth(context);
      return run(() => MessageService.getConversations(user.id));
    },

    GetConversation: async (_: any, { conversationId }: { conversationId: string }, context: GraphQLContext) => {
      const user = checkAuth(context);
      const conversation = await MessageService.getConversation(conversationId, user.id);
      if (!conversation) {
        throw new GraphQLError('Conversation not found or access denied', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      return conversation;
    },

    GetMessages: async (
      _: any,
      { conversationId, limit, offset }: { conversationId: string; limit?: number; offset?: number },
      context: GraphQLContext
    ) => {
      const user = checkAuth(context);
      return run(() =>
        MessageService.getMessages(conversationId, user.id, limit ?? 50, offset ?? 0)
      );
    },

    GetCallHistory: async (_: any, __: any, context: GraphQLContext) => {
      const user = checkAuth(context);
      return run(() => CallService.getCallHistory(user.id));
    },

    AdminStats: async (_: any, __: any, context: GraphQLContext) => {
      checkAdmin(context);
      return run(async () => ({ ...(await AdminService.getStats()), onlineUsers: getOnlineUserIds().length }));
    },

    AdminUsers: async (
      _: any,
      { search, limit, offset, filter }: Page & { search?: string; filter?: AdminUserFilter },
      context: GraphQLContext
    ) => {
      checkAdmin(context);
      return run(() => AdminService.getUsers(search, limit, offset, filter || 'all', getOnlineUserIds()));
    },

    AdminUserDetails: async (_: any, { userId }: { userId: string }, context: GraphQLContext) => {
      checkAdmin(context);
      return run(() => AdminService.getUserDetails(userId));
    },

    AdminLog: async (_: any, { limit, offset }: Page, context: GraphQLContext) => {
      checkAdmin(context);
      return run(() => AdminService.getLog(limit, offset));
    },

    AdminConversations: async (
      _: any,
      { userId, limit, offset }: Page & { userId?: string },
      context: GraphQLContext
    ) => {
      const admin = checkAdmin(context);
      return run(() => AdminService.getConversations(admin.id, userId, limit, offset));
    },

    AdminMessages: async (
      _: any,
      { conversationId, limit, offset }: Page & { conversationId: string },
      context: GraphQLContext
    ) => {
      const admin = checkAdmin(context);
      return run(() => AdminService.getMessages(admin.id, conversationId, limit, offset));
    },

    AdminCalls: async (_: any, { userId, limit, offset }: Page & { userId?: string }, context: GraphQLContext) => {
      checkAdmin(context);
      return run(() => AdminService.getCalls(userId, limit, offset));
    },
  },

  Mutation: {
    UpdateProfile: async (_: any, { input }: { input: any }, context: GraphQLContext) => {
      const user = checkAuth(context);
      return run(() => UserService.updateProfile(user.id, input || {}));
    },

    CreateConversation: async (_: any, { participantId }: { participantId: string }, context: GraphQLContext) => {
      const user = checkAuth(context);
      const { conversation, created } = await run(() =>
        MessageService.createConversation(user.id, participantId)
      );

      // Only a new chat is announced: an existing one may have been deleted by the other person,
      // and must not reappear for them until a message is sent
      if (created) {
        emitToUser(participantId, 'conversation:created', serialize(conversation));
        // The two can see each other's online status from now on
        for (const [viewer, other] of [[user.id, participantId], [participantId, user.id]]) {
          if (isUserOnline(other)) emitToUser(viewer, 'user:online', { userId: other, isOnline: true });
        }
      }

      return conversation;
    },

    SendMessage: async (
      _: any,
      { conversationId, content, type }: { conversationId: string; content: string; type?: any },
      context: GraphQLContext
    ) => {
      const user = checkAuth(context);
      const { message, participantIds } = await run(() =>
        MessageService.sendMessage(user.id, conversationId, content, type || 'text')
      );

      // Deliver to every device of every participant (chat list + open chat both update)
      emitToUsers(participantIds, 'message:new', serialize(message));
      void PushService.notifyMessage(message, participantIds);

      return message;
    },

    ReactToMessage: async (
      _: any,
      { messageId, emoji }: { messageId: string; emoji?: string | null },
      context: GraphQLContext
    ) => {
      const user = checkAuth(context);
      const { message, participantIds } = await run(() => MessageService.react(messageId, user.id, emoji || null));
      emitToUsers(participantIds, 'message:reaction', {
        conversationId: message.conversationId,
        messageId: message.id,
        reactions: message.reactions,
      });
      return message;
    },

    RegisterPushToken: async (_: any, { token }: { token: string }, context: GraphQLContext) => {
      const user = checkAuth(context);
      await run(() => PushService.register(user.id, token));
      // false: this server cannot send notifications, so the app stays connected instead
      return PushService.enabled;
    },

    UnregisterPushToken: async (_: any, { token }: { token: string }, context: GraphQLContext) => {
      const user = checkAuth(context);
      await run(() => PushService.unregister(user.id, token));
      return true;
    },

    MarkMessageAsRead: async (_: any, { messageId }: { messageId: string }, context: GraphQLContext) => {
      const user = checkAuth(context);
      const message = await run(() => MessageService.markMessageAsRead(messageId, user.id));
      const participantIds = await MessageService.getParticipantIds(message.conversationId);

      emitToUsers(participantIds, 'message:read', {
        conversationId: message.conversationId,
        messageId: message.id,
        userId: user.id,
      });

      return message;
    },

    MarkConversationAsRead: async (
      _: any,
      { conversationId }: { conversationId: string },
      context: GraphQLContext
    ) => {
      const user = checkAuth(context);
      const { conversation, messageIds } = await run(() =>
        MessageService.markConversationAsRead(conversationId, user.id)
      );

      emitToUsers(
        conversation.participants.map((p: any) => idOf(p)),
        'conversation:read',
        { conversationId, userId: user.id, messageIds }
      );

      return conversation;
    },

    DeleteMessage: async (
      _: any,
      { messageId, forEveryone }: { messageId: string; forEveryone?: boolean },
      context: GraphQLContext
    ) => {
      const user = checkAuth(context);
      if (forEveryone === false) {
        const { conversationId } = await run(() => MessageService.hideMessage(messageId, user.id));
        // Only this user's own devices
        emitToUser(user.id, 'message:deleted', { conversationId, messageId });
        return true;
      }
      const { conversationId, participantIds } = await run(() =>
        MessageService.deleteMessage(messageId, user.id)
      );
      emitToUsers(participantIds, 'message:deleted', { conversationId, messageId });
      return true;
    },

    DeleteConversation: async (_: any, { conversationId }: { conversationId: string }, context: GraphQLContext) => {
      const user = checkAuth(context);
      await run(() => MessageService.deleteConversation(conversationId, user.id));
      emitToUser(user.id, 'conversation:deleted', { conversationId });
      return true;
    },

    CreateCallRecord: async (_: any, { input }: { input: any }, context: GraphQLContext) => {
      const user = checkAuth(context);
      return run(() =>
        CallService.createCallRecord({
          callerId: user.id,
          receiverId: input.receiverId,
          callType: input.callType,
          conversationId: input.conversationId,
        })
      );
    },

    UpdateCallStatus: async (
      _: any,
      { callId, status, duration }: { callId: string; status: any; duration?: number },
      context: GraphQLContext
    ) => {
      const user = checkAuth(context);
      return run(() => CallService.updateCallStatus(callId, status, duration, user.id));
    },

    AdminSetUserBlocked: async (
      _: any,
      { userId, blocked }: { userId: string; blocked: boolean },
      context: GraphQLContext
    ) => {
      const admin = checkAdmin(context);
      const user = await run(() => AdminService.setBlocked(admin.id, userId, blocked));
      if (blocked) disconnectUser(userId);
      return user;
    },

    AdminDeleteUser: async (_: any, { userId }: { userId: string }, context: GraphQLContext) => {
      const admin = checkAdmin(context);
      const affected = await run(() => AdminService.deleteUser(admin.id, userId));
      disconnectUser(userId);
      affected.forEach((a) => emitToUser(a.userId, 'conversation:deleted', { conversationId: a.conversationId }));
      return true;
    },

    AdminSignOutUser: async (_: any, { userId }: { userId: string }, context: GraphQLContext) => {
      const admin = checkAdmin(context);
      await run(() => AdminService.signOutUser(admin.id, userId));
      await PushService.unregisterAll(userId);
      disconnectUser(userId);
      return true;
    },

    AdminSetPassword: async (
      _: any,
      { userId, password }: { userId: string; password: string },
      context: GraphQLContext
    ) => {
      const admin = checkAdmin(context);
      await run(() => AdminService.setPassword(admin.id, userId, password));
      await PushService.unregisterAll(userId);
      disconnectUser(userId);
      return true;
    },

    AdminDeleteConversation: async (
      _: any,
      { conversationId }: { conversationId: string },
      context: GraphQLContext
    ) => {
      const admin = checkAdmin(context);
      const participantIds = await run(() => AdminService.deleteConversation(admin.id, conversationId));
      emitToUsers(participantIds, 'conversation:deleted', { conversationId });
      return true;
    },

    AdminDeleteMessage: async (_: any, { messageId }: { messageId: string }, context: GraphQLContext) => {
      const admin = checkAdmin(context);
      const { conversationId, participantIds } = await run(() => AdminService.deleteMessage(admin.id, messageId));
      emitToUsers(participantIds, 'message:deleted', { conversationId, messageId });
      return true;
    },
  },
};
