import crypto from 'node:crypto';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createApp } from '../server';
import { resetDbForTests } from '../server/db/database';
import { setupWebSocketServer } from '../server/ws/hub';

let server: http.Server;
let baseUrl: string;
let wsBaseUrl: string;

interface RegisteredUser {
  token: string;
  userId: string;
  username: string;
}

async function api<T = Record<string, unknown>>(
  path: string,
  options: RequestInit & { token?: string } = {},
): Promise<{ status: number; data: T }> {
  const headers = new Headers(options.headers);
  headers.set('X-Requested-With', 'ChatFlowTest');
  if (options.token) {
    headers.set('Authorization', `Bearer ${options.token}`);
  }
  if (typeof options.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(`${baseUrl}${path}`, { ...options, headers });
  const text = await res.text();
  let data = {} as T;
  if (text) {
    try {
      data = JSON.parse(text) as T;
    } catch {
      // ignore non-json
    }
  }
  return { status: res.status, data };
}

async function registerUser(username: string, email: string): Promise<RegisteredUser> {
  const { status, data } = await api<{ accessToken: string; user: { id: string; username: string } }>(
    '/api/v1/auth/register',
    {
      method: 'POST',
      body: JSON.stringify({
        username,
        email,
        displayName: `Display ${username}`,
        password: 'StrongPassword123!',
      }),
    },
  );
  expect(status).toBe(201);
  return { token: data.accessToken, userId: data.user.id, username: data.user.username };
}

describe('ChatFlow Backend Integration & Security Suite', () => {
  beforeAll(async () => {
    process.env.CHATFLOW_DB_PATH = ':memory:';
    process.env.NODE_ENV = 'test';
    const app = createApp();
    server = http.createServer(app);
    setupWebSocketServer(server);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Invalid test server address');
    baseUrl = `http://127.0.0.1:${addr.port}`;
    wsBaseUrl = `ws://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    resetDbForTests();
  });

  it('rejects unauthenticated requests and invalid logins, and enforces 2FA & OTP', async () => {
    const unauth = await api('/api/v1/conversations');
    expect(unauth.status).toBe(401);

    const alice = await registerUser('alice_sec', 'alice_sec@example.com');

    // Duplicate username rejected
    const dup = await api('/api/v1/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        username: 'alice_sec',
        email: 'other@example.com',
        displayName: 'Dup',
        password: 'StrongPassword123!',
      }),
    });
    expect(dup.status).toBe(409);

    // Wrong password rejected
    const badLogin = await api('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify({ identifier: 'alice_sec', password: 'WrongPassword!' }),
    });
    expect(badLogin.status).toBe(401);

    // Enable 2FA PIN and verify login enforcement
    const enablePin = await api('/api/v1/auth/two-step/enable', {
      method: 'POST',
      token: alice.token,
      body: JSON.stringify({ pin: '482910' }),
    });
    expect(enablePin.status).toBe(200);

    const step1 = await api<{ requiresTwoStep?: boolean }>('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify({ identifier: 'alice_sec', password: 'StrongPassword123!' }),
    });
    expect(step1.status).toBe(200);
    expect(step1.data.requiresTwoStep).toBe(true);

    const wrongPin = await api('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify({ identifier: 'alice_sec', password: 'StrongPassword123!', twoStepPin: '000000' }),
    });
    expect(wrongPin.status).toBe(401);

    const goodPin = await api<{ accessToken: string }>('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify({ identifier: 'alice_sec', password: 'StrongPassword123!', twoStepPin: '482910' }),
    });
    expect(goodPin.status).toBe(200);
    expect(goodPin.data.accessToken).toBeTruthy();

    // Phone OTP flow
    const otpReq = await api<{ sent: boolean; previewCode?: string }>('/api/v1/auth/phone/request-otp', {
      method: 'POST',
      body: JSON.stringify({ phone: '+15550109988' }),
    });
    expect(otpReq.status).toBe(200);
    expect(otpReq.data.previewCode).toMatch(/^\d{6}$/);

    const otpVerify = await api<{ accessToken: string; user: { phone: string } }>(
      '/api/v1/auth/phone/verify-otp',
      {
        method: 'POST',
        body: JSON.stringify({ phone: '+15550109988', code: otpReq.data.previewCode }),
      },
    );
    expect(otpVerify.status).toBe(200);
    expect(otpVerify.data.user.phone).toBe('+15550109988');
  });

  it('prevents unauthorized conversation access, enforces blocks & privacy settings', async () => {
    const u1 = await registerUser('priv_one', 'priv1@example.com');
    const u2 = await registerUser('priv_two', 'priv2@example.com');
    const intruder = await registerUser('priv_three', 'priv3@example.com');

    // Privacy check: u2 sets lastSeenVisibility=nobody, profilePhotoVisibility=contacts
    await api('/api/v1/settings', {
      method: 'PATCH',
      token: u2.token,
      body: JSON.stringify({ lastSeenVisibility: 'nobody', profilePhotoVisibility: 'contacts' }),
    });

    const profileSeen = await api<{ user: { lastSeenAt: string | null } }>(`/api/v1/users/${u2.userId}`, {
      token: u1.token,
    });
    expect(profileSeen.status).toBe(200);
    expect(profileSeen.data.user.lastSeenAt).toBeNull();

    // Direct chat u1 <-> u2
    const convRes = await api<{ conversation: { id: string } }>('/api/v1/conversations/direct', {
      method: 'POST',
      token: u1.token,
      body: JSON.stringify({ targetUserId: u2.userId }),
    });
    expect(convRes.status).toBe(201);
    const convId = convRes.data.conversation.id;

    // Intruder cannot read or send into convId
    const intruderGet = await api(`/api/v1/conversations/${convId}/messages`, { token: intruder.token });
    expect(intruderGet.status).toBe(403);

    const intruderSend = await api('/api/v1/messages', {
      method: 'POST',
      token: intruder.token,
      body: JSON.stringify({ conversationId: convId, clientMessageId: crypto.randomUUID(), content: 'hi' }),
    });
    expect(intruderSend.status).toBe(403);

    // Block enforcement
    const blk = await api(`/api/v1/users/${u2.userId}/block`, { method: 'POST', token: u1.token });
    expect(blk.status).toBe(200);

    const blockedSend = await api('/api/v1/messages', {
      method: 'POST',
      token: u2.token,
      body: JSON.stringify({ conversationId: convId, clientMessageId: crypto.randomUUID(), content: 'blocked?' }),
    });
    expect(blockedSend.status).toBe(403);

    const blockedCall = await api('/api/v1/calls', {
      method: 'POST',
      token: u2.token,
      body: JSON.stringify({ targetUserId: u1.userId, callType: 'voice' }),
    });
    expect(blockedCall.status).toBe(403);
  });

  it('paginates >100 messages with cursor pagination without duplicates or 100-message cap', async () => {
    const sender = await registerUser('page_sender', 'ps@example.com');
    const receiver = await registerUser('page_recv', 'pr@example.com');

    const convRes = await api<{ conversation: { id: string } }>('/api/v1/conversations/direct', {
      method: 'POST',
      token: sender.token,
      body: JSON.stringify({ targetUserId: receiver.userId }),
    });
    const convId = convRes.data.conversation.id;

    const total = 135;
    const sentIds: string[] = [];
    for (let i = 1; i <= total; i++) {
      const m = await api<{ message: { id: string; seq: number; content: string } }>('/api/v1/messages', {
        method: 'POST',
        token: sender.token,
        body: JSON.stringify({
          conversationId: convId,
          clientMessageId: `msg-${i}-${crypto.randomUUID()}`,
          content: `Pagination message #${i}`,
        }),
      });
      expect(m.status).toBe(201);
      sentIds.push(m.data.message.id);
    }

    // Initial load: latest 50
    const p1 = await api<{ messages: Array<{ id: string; seq: number; content: string }>; hasMoreOlder: boolean }>(
      `/api/v1/conversations/${convId}/messages?limit=50`,
      { token: receiver.token },
    );
    expect(p1.status).toBe(200);
    expect(p1.data.messages).toHaveLength(50);
    expect(p1.data.hasMoreOlder).toBe(true);
    expect(p1.data.messages[0].content).toBe('Pagination message #86');
    expect(p1.data.messages[49].content).toBe('Pagination message #135');

    // Second page via beforeSeq
    const p2 = await api<{ messages: Array<{ id: string; seq: number; content: string }>; hasMoreOlder: boolean }>(
      `/api/v1/conversations/${convId}/messages?limit=50&beforeSeq=${p1.data.messages[0].seq}`,
      { token: receiver.token },
    );
    expect(p2.status).toBe(200);
    expect(p2.data.messages).toHaveLength(50);
    expect(p2.data.hasMoreOlder).toBe(true);
    expect(p2.data.messages[0].content).toBe('Pagination message #36');
    expect(p2.data.messages[49].content).toBe('Pagination message #85');

    // Third page: remaining 35
    const p3 = await api<{ messages: Array<{ id: string; seq: number; content: string }>; hasMoreOlder: boolean }>(
      `/api/v1/conversations/${convId}/messages?limit=50&beforeSeq=${p2.data.messages[0].seq}`,
      { token: receiver.token },
    );
    expect(p3.status).toBe(200);
    expect(p3.data.messages).toHaveLength(35);
    expect(p3.data.hasMoreOlder).toBe(false);
    expect(p3.data.messages[0].content).toBe('Pagination message #1');
    expect(p3.data.messages[34].content).toBe('Pagination message #35');

    // Verify zero duplicates across all 135 messages
    const allIds = [...p3.data.messages, ...p2.data.messages, ...p1.data.messages].map((m) => m.id);
    expect(new Set(allIds).size).toBe(135);

    // Jump around an early message (#20)
    const jump = await api<{ messages: Array<{ id: string; content: string }> }>(
      `/api/v1/conversations/${convId}/messages?aroundId=${sentIds[19]}&limit=20`,
      { token: receiver.token },
    );
    expect(jump.status).toBe(200);
    expect(jump.data.messages.some((m) => m.id === sentIds[19])).toBe(true);
  });

  it('deduplicates clientMessageId retries and handles edit, delete, reactions, polls, and receipts', async () => {
    const a = await registerUser('msg_alpha', 'ma@example.com');
    const b = await registerUser('msg_beta', 'mb@example.com');

    const convRes = await api<{ conversation: { id: string } }>('/api/v1/conversations/direct', {
      method: 'POST',
      token: a.token,
      body: JSON.stringify({ targetUserId: b.userId }),
    });
    const convId = convRes.data.conversation.id;
    const cid = crypto.randomUUID();

    const first = await api<{ message: { id: string; status: string }; deduplicated: boolean }>('/api/v1/messages', {
      method: 'POST',
      token: a.token,
      body: JSON.stringify({ conversationId: convId, clientMessageId: cid, content: 'Hello once' }),
    });
    expect(first.status).toBe(201);
    expect(first.data.deduplicated).toBe(false);

    const retry = await api<{ message: { id: string }; deduplicated: boolean }>('/api/v1/messages', {
      method: 'POST',
      token: a.token,
      body: JSON.stringify({ conversationId: convId, clientMessageId: cid, content: 'Hello once' }),
    });
    expect(retry.status).toBe(200);
    expect(retry.data.deduplicated).toBe(true);
    expect(retry.data.message.id).toBe(first.data.message.id);

    // Edit
    const edited = await api<{ message: { content: string; isEdited: boolean } }>(
      `/api/v1/messages/${first.data.message.id}`,
      {
        method: 'PATCH',
        token: a.token,
        body: JSON.stringify({ content: 'Hello edited' }),
      },
    );
    expect(edited.status).toBe(200);
    expect(edited.data.message.isEdited).toBe(true);
    expect(edited.data.message.content).toBe('Hello edited');

    // Delivery & Read receipts
    await api(`/api/v1/messages/${first.data.message.id}/delivered`, { method: 'POST', token: b.token });
    await api(`/api/v1/conversations/${convId}/read`, { method: 'POST', token: b.token, body: JSON.stringify({}) });

    const checkRead = await api<{ messages: Array<{ id: string; status: string }> }>(
      `/api/v1/conversations/${convId}/messages`,
      { token: a.token },
    );
    expect(checkRead.data.messages.find((m) => m.id === first.data.message.id)?.status).toBe('read');

    // Reactions
    const reactRes = await api<{ message: { reactions: Array<{ emoji: string; count: number }> } }>(
      `/api/v1/messages/${first.data.message.id}/reactions`,
      { method: 'POST', token: b.token, body: JSON.stringify({ emoji: '🔥' }) },
    );
    expect(reactRes.status).toBe(200);
    expect(reactRes.data.message.reactions[0].emoji).toBe('🔥');

    // Poll voting
    const pollMsg = await api<{ message: { id: string } }>('/api/v1/messages', {
      method: 'POST',
      token: a.token,
      body: JSON.stringify({
        conversationId: convId,
        clientMessageId: crypto.randomUUID(),
        type: 'poll',
        content: 'Lunch spot?',
        metadata: {
          question: 'Lunch spot?',
          allowMultiple: false,
          options: [
            { id: 'opt1', text: 'Tacos', votes: [] },
            { id: 'opt2', text: 'Ramen', votes: [] },
          ],
        },
      }),
    });
    expect(pollMsg.status).toBe(201);

    const voted = await api<{ message: { metadata: { options: Array<{ id: string; votes: string[] }> } } }>(
      `/api/v1/messages/${pollMsg.data.message.id}/poll-vote`,
      { method: 'POST', token: b.token, body: JSON.stringify({ optionId: 'opt2' }) },
    );
    expect(voted.status).toBe(200);
    expect(voted.data.message.metadata.options[1].votes).toContain(b.userId);

    // Delete for everyone
    const delAll = await api(`/api/v1/messages/${first.data.message.id}?scope=everyone`, {
      method: 'DELETE',
      token: a.token,
    });
    expect(delAll.status).toBe(200);
  });

  it('enforces group permissions, invite revocation, and ownership transfer', async () => {
    const owner = await registerUser('grp_owner', 'go@example.com');
    const member = await registerUser('grp_mem', 'gm@example.com');
    const joiner = await registerUser('grp_join', 'gj@example.com');

    const grp = await api<{ conversation: { id: string } }>('/api/v1/groups', {
      method: 'POST',
      token: owner.token,
      body: JSON.stringify({
        name: 'Engineering Core',
        memberIds: [member.userId],
        announcementsOnly: true,
      }),
    });
    expect(grp.status).toBe(201);
    const grpId = grp.data.conversation.id;

    // Announcements-only blocks normal member from sending
    const memSend = await api('/api/v1/messages', {
      method: 'POST',
      token: member.token,
      body: JSON.stringify({ conversationId: grpId, clientMessageId: crypto.randomUUID(), content: 'not allowed' }),
    });
    expect(memSend.status).toBe(403);

    // Member cannot create invite
    const memInvite = await api(`/api/v1/groups/${grpId}/invites`, { method: 'POST', token: member.token });
    expect(memInvite.status).toBe(403);

    // Owner creates and revokes invite
    const inv1 = await api<{ id: string; inviteCode: string }>(`/api/v1/groups/${grpId}/invites`, {
      method: 'POST',
      token: owner.token,
    });
    expect(inv1.status).toBe(201);
    await api(`/api/v1/groups/${grpId}/invites/${inv1.data.id}/revoke`, { method: 'POST', token: owner.token });

    const joinRevoked = await api(`/api/v1/groups/join/${inv1.data.inviteCode}`, {
      method: 'POST',
      token: joiner.token,
    });
    expect(joinRevoked.status).toBe(404);

    // Owner transfers ownership to member
    const transfer = await api(`/api/v1/groups/${grpId}/transfer-ownership`, {
      method: 'POST',
      token: owner.token,
      body: JSON.stringify({ newOwnerId: member.userId }),
    });
    expect(transfer.status).toBe(200);

    // New owner can now send in announcements-only group
    const newOwnerSend = await api('/api/v1/messages', {
      method: 'POST',
      token: member.token,
      body: JSON.stringify({ conversationId: grpId, clientMessageId: crypto.randomUUID(), content: 'I am owner' }),
    });
    expect(newOwnerSend.status).toBe(201);
  });

  it('validates uploaded file magic bytes, rejects SVG/spoofed files, and protects attachment downloads', async () => {
    const sender = await registerUser('up_sender', 'ups@example.com');
    const peer = await registerUser('up_peer', 'upp@example.com');
    const outsider = await registerUser('up_out', 'upo@example.com');

    const convRes = await api<{ conversation: { id: string } }>('/api/v1/conversations/direct', {
      method: 'POST',
      token: sender.token,
      body: JSON.stringify({ targetUserId: peer.userId }),
    });
    const convId = convRes.data.conversation.id;

    // 1. Reject raw SVG
    const svgForm = new FormData();
    svgForm.append('file', new Blob(['<svg><script>alert(1)</script></svg>'], { type: 'image/svg+xml' }), 'xss.svg');
    const svgRes = await fetch(`${baseUrl}/api/v1/attachments/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sender.token}`, 'X-Requested-With': 'ChatFlowTest' },
      body: svgForm,
    });
    expect(svgRes.status).toBe(400);

    // 2. Reject spoofed PNG (invalid magic bytes)
    const spoofForm = new FormData();
    spoofForm.append('file', new Blob(['NOT_A_PNG_FILE'], { type: 'image/png' }), 'fake.png');
    const spoofRes = await fetch(`${baseUrl}/api/v1/attachments/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sender.token}`, 'X-Requested-With': 'ChatFlowTest' },
      body: spoofForm,
    });
    expect(spoofRes.status).toBe(400);

    // 3. Accept genuine PNG header
    const validPngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const validForm = new FormData();
    validForm.append('conversationId', convId);
    validForm.append('file', new Blob([validPngBytes], { type: 'image/png' }), 'pixel.png');
    const validRes = await fetch(`${baseUrl}/api/v1/attachments/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sender.token}`, 'X-Requested-With': 'ChatFlowTest' },
      body: validForm,
    });
    expect(validRes.status).toBe(201);
    const uploaded = (await validRes.json()) as { attachment: { id: string; url: string } };

    // Attach to message
    const msgRes = await api('/api/v1/messages/with-attachments', {
      method: 'POST',
      token: sender.token,
      body: JSON.stringify({
        conversationId: convId,
        clientMessageId: crypto.randomUUID(),
        type: 'image',
        content: 'Valid PNG',
        attachmentIds: [uploaded.attachment.id],
      }),
    });
    expect(msgRes.status).toBe(201);

    // Peer can download, outsider gets 403
    const peerDownload = await fetch(`${baseUrl}${uploaded.attachment.url}`, {
      headers: { Authorization: `Bearer ${peer.token}` },
    });
    expect(peerDownload.status).toBe(200);

    const outsiderDownload = await fetch(`${baseUrl}${uploaded.attachment.url}`, {
      headers: { Authorization: `Bearer ${outsider.token}` },
    });
    expect(outsiderDownload.status).toBe(403);
  });

  it('rejects unauthenticated WebSockets and relays live messages & WebRTC call signals', async () => {
    // Reject unauthenticated WS upgrade
    await expect(
      new Promise<void>((resolve, reject) => {
        const badWs = new WebSocket(`${wsBaseUrl}/ws`);
        badWs.on('unexpected-response', (_req, res) => {
          expect(res.statusCode).toBe(401);
          resolve();
        });
        badWs.on('open', () => reject(new Error('Should not open without auth')));
      }),
    ).resolves.toBeUndefined();

    const u1 = await registerUser('ws_alice', 'wsa@example.com');
    const u2 = await registerUser('ws_bob', 'wsb@example.com');

    const convRes = await api<{ conversation: { id: string } }>('/api/v1/conversations/direct', {
      method: 'POST',
      token: u1.token,
      body: JSON.stringify({ targetUserId: u2.userId }),
    });
    const convId = convRes.data.conversation.id;

    const ws1 = new WebSocket(`${wsBaseUrl}/ws?token=${encodeURIComponent(u1.token)}`);
    const ws2 = new WebSocket(`${wsBaseUrl}/ws?token=${encodeURIComponent(u2.token)}`);

    await Promise.all([
      new Promise<void>((r) => ws1.once('open', () => r())),
      new Promise<void>((r) => ws2.once('open', () => r())),
    ]);

    const msgPromise = new Promise<{ type: string; payload: { content: string } }>((resolve) => {
      ws2.on('message', (raw) => {
        const evt = JSON.parse(raw.toString()) as { type: string; payload: { content: string } };
        if (evt.type === 'message.created') resolve(evt);
      });
    });

    await api('/api/v1/messages', {
      method: 'POST',
      token: u1.token,
      body: JSON.stringify({
        conversationId: convId,
        clientMessageId: crypto.randomUUID(),
        content: 'Live WS ping',
      }),
    });

    const received = await msgPromise;
    expect(received.payload.content).toBe('Live WS ping');

    // WebRTC call signal relay
    const signalPromise = new Promise<{ type: string; payload: { signalType: string } }>((resolve) => {
      ws2.on('message', (raw) => {
        const evt = JSON.parse(raw.toString()) as { type: string; payload: { signalType: string } };
        if (evt.type === 'call.signal') resolve(evt);
      });
    });

    ws1.send(
      JSON.stringify({
        v: 1,
        type: 'call.signal',
        payload: {
          callId: 'call-123',
          targetUserId: u2.userId,
          signalType: 'offer',
          data: { sdp: 'fake-sdp' },
        },
      }),
    );

    const relayedSignal = await signalPromise;
    expect(relayedSignal.payload.signalType).toBe('offer');

    ws1.close();
    ws2.close();
  });
});
