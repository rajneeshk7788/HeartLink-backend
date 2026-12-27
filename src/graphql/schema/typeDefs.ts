export const typeDefs = `#graphql
  enum MessageType {
    text
    image
    audio
    video
    call_log
  }

  enum MessageStatus {
    sent
    delivered
    read
  }

  enum CallType {
    audio
    video
  }

  enum CallStatus {
    initiated
    ringing
    accepted
    rejected
    missed
    completed
    busy
  }

  type User {
    id: ID!
    username: String!
    "Short 9-digit User ID that people share to be found."
    userCode: String
    "Only visible on your own user record; null for everyone else."
    email: String
    displayName: String!
    avatar: String
    bio: String
    gender: String
    statusMessage: String
    isOnline: Boolean!
    lastSeen: String
    createdAt: String!
    updatedAt: String!
  }

  type AdminStats {
    totalUsers: Int!
    onlineUsers: Int!
    newUsersThisWeek: Int!
    blockedUsers: Int!
    totalChats: Int!
    totalMessages: Int!
    totalPhotos: Int!
    totalCalls: Int!
  }

  "A user as the admin dashboard sees them."
  type AdminUser {
    id: ID!
    username: String!
    userCode: String
    email: String!
    displayName: String!
    avatar: String
    bio: String
    gender: String
    isOnline: Boolean!
    lastSeen: String
    createdAt: String!
    blocked: Boolean!
    isAdmin: Boolean!
    messageCount: Int!
    statusMessage: String
  }

  enum AdminUserFilter {
    all
    online
    blocked
    new
  }

  type AdminUserDetails {
    user: AdminUser!
    blockedAt: String
    chatCount: Int!
    callCount: Int!
    photoCount: Int!
    "Devices that are still signed in."
    deviceCount: Int!
    lastSignIn: String
  }

  "One action of an admin."
  type AdminLogEntry {
    id: ID!
    action: String!
    targetId: ID!
    "The user, or the people in the chat; null when deleted since."
    targetName: String
    adminName: String
    createdAt: String!
  }

  type UnreadCount {
    userId: ID!
    count: Int!
  }

  type Conversation {
    id: ID!
    participants: [User!]!
    lastMessage: Message
    unreadCounts: [UnreadCount!]!
    createdAt: String!
    updatedAt: String!
  }

  "One person's emoji on a message."
  type Reaction {
    userId: ID!
    emoji: String!
  }

  type Message {
    id: ID!
    conversationId: ID!
    sender: User!
    content: String!
    type: MessageType!
    readBy: [ID!]!
    reactions: [Reaction!]!
    status: MessageStatus!
    createdAt: String!
    updatedAt: String!
  }

  type CallRecord {
    id: ID!
    caller: User!
    receiver: User!
    conversationId: ID
    callType: CallType!
    status: CallStatus!
    startedAt: String
    endedAt: String
    duration: Int!
    createdAt: String!
    updatedAt: String!
  }

  input UpdateProfileInput {
    displayName: String
    bio: String
    avatar: String
    gender: String
    statusMessage: String
  }

  input CreateCallInput {
    receiverId: ID!
    callType: CallType!
    conversationId: ID
  }

  type Query {
    GetCurrentUser: User!
    "Members: the person with exactly this username. Admins: all users, filtered by name."
    SearchUsers(query: String): [User!]!
    GetUserProfile(userId: ID!): User
    GetConversations: [Conversation!]!
    GetConversation(conversationId: ID!): Conversation
    GetMessages(conversationId: ID!, limit: Int, offset: Int): [Message!]!
    GetCallHistory: [CallRecord!]!

    "The Admin* operations need an account listed in ADMIN_EMAILS."
    AdminStats: AdminStats!
    AdminUsers(search: String, limit: Int, offset: Int, filter: AdminUserFilter = all): [AdminUser!]!
    AdminUserDetails(userId: ID!): AdminUserDetails!
    "Chats of one user, or of everybody without userId."
    AdminConversations(userId: ID, limit: Int, offset: Int): [Conversation!]!
    AdminMessages(conversationId: ID!, limit: Int, offset: Int): [Message!]!
    "Calls of one user, or of everybody without userId."
    AdminCalls(userId: ID, limit: Int, offset: Int): [CallRecord!]!
    AdminLog(limit: Int, offset: Int): [AdminLogEntry!]!
  }

  type Mutation {
    UpdateProfile(input: UpdateProfileInput!): User!
    CreateConversation(participantId: ID!): Conversation!
    SendMessage(conversationId: ID!, content: String!, type: MessageType): Message!
    MarkMessageAsRead(messageId: ID!): Message!
    MarkConversationAsRead(conversationId: ID!): Conversation!
    "Puts your emoji on a message (one per person); without emoji it is removed."
    ReactToMessage(messageId: ID!, emoji: String): Message!
    "This phone's Firebase token, for notifications while the app is closed."
    RegisterPushToken(token: String!): Boolean!
    UnregisterPushToken(token: String!): Boolean!
    "forEveryone (default) needs you to be the sender; false removes any message from your own view only."
    DeleteMessage(messageId: ID!, forEveryone: Boolean = true): Boolean!
    "Deletes the chat for you. The other person keeps their copy; it returns if a new message arrives."
    DeleteConversation(conversationId: ID!): Boolean!
    CreateCallRecord(input: CreateCallInput!): CallRecord!
    "Calls are normally recorded by the server during socket signaling. A finished call cannot be changed."
    UpdateCallStatus(
      callId: ID!
      status: CallStatus!
      "Ignored: the server measures the duration from when the call was answered."
      duration: Int @deprecated(reason: "The server measures call duration.")
    ): CallRecord!

    AdminSetUserBlocked(userId: ID!, blocked: Boolean!): AdminUser!
    "Permanently deletes the account and all of its chats."
    AdminDeleteUser(userId: ID!): Boolean!
    "Ends all sessions of the user."
    AdminSignOutUser(userId: ID!): Boolean!
    "Sets a new password and ends all sessions of the user."
    AdminSetPassword(userId: ID!, password: String!): Boolean!
    "Deletes a chat for everyone in it."
    AdminDeleteConversation(conversationId: ID!): Boolean!
    "Deletes any message for everyone."
    AdminDeleteMessage(messageId: ID!): Boolean!
  }
`;
