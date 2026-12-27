/**
 * End-to-end smoke test: auth, authorization, GraphQL, Socket.IO chat/typing/read
 * receipts and the full call-signaling state machine.
 *
 * Needs a running backend with the demo users seeded and alice as admin
 * (SEED_DEMO_DATA=true ADMIN_EMAILS=alice@example.com):
 *   SMOKE_BASE_URL=http://localhost:5000 npm run test:smoke
 *
 * It creates messages/calls, so never point it at production data.
 */
const { io } = require('socket.io-client');
const BASE = (process.env.SMOKE_BASE_URL || 'http://localhost:5000').replace(/\/+$/, '');
let failures = 0;
const ok = (cond, label) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}`);
  if (!cond) failures++;
};

const post = async (path, body, token) => {
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
};
const gql = async (token, query, variables = {}) => {
  const res = await fetch(BASE + '/graphql', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ query, variables }),
  });
  return res.json();
};
const login = async (email) => (await post('/api/auth/login', { email, password: 'Password123!' })).json.data;
const connect = (token) =>
  new Promise((resolve, reject) => {
    const s = io(BASE, { auth: { token }, transports: ['websocket'], reconnection: false });
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
  });
const waitFor = (socket, event, ms = 4000, pred = () => true) =>
  new Promise((resolve) => {
    const t = setTimeout(() => {
      socket.off(event, h);
      resolve(null);
    }, ms);
    const h = (data) => {
      if (!pred(data)) return;
      clearTimeout(t);
      socket.off(event, h);
      resolve(data ?? true);
    };
    socket.on(event, h);
  });

(async () => {
  // ---- Auth ----
  const alice = await login('alice@example.com');
  const bob = await login('bob@example.com');
  const charlie = await login('charlie@example.com');
  ok(alice?.accessToken && bob?.accessToken && charlie?.accessToken, 'demo users can log in');
  ok(!('refreshTokens' in alice.user) && !('password' in alice.user), 'login response has no secrets');

  const fp = await post('/api/auth/forgot-password', { email: 'nobody@example.com' });
  ok(fp.status === 200 && !fp.json.resetToken, 'forgot-password for unknown email reveals nothing');

  const bad = await post('/api/auth/login', { email: { $gt: '' }, password: 'x' });
  ok(bad.status === 400, 'object (NoSQL-injection) email rejected with 400');

  // Refresh rotation: old token cannot be reused
  const r1 = await post('/api/auth/refresh-token', { refreshToken: bob.refreshToken });
  ok(r1.status === 200 && r1.json.data.refreshToken, 'refresh token works');
  const r2 = await post('/api/auth/refresh-token', { refreshToken: bob.refreshToken });
  ok(r2.status === 401, 'reused (rotated) refresh token is rejected');
  bob.accessToken = r1.json.data.accessToken;
  bob.refreshToken = r1.json.data.refreshToken;

  // Logout with only a refresh token (no access token)
  const extra = await login('charlie@example.com');
  const lo = await post('/api/auth/logout', { refreshToken: extra.refreshToken });
  const r3 = await post('/api/auth/refresh-token', { refreshToken: extra.refreshToken });
  ok(lo.status === 200 && r3.status === 401, 'logout revokes the refresh token without an access token');

  // ---- GraphQL authorization ----
  const convs = await gql(alice.accessToken, '{ GetConversations { id participants { id username userCode email } } }');
  // The seeded alice<->bob chat (a local database may hold other conversations too)
  const conv = convs.data.GetConversations.find((c) => c.participants.some((p) => p.username === 'bob'));
  ok(!!conv, 'alice has the seeded conversation');
  ok(conv.participants.every((p) => p.email === null), 'emails hidden in participant lists');
  const me = await gql(alice.accessToken, '{ GetCurrentUser { email } SearchUsers(query:"bob") { email } }');
  ok(me.data.GetCurrentUser.email === 'alice@example.com' && me.data.SearchUsers.every((u) => u.email === null),
    'own email visible via GetCurrentUser, others hidden in search');

  const spy = await gql(charlie.accessToken, 'query($c:ID!){ GetMessages(conversationId:$c){ id content } }', { c: conv.id });
  ok(!!spy.errors && !spy.data, 'charlie CANNOT read alice/bob messages');

  const search = await gql(alice.accessToken, '{ SearchUsers(query:"example.com") { id } }');
  ok(search.data.SearchUsers.length === 0, 'search no longer matches on email');
  const redos = await gql(alice.accessToken, '{ SearchUsers(query:"(a+)+$") { id } }');
  ok(!redos.errors, 'regex metacharacters in search are handled safely');

  const badAvatar = await gql(alice.accessToken, 'mutation{ UpdateProfile(input:{avatar:"javascript:alert(1)"}){ id } }');
  ok(!!badAvatar.errors, 'non-http avatar URL rejected');

  // ---- Admin access and the private user list ----
  ok(alice.user.isAdmin === true && bob.user.isAdmin === false, 'login says who is an admin');
  const browse = await gql(bob.accessToken, '{ all: SearchUsers(query:"") { id } part: SearchUsers(query:"ali") { id } exact: SearchUsers(query:"@Alice") { username } }');
  ok(browse.data.all.length === 0 && browse.data.part.length === 0, 'a member CANNOT browse other users');
  ok(browse.data.exact[0]?.username === 'alice', 'a member can find a friend by exact username');
  const code = alice.user.userCode;
  ok(/^[1-9]\d{8}$/.test(code) && code !== bob.user.userCode, 'every user has a 9-digit User ID');
  ok(conv.participants.every((p) => /^[1-9]\d{8}$/.test(p.userCode)), 'chat partners carry their User ID');
  const spaced = `${code.slice(0, 3)} ${code.slice(3, 6)} ${code.slice(6)}`;
  const byId = await gql(bob.accessToken, `{ exact: SearchUsers(query:"${code}") { username userCode email } spaced: SearchUsers(query:"ID: ${spaced}") { username } part: SearchUsers(query:"${code.slice(0, 8)}") { id } long: SearchUsers(query:"99999999999") { id } }`);
  ok(!byId.errors && byId.data.exact.length === 1 && byId.data.exact[0].username === 'alice' && byId.data.exact[0].email === null
    && byId.data.spaced[0]?.username === 'alice', 'a member can find a friend by User ID');
  ok(!byId.errors && byId.data.part.length === 0 && byId.data.long.length === 0, 'part of a User ID finds nobody');
  const adminById = await gql(alice.accessToken, `{ SearchUsers(query:"${bob.user.userCode}") { username } AdminUsers(search:"${bob.user.userCode}") { username userCode } }`);
  ok(adminById.data?.SearchUsers[0]?.username === 'bob' && adminById.data.AdminUsers.length === 1 && adminById.data.AdminUsers[0].userCode === bob.user.userCode,
    'an admin can search by User ID');
  const u = `tmp${Date.now().toString(36)}`;
  const tmp = (await post('/api/auth/register', { username: u, email: `${u}@example.com`, password: 'Password123!', displayName: 'Temp User' })).json.data;
  const stranger = await gql(bob.accessToken, 'query($i:ID!){ GetUserProfile(userId:$i){ id } }', { i: tmp.user.id });
  ok(!!stranger.errors, "a member CANNOT open a stranger's profile by id");
  const adminOps = {
    AdminStats: '{ AdminStats { totalUsers } }',
    AdminUsers: '{ AdminUsers { id } }',
    AdminConversations: '{ AdminConversations { id } }',
    AdminMessages: `{ AdminMessages(conversationId:"${conv.id}") { id } }`,
    AdminCalls: '{ AdminCalls { id } }',
    AdminSetUserBlocked: `mutation{ AdminSetUserBlocked(userId:"${tmp.user.id}", blocked:true) { id } }`,
    AdminDeleteUser: `mutation{ AdminDeleteUser(userId:"${tmp.user.id}") }`,
    AdminDeleteMessage: `mutation{ AdminDeleteMessage(messageId:"${conv.id}") }`,
    AdminUserDetails: `{ AdminUserDetails(userId:"${tmp.user.id}") { chatCount } }`,
    AdminLog: '{ AdminLog { id } }',
    AdminSignOutUser: `mutation{ AdminSignOutUser(userId:"${tmp.user.id}") }`,
    AdminSetPassword: `mutation{ AdminSetPassword(userId:"${tmp.user.id}", password:"Hacked123!") }`,
    AdminDeleteConversation: `mutation{ AdminDeleteConversation(conversationId:"${conv.id}") }`,
  };
  for (const [name, op] of Object.entries(adminOps)) {
    const r = await gql(bob.accessToken, op);
    ok(!r.data?.[name] && r.errors?.[0]?.extensions?.code === 'FORBIDDEN', `a member CANNOT use ${name}`);
  }
  const claim = await post('/api/auth/register', { username: `${u}x`, email: 'ALICE@example.com', password: 'Password123!', displayName: 'Fake' });
  ok(claim.status === 400, 'an admin email cannot be registered again');

  const dash = await gql(alice.accessToken, `query($s:String,$u:ID){ AdminStats { totalUsers totalMessages } AdminUsers(search:$s) { id email blocked isAdmin messageCount } AdminConversations(userId:$u) { id } AdminCalls { id } }`, { s: `${u}@example`, u: bob.user.id });
  ok(!dash.errors && dash.data.AdminStats.totalUsers >= 4 && dash.data.AdminUsers[0]?.id === tmp.user.id && dash.data.AdminUsers[0].email === `${u}@example.com`, 'admin sees statistics and finds users by email');
  ok(dash.data?.AdminConversations.some((c) => c.id === conv.id), "admin sees a user's chats");

  // A chat the admin is not part of
  const bc0 = await gql(bob.accessToken, 'mutation($p:ID!){ CreateConversation(participantId:$p){ id } }', { p: tmp.user.id });
  const cid0 = bc0.data.CreateConversation.id;
  const bm0 = await gql(bob.accessToken, 'mutation($c:ID!){ SendMessage(conversationId:$c, content:"private hello"){ id } }', { c: cid0 });
  const mid0 = bm0.data.SendMessage.id;
  const adminRead = await gql(alice.accessToken, 'query($c:ID!){ AdminMessages(conversationId:$c){ id content } }', { c: cid0 });
  ok(adminRead.data?.AdminMessages[0]?.content === 'private hello', 'admin can read any chat');
  const adminDel = await gql(alice.accessToken, 'mutation($m:ID!){ AdminDeleteMessage(messageId:$m) }', { m: mid0 });
  const afterDel = await gql(tmp.accessToken, 'query($c:ID!){ GetMessages(conversationId:$c){ id } GetConversations { unreadCounts { userId count } } }', { c: cid0 });
  ok(adminDel.data?.AdminDeleteMessage && afterDel.data.GetMessages.length === 0 && afterDel.data.GetConversations[0].unreadCounts.every((x) => x.count === 0), 'admin can remove a message for everyone');

  const block = 'mutation($i:ID!,$b:Boolean!){ AdminSetUserBlocked(userId:$i, blocked:$b){ blocked } }';
  const st = await connect(tmp.accessToken);
  const kicked = waitFor(st, 'disconnect');
  const blocked = await gql(alice.accessToken, block, { i: tmp.user.id, b: true });
  ok(blocked.data?.AdminSetUserBlocked.blocked && !!(await kicked), 'blocking disconnects the user');
  const blockedCall = await gql(tmp.accessToken, '{ GetConversations { id } }');
  const blockedLogin = await post('/api/auth/login', { email: `${u}@example.com`, password: 'Password123!' });
  const blockedRefresh = await post('/api/auth/refresh-token', { refreshToken: tmp.refreshToken });
  ok(!!blockedCall.errors && blockedLogin.status === 401 && /blocked/.test(blockedLogin.json.message) && blockedRefresh.status === 401, 'a blocked user is signed out and cannot sign in');
  await gql(alice.accessToken, block, { i: tmp.user.id, b: false });
  ok(!!(await login(`${u}@example.com`))?.accessToken, 'an unblocked user can sign in again');
  const self = await gql(alice.accessToken, block, { i: alice.user.id, b: true });
  ok(!!self.errors, 'an admin account cannot be blocked');

  // Details, filters, sign-out, new password and deleting a chat
  const det = await gql(alice.accessToken, `query($i:ID!,$s:String){ AdminUserDetails(userId:$i){ user { email statusMessage } chatCount callCount photoCount deviceCount lastSignIn blockedAt }
    fresh: AdminUsers(search:$s, filter:new){ id } blocked: AdminUsers(search:$s, filter:blocked){ id } online: AdminUsers(search:$s, filter:online){ id } AdminCalls(userId:$i){ id } }`, { i: tmp.user.id, s: `${u}@example` });
  ok(!det.errors && det.data.AdminUserDetails.user.email === `${u}@example.com` && det.data.AdminUserDetails.chatCount === 1 && det.data.AdminUserDetails.deviceCount === 1 && !!det.data.AdminUserDetails.lastSignIn && det.data.AdminCalls.length === 0, 'admin sees the details of a user');
  ok(det.data?.fresh.length === 1 && det.data.blocked.length === 0 && det.data.online.length === 0, 'admin can filter users');
  const before = await login(`${u}@example.com`);
  const out = await gql(alice.accessToken, 'mutation($i:ID!){ AdminSignOutUser(userId:$i) }', { i: tmp.user.id });
  ok(out.data?.AdminSignOutUser && (await post('/api/auth/refresh-token', { refreshToken: before.refreshToken })).status === 401, 'admin can sign a user out everywhere');
  const setPw = 'mutation($i:ID!,$p:String!){ AdminSetPassword(userId:$i, password:$p) }';
  ok(!!(await gql(alice.accessToken, setPw, { i: tmp.user.id, p: '123' })).errors, 'a too short new password is refused');
  const pw = await gql(alice.accessToken, setPw, { i: tmp.user.id, p: 'Changed456!' });
  const newLogin = await post('/api/auth/login', { email: `${u}@example.com`, password: 'Changed456!' });
  ok(pw.data?.AdminSetPassword && !(await login(`${u}@example.com`)) && newLogin.status === 200, 'admin can set a new password');
  ok(!!(await gql(alice.accessToken, setPw, { i: alice.user.id, p: 'Changed456!' })).errors, "an admin's password cannot be changed this way");
  const c2 = await gql(newLogin.json.data.accessToken, 'mutation($p:ID!){ CreateConversation(participantId:$p){ id } }', { p: charlie.user.id });
  const cid2 = c2.data.CreateConversation.id;
  const adminDelChat = await gql(alice.accessToken, 'mutation($c:ID!){ AdminDeleteConversation(conversationId:$c) }', { c: cid2 });
  const charlieList = await gql(charlie.accessToken, '{ GetConversations { id } }');
  ok(adminDelChat.data?.AdminDeleteConversation && !charlieList.data.GetConversations.some((c) => c.id === cid2), 'admin can delete a chat for everyone');
  const log = await gql(alice.accessToken, '{ AdminLog { action targetId targetName adminName createdAt } }');
  ok(log.data?.AdminLog[0].action === 'delete_chat' && log.data.AdminLog.some((l) => l.action === 'set_password' && l.targetName) && !JSON.stringify(log).includes('Changed456'), 'admin actions are logged, without passwords');

  const wiped = await gql(alice.accessToken, 'mutation($i:ID!){ AdminDeleteUser(userId:$i) }', { i: tmp.user.id });
  const gone = await login(`${u}@example.com`);
  const bobList = await gql(bob.accessToken, '{ GetConversations { id } }');
  ok(wiped.data?.AdminDeleteUser && !gone && !bobList.data.GetConversations.some((c) => c.id === cid0), 'admin can delete an account with its chats');

  // ---- Admin web dashboard ----
  const page = await fetch(`${BASE}/admin/users/`);
  const html = await page.text();
  const csp = page.headers.get('content-security-policy') || '';
  ok(page.status === 200 && html.includes('ConnectPulse Admin') && /frame-ancestors 'none'/.test(csp) && !/script-src[^;]*unsafe/.test(csp), 'the admin web dashboard is served with a strict security policy');
  const asset = html.match(/src="(\/admin\/_next\/static\/[^"]+\.js)"/)?.[1];
  ok(!!asset && (await fetch(BASE + asset)).status === 200, "the dashboard's scripts load");
  ok((await fetch(`${BASE}/admin/..%2f..%2fpackage.json`)).status !== 200 && (await fetch(`${BASE}/admin/nope`)).status === 404, 'nothing else is served from /admin');

  // ---- Sockets ----
  const sa = await connect(alice.accessToken);
  const sb = await connect(bob.accessToken);
  const sc = await connect(charlie.accessToken);

  const joinAck = await new Promise((r) => sc.emit('conversation:join', conv.id, r));
  ok(joinAck === false, 'charlie CANNOT join alice/bob conversation room');

  // bob gets messages via his user room, without joining the conversation room
  const bobGotMsg = waitFor(sb, 'message:new');
  const charlieGotMsg = waitFor(sc, 'message:new', 1500);
  const sent = await gql(alice.accessToken, 'mutation($c:ID!){ SendMessage(conversationId:$c, content:"hi bob"){ id } }', { c: conv.id });
  const m = await bobGotMsg;
  ok(m && m.id === sent.data.SendMessage.id && m.sender?.id, 'bob receives message:new with string ids');
  ok(!(await charlieGotMsg), 'charlie does not receive the message');

  // Unread + mark read
  let bc = await gql(bob.accessToken, '{ GetConversations { id unreadCounts { userId count } } }');
  const bobId = bob.user.id;
  const bobConv = (list) => list.find((c) => c.id === conv.id);
  const unread = bobConv(bc.data.GetConversations).unreadCounts.find((u) => u.userId === bobId).count;
  ok(unread === 1, 'bob has 1 unread');
  const aliceRead = waitFor(sa, 'conversation:read');
  await gql(bob.accessToken, 'mutation($c:ID!){ MarkConversationAsRead(conversationId:$c){ id } }', { c: conv.id });
  bc = await gql(bob.accessToken, '{ GetConversations { id unreadCounts { userId count } } }');
  ok(bobConv(bc.data.GetConversations).unreadCounts.find((u) => u.userId === bobId).count === 0, 'MarkConversationAsRead resets unread');
  ok(!!(await aliceRead), 'alice is notified of the read receipt');

  // Typing reaches bob's user room without a room join; charlie's fake conversation id is ignored
  const typing = waitFor(sb, 'typing:started');
  sa.emit('typing:start', { conversationId: conv.id });
  const t = await typing;
  ok(t && t.username === 'Alice Johnson', 'typing indicator relayed with server-side name');

  // Delete repoints lastMessage
  const delEvt = waitFor(sb, 'message:deleted');
  await gql(alice.accessToken, 'mutation($m:ID!){ DeleteMessage(messageId:$m) }', { m: sent.data.SendMessage.id });
  ok(!!(await delEvt), 'message:deleted broadcast');
  const after = await gql(alice.accessToken, '{ GetConversations { id lastMessage { id content } } }');
  ok(bobConv(after.data.GetConversations).lastMessage?.id !== sent.data.SendMessage.id, 'lastMessage repointed after delete');

  // ---- Photos ----
  // 1x1 PNG
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  const uploadPhoto = async (token, conversationId, bytes, name = 'photo.png', type = 'image/png') => {
    const form = new FormData();
    form.append('conversationId', conversationId);
    form.append('photo', new Blob([bytes], { type }), name);
    const res = await fetch(BASE + '/api/media', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  const bobGotPhoto = waitFor(sb, 'message:new', 4000, (m) => m.type === 'image');
  const up = await uploadPhoto(alice.accessToken, conv.id, png);
  const photoMsg = up.json?.data?.message;
  ok(up.status === 201 && photoMsg?.type === 'image' && /^\/api\/media\/[0-9a-f-]{36}$/.test(photoMsg.content), 'photo upload creates an image message');
  const photoEvt = await bobGotPhoto;
  ok(photoEvt && photoEvt.id === photoMsg?.id, 'bob receives the photo message in real time');
  const dl = await fetch(BASE + photoMsg.content, { headers: { Authorization: `Bearer ${bob.accessToken}` } });
  const dlBytes = Buffer.from(await dl.arrayBuffer());
  ok(dl.status === 200 && dl.headers.get('content-type') === 'image/png' && dlBytes.equals(png), 'bob can download the photo');
  const spyDl = await fetch(BASE + photoMsg.content, { headers: { Authorization: `Bearer ${charlie.accessToken}` } });
  ok(spyDl.status === 404, 'charlie CANNOT download a photo from a chat he is not in');
  const anonDl = await fetch(BASE + photoMsg.content);
  ok(anonDl.status === 401, 'photo download requires login');
  const fake = await uploadPhoto(alice.accessToken, conv.id, Buffer.from('<svg onload=alert(1)>hi</svg>'), 'x.png', 'image/png');
  ok(fake.status === 400, 'non-image file disguised as .png is rejected');
  const charlieUp = await uploadPhoto(charlie.accessToken, conv.id, png);
  ok(charlieUp.status === 404, 'charlie CANNOT post a photo into alice/bob chat');
  const forged = await gql(alice.accessToken, 'mutation($c:ID!){ SendMessage(conversationId:$c, content:"https://evil.example/x.png", type:image){ id } }', { c: conv.id });
  ok(!!forged.errors, 'image messages cannot be forged through GraphQL');
  await gql(alice.accessToken, 'mutation($m:ID!){ DeleteMessage(messageId:$m) }', { m: photoMsg.id });
  const goneDl = await fetch(BASE + photoMsg.content, { headers: { Authorization: `Bearer ${bob.accessToken}` } });
  ok(goneDl.status === 404, 'deleting the message deletes the photo');

  // ---- Delete for me / delete chat ----
  const contents = async (token) =>
    (await gql(token, 'query($c:ID!){ GetMessages(conversationId:$c, limit:100){ id content } }', { c: conv.id })).data.GetMessages.map((m) => m.content);
  const listOf = async (token) =>
    (await gql(token, '{ GetConversations { id lastMessage { content } unreadCounts { userId count } } }')).data.GetConversations.find((c) => c.id === conv.id);
  const say = async (token, content) =>
    (await gql(token, 'mutation($c:ID!,$t:String!){ SendMessage(conversationId:$c, content:$t){ id } }', { c: conv.id, t: content })).data.SendMessage.id;
  const HIDE = 'mutation($m:ID!){ DeleteMessage(messageId:$m, forEveryone:false) }';
  const DEL_CHAT = 'mutation($c:ID!){ DeleteConversation(conversationId:$c) }';

  const keep = 'keep-' + Date.now();
  const hide = 'hide-' + Date.now();
  await say(alice.accessToken, keep);
  const hideId = await say(alice.accessToken, hide);
  const aliceSeesHide = waitFor(sa, 'message:deleted', 1200, (d) => d.messageId === hideId);
  const hid = await gql(bob.accessToken, HIDE, { m: hideId });
  ok(hid.data?.DeleteMessage === true, 'bob can delete a received message for himself');
  ok(!(await aliceSeesHide), 'alice is not told about it');
  ok(!(await contents(bob.accessToken)).includes(hide) && (await contents(alice.accessToken)).includes(hide), 'the message is gone for bob only');
  const bobView = await listOf(bob.accessToken);
  ok(bobView.lastMessage?.content === keep && bobView.unreadCounts.find((u) => u.userId === bobId).count === 1, 'chat preview and unread count skip the deleted message');
  ok(!!(await gql(bob.accessToken, 'mutation($m:ID!){ DeleteMessage(messageId:$m) }', { m: hideId })).errors, "bob CANNOT delete alice's message for everyone");
  ok(!!(await gql(charlie.accessToken, HIDE, { m: hideId })).errors, 'charlie CANNOT touch messages in a chat he is not in');
  ok(!!(await gql(charlie.accessToken, DEL_CHAT, { c: conv.id })).errors, 'charlie CANNOT delete alice/bob chat');

  const chatDeleted = waitFor(sb, 'conversation:deleted');
  const delChat = await gql(bob.accessToken, DEL_CHAT, { c: conv.id });
  ok(delChat.data?.DeleteConversation === true && !!(await chatDeleted), 'bob deletes the chat');
  ok(!(await listOf(bob.accessToken)) && (await contents(bob.accessToken)).length === 0, 'the chat is gone from bob list, with no messages');
  ok((await contents(alice.accessToken)).includes(keep), 'alice keeps her copy');

  const ghost = waitFor(sb, 'conversation:created', 1200);
  await gql(alice.accessToken, 'mutation($p:ID!){ CreateConversation(participantId:$p){ id } }', { p: bobId });
  ok(!(await ghost) && !(await listOf(bob.accessToken)), 'alice opening the chat does not bring it back for bob');
  const again = 'again-' + Date.now();
  await say(alice.accessToken, again);
  const back = await contents(bob.accessToken);
  ok(!!(await listOf(bob.accessToken)) && back.length === 1 && back[0] === again, 'a new message brings the chat back without old messages');

  await gql(bob.accessToken, DEL_CHAT, { c: conv.id });
  await gql(alice.accessToken, DEL_CHAT, { c: conv.id });
  const reopened = await gql(alice.accessToken, 'mutation($p:ID!){ CreateConversation(participantId:$p){ id lastMessage { id } } }', { p: bobId });
  ok(reopened.data?.CreateConversation?.id === conv.id && !reopened.data.CreateConversation.lastMessage && !!(await listOf(alice.accessToken)), 'alice can start the deleted chat again, empty');
  await say(alice.accessToken, 'hi again bob');

  // ---- Relay settings ----
  const iceAnon = await fetch(BASE + '/api/ice-servers');
  ok(iceAnon.status === 401, 'relay settings require login');
  const ice = await (await fetch(BASE + '/api/ice-servers', { headers: { Authorization: `Bearer ${alice.accessToken}` } })).json();
  ok(Array.isArray(ice.data?.iceServers) && ice.data.iceServers[0].urls[0].startsWith('stun:'), 'signed-in users get call servers');

  // ---- Calls ----
  const offer = { type: 'offer', sdp: 'v=0\r\n' };
  const answer = { type: 'answer', sdp: 'v=0\r\n' };

  const incoming = waitFor(sb, 'call:incoming');
  const initiated = waitFor(sa, 'call:initiated');
  sa.emit('call:initiate', { receiverId: bobId, callType: 'video', conversationId: conv.id, offer });
  const init = await initiated;
  const inc = await incoming;
  ok(init?.callId && inc?.callId === init.callId && inc.offer?.sdp, 'call initiated, bob gets incoming with offer');

  // charlie cannot inject ICE into this call
  const bobIce = waitFor(sb, 'webrtc:ice-candidate', 1500);
  sc.emit('webrtc:ice-candidate', { callId: init.callId, candidate: { candidate: 'evil' } });
  ok(!(await bobIce), 'third party cannot send ICE candidates into a call');

  // busy: charlie calling bob while bob is ringing
  const busy = waitFor(sc, 'call:busy');
  sc.emit('call:initiate', { receiverId: bobId, callType: 'audio', offer });
  ok(!!(await busy), 'second caller gets busy');

  const accepted = waitFor(sa, 'call:accepted');
  sb.emit('call:accept', { callId: init.callId, answer });
  const acc = await accepted;
  ok(acc?.answer?.sdp, 'alice receives answer');

  const iceToBob = waitFor(sb, 'webrtc:ice-candidate');
  sa.emit('webrtc:ice-candidate', { callId: init.callId, candidate: { candidate: 'c1', sdpMid: '0', sdpMLineIndex: 0 } });
  ok(!!(await iceToBob), 'ICE relayed between call parties');

  await new Promise((r) => setTimeout(r, 1200));
  const endedB = waitFor(sb, 'call:ended');
  sa.emit('call:end', { callId: init.callId });
  const ended = await endedB;
  ok(ended?.status === 'completed' && ended.duration >= 1, `call completed with server-side duration (${ended?.duration}s)`);

  // Offline receiver
  sc.disconnect();
  await new Promise((r) => setTimeout(r, 300));
  const unavailable = waitFor(sa, 'call:unavailable');
  sa.emit('call:initiate', { receiverId: charlie.user.id, callType: 'audio', offer });
  ok(!!(await unavailable), 'calling an offline user reports unavailable');

  const hist = await gql(alice.accessToken, '{ GetCallHistory { status duration caller { username } } }');
  const statuses = hist.data.GetCallHistory.map((c) => c.status);
  ok(statuses.includes('completed') && statuses.includes('missed'), `call history statuses: ${statuses.join(', ')}`);

  // ---- Reactions ----
  const target = (await gql(alice.accessToken, `mutation{ SendMessage(conversationId:"${conv.id}", content:"react to me"){ id reactions { emoji } } }`)).data.SendMessage;
  ok(target.reactions.length === 0, 'a new message has no reactions');
  const REACT = 'mutation($m:ID!,$e:String){ ReactToMessage(messageId:$m, emoji:$e){ reactions { userId emoji } } }';
  const reactionEvt = waitFor(sa, 'message:reaction');
  await gql(bob.accessToken, REACT, { m: target.id, e: '❤️' });
  const evt = await reactionEvt;
  ok(evt?.messageId === target.id && evt.reactions[0]?.emoji === '❤️' && evt.reactions[0].userId === bobId, 'the sender sees a reaction live');
  const changed = await gql(bob.accessToken, REACT, { m: target.id, e: '👍🏽' });
  ok(changed.data?.ReactToMessage.reactions.length === 1 && changed.data.ReactToMessage.reactions[0].emoji === '👍🏽', 'a second emoji replaces the first');
  const listed = await gql(alice.accessToken, `{ GetMessages(conversationId:"${conv.id}"){ id reactions { emoji } } }`);
  ok(listed.data.GetMessages.find((m) => m.id === target.id)?.reactions[0]?.emoji === '👍🏽', 'reactions are stored');
  const badEmoji = await Promise.all(['hello', '❤️👍', '<b>', '1'].map((e) => gql(bob.accessToken, REACT, { m: target.id, e })));
  ok(badEmoji.every((r) => r.errors), 'only a single emoji is accepted');
  ok(!!(await gql(charlie.accessToken, REACT, { m: target.id, e: '😂' })).errors, 'a stranger CANNOT react');
  const undone = await gql(bob.accessToken, REACT, { m: target.id, e: null });
  ok(undone.data?.ReactToMessage.reactions.length === 0, 'a reaction can be removed');

  // ---- Phone-to-phone file transfer ----
  const ask = (s, event, payload) => new Promise((r) => s.emit(event, payload, r));
  const apkOffer = { conversationId: conv.id, name: '../My app.apk', size: 5000 };
  ok((await ask(sa, 'file:offer', { ...apkOffer, name: 'virus.exe' })).ok === false, 'only APK files can be offered');
  const sc2 = await connect(charlie.accessToken);
  ok((await ask(sc2, 'file:offer', apkOffer)).ok === false, 'a stranger CANNOT offer a file in a chat');
  const offered = waitFor(sb, 'file:incoming');
  const fileSent = await ask(sa, 'file:offer', apkOffer);
  const fileGot = await offered;
  ok(fileSent.ok && fileGot?.transferId === fileSent.transferId && fileGot.name === 'My app.apk' && fileGot.from.id === alice.user.id, 'the friend is asked to accept a file');
  const earlySignal = waitFor(sb, 'file:signal', 500);
  sa.emit('file:signal', { transferId: fileSent.transferId, data: { early: true } });
  ok((await earlySignal) === null, 'nothing is passed on before the friend accepts');
  ok((await ask(sc2, 'file:accept', { transferId: fileSent.transferId })) === false, 'a stranger CANNOT accept the file');
  const fileAccepted = waitFor(sa, 'file:accepted');
  ok((await ask(sb, 'file:accept', { transferId: fileSent.transferId })) === true && !!(await fileAccepted), 'accepting reaches the sender');
  const fileSignal = waitFor(sb, 'file:signal');
  sa.emit('file:signal', { transferId: fileSent.transferId, data: { sdp: 'x' } });
  ok((await fileSignal)?.data.sdp === 'x', 'the two phones can find each other');
  const fileClosed = waitFor(sb, 'file:closed');
  sa.emit('file:close', { transferId: fileSent.transferId, reason: 'done' });
  ok((await fileClosed)?.reason === 'done', 'the end of the transfer reaches both');
  sc2.disconnect();

  // Reject flow
  const inc2 = waitFor(sb, 'call:incoming');
  sa.emit('call:initiate', { receiverId: bobId, callType: 'audio', offer });
  const i2 = await inc2;
  const rejected = waitFor(sa, 'call:rejected');
  sb.emit('call:reject', { callId: i2.callId });
  ok(!!(await rejected), 'reject reaches caller');

  sa.disconnect();
  sb.disconnect();
  console.log(failures === 0 ? '\nALL PASSED' : `\n${failures} FAILED`);
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error('Smoke test crashed:', e);
  process.exit(1);
});
