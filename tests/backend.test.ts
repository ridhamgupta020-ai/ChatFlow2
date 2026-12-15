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

  it('persists validated chat wallpapers, supports custom photo uploads with magic-byte checks, and enforces owner access', async () => {
    const owner = await registerUser('wp_owner', 'wp_owner@example.com');
    const other = await registerUser('wp_other', 'wp_other@example.com');

    // Preset + dimming + pattern overlay
    const validPreset = await api<{ settings: { chatWallpaper: string } }>('/api/v1/settings', {
      method: 'PATCH',
      token: owner.token,
      body: JSON.stringify({ chatWallpaper: 'midnight_dune;dim=30;pat=topo' }),
    });
    expect(validPreset.status).toBe(200);
    expect(validPreset.data.settings.chatWallpaper).toBe('midnight_dune;dim=30;pat=topo');

    // Custom hex color normalized
    const validHex = await api<{ settings: { chatWallpaper: string } }>('/api/v1/settings', {
      method: 'PATCH',
      token: owner.token,
      body: JSON.stringify({ chatWallpaper: 'solid:#1e293b;dim=15' }),
    });
    expect(validHex.status).toBe(200);
    expect(validHex.data.settings.chatWallpaper).toBe('solid:#1E293B;dim=15');

    // Unsafe / CSS-injection values rejected
    const badWp = await api('/api/v1/settings', {
      method: 'PATCH',
      token: owner.token,
      body: JSON.stringify({ chatWallpaper: 'https://evil.example/bg.png' }),
    });
    expect(badWp.status).toBe(400);

    // Reject fake PNG upload
    const fakeForm = new FormData();
    fakeForm.append('wallpaper', new Blob([Buffer.from('not-really-a-png')], { type: 'image/png' }), 'fake.png');
    const fakeUploadRes = await fetch(`${baseUrl}/api/v1/users/me/wallpaper`, {
      method: 'POST',
      headers: {
        'X-Requested-With': 'ChatFlowTest',
        Authorization: `Bearer ${owner.token}`,
      },
      body: fakeForm,
    });
    expect(fakeUploadRes.status).toBe(400);

    // Accept valid PNG magic bytes
    const validPngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const realForm = new FormData();
    realForm.append('wallpaper', new Blob([validPngBytes], { type: 'image/png' }), 'bg.png');
    const realUploadRes = await fetch(`${baseUrl}/api/v1/users/me/wallpaper`, {
      method: 'POST',
      headers: {
        'X-Requested-With': 'ChatFlowTest',
        Authorization: `Bearer ${owner.token}`,
      },
      body: realForm,
    });
    expect(realUploadRes.status).toBe(200);
    const uploadedData = (await realUploadRes.json()) as { wallpaperUrl: string; chatWallpaper: string };
    expect(uploadedData.wallpaperUrl).toMatch(/^\/api\/v1\/wallpapers\/.+\.png$/);
    expect(uploadedData.chatWallpaper).toBe(`${uploadedData.wallpaperUrl};dim=25`);

    // Owner can fetch uploaded wallpaper; other user is forbidden
    const ownerFetch = await fetch(`${baseUrl}${uploadedData.wallpaperUrl}`, {
      headers: { Authorization: `Bearer ${owner.token}` },
    });
    expect(ownerFetch.status).toBe(200);

    const otherFetch = await fetch(`${baseUrl}${uploadedData.wallpaperUrl}`, {
      headers: { Authorization: `Bearer ${other.token}` },
    });
    expect(otherFetch.status).toBe(403);

    // Clean up test wallpaper file from disk
    const fsMod = await import('node:fs');
    const pathMod = await import('node:path');
    const fileName = pathMod.basename(uploadedData.wallpaperUrl);
    const savedPath = pathMod.resolve(process.cwd(), 'data', 'wallpapers', fileName);
    if (fsMod.existsSync(savedPath)) {
      fsMod.unlinkSync(savedPath);
    }
  });

  it('verifies two-account registration, user discovery privacy/self-exclusion, duplicate-chat prevention, live messaging, and search rate limiting', async () => {
    // 0. Unauthenticated user discovery is rejected
    const unauthSearch = await api('/api/v1/users/search?q=alice');
    expect(unauthSearch.status).toBe(401);

    // 1. Register two separate accounts + one blocked account and confirm single profile sync
    const alice = await registerUser('alice_flow_1', 'alice_flow@example.com');
    const bob = await registerUser('bob_flow_2', 'bob_flow@example.com');
    const blockedUser = await registerUser('charlie_block_3', 'charlie_block@example.com');

    const { getDb } = await import('../server/db/database');
    const profileCount = getDb()
      .prepare('SELECT COUNT(*) AS c FROM user_profiles WHERE user_id = ?')
      .get(alice.userId) as { c: number };
    expect(profileCount.c).toBe(1);

    // 2. Partial, case-insensitive search by username (with @) and display name
    const byHandle = await api<{ users: Array<Record<string, unknown>> }>(
      '/api/v1/users/search?q=%40BOB_FL',
      { token: alice.token },
    );
    expect(byHandle.status).toBe(200);
    expect(byHandle.data.users).toHaveLength(1);
    expect(byHandle.data.users[0].username).toBe('bob_flow_2');
    // Never expose private credentials or email/phone/qrCodeToken
    expect(byHandle.data.users[0].email).toBeUndefined();
    expect(byHandle.data.users[0].phone).toBeUndefined();
    expect(byHandle.data.users[0].passwordHash).toBeUndefined();
    expect(byHandle.data.users[0].qrCodeToken).toBeUndefined();

    const byDisplayName = await api<{ users: Array<{ username: string }> }>(
      '/api/v1/users/search?q=display%20bob',
      { token: alice.token },
    );
    expect(byDisplayName.status).toBe(200);
    expect(byDisplayName.data.users.map((u) => u.username)).toEqual(['bob_flow_2']);

    // 3. Authenticated user is ALWAYS excluded from user discovery
    const searchOwn = await api<{ users: Array<{ id: string }> }>(
      '/api/v1/users/search?q=alice_flow_1',
      { token: alice.token },
    );
    expect(searchOwn.status).toBe(200);
    expect(searchOwn.data.users.some((u) => u.id === alice.userId)).toBe(false);

    // 4. Respects user privacy & blocked-user settings in both directions
    await api('/api/v1/settings', {
      method: 'PATCH',
      token: bob.token,
      body: JSON.stringify({
        aboutVisibility: 'nobody',
        onlineVisibility: 'nobody',
        profilePhotoVisibility: 'nobody',
      }),
    });
    const privacySearch = await api<{
      users: Array<{ about: string | null; avatarUrl: string | null; isOnline: boolean; lastSeenAt: string | null }>;
    }>('/api/v1/users/search?q=bob_flow_2', { token: alice.token });
    expect(privacySearch.status).toBe(200);
    expect(privacySearch.data.users[0].about).toBeNull();
    expect(privacySearch.data.users[0].avatarUrl).toBeNull();
    expect(privacySearch.data.users[0].isOnline).toBe(false);

    await api(`/api/v1/users/${blockedUser.userId}/block`, { method: 'POST', token: alice.token });
    const blockedByMeSearch = await api<{ users: Array<{ id: string }> }>(
      '/api/v1/users/search?q=charlie_block_3',
      { token: alice.token },
    );
    expect(blockedByMeSearch.data.users).toHaveLength(0);
    const blockedMeSearch = await api<{ users: Array<{ id: string }> }>(
      '/api/v1/users/search?q=alice_flow_1',
      { token: blockedUser.token },
    );
    expect(blockedMeSearch.data.users).toHaveLength(0);

    // 5. Open direct conversation and prevent duplicates even under concurrent requests
    const [convA, convB] = await Promise.all([
      api<{ conversation: { id: string; type: string } }>('/api/v1/conversations/direct', {
        method: 'POST',
        token: alice.token,
        body: JSON.stringify({ targetUserId: bob.userId }),
      }),
      api<{ conversation: { id: string; type: string } }>('/api/v1/conversations/direct', {
        method: 'POST',
        token: bob.token,
        body: JSON.stringify({ targetUserId: alice.userId }),
      }),
    ]);
    expect([200, 201]).toContain(convA.status);
    expect([200, 201]).toContain(convB.status);
    expect(convA.data.conversation.id).toBe(convB.data.conversation.id);
    const convId = convA.data.conversation.id;

    // 6. Real-time messaging and persistence across both accounts
    const wsAlice = new WebSocket(`${wsBaseUrl}/ws?token=${encodeURIComponent(alice.token)}`);
    const wsBob = new WebSocket(`${wsBaseUrl}/ws?token=${encodeURIComponent(bob.token)}`);
    await Promise.all([
      new Promise<void>((r) => wsAlice.once('open', () => r())),
      new Promise<void>((r) => wsBob.once('open', () => r())),
    ]);

    const bobReceives = new Promise<{ payload: { content: string } }>((resolve) => {
      wsBob.on('message', (raw) => {
        const evt = JSON.parse(raw.toString()) as { type: string; payload: { content: string; conversationId?: string } };
        if (evt.type === 'message.created' && evt.payload.conversationId === convId) {
          resolve(evt);
        }
      });
    });

    const sentMsg = await api<{ message: { id: string } }>('/api/v1/messages', {
      method: 'POST',
      token: alice.token,
      body: JSON.stringify({
        conversationId: convId,
        clientMessageId: crypto.randomUUID(),
        content: 'Hello Bob from Alice!',
      }),
    });
    expect(sentMsg.status).toBe(201);
    expect((await bobReceives).payload.content).toBe('Hello Bob from Alice!');

    const historyRes = await api<{ messages: Array<{ content: string }> }>(
      `/api/v1/conversations/${convId}/messages`,
      { token: bob.token },
    );
    expect(historyRes.status).toBe(200);
    expect(historyRes.data.messages.some((m) => m.content === 'Hello Bob from Alice!')).toBe(true);

    wsAlice.close();
    wsBob.close();

    // 7. Search rate limiting & stale Redis session eviction
    const { setRedisClientForTests, resetRedisClientForTests, redisKeys } = await import('../server/lib/redis');
    const { hashToken } = await import('../server/lib/crypto');
    const fakeStore = new Map<string, string>();
    setRedisClientForTests({
      ping: async () => 'PONG',
      get: async <T>(k: string) => (fakeStore.get(k) ?? null) as T | null,
      set: async (k: string, v: unknown) => {
        fakeStore.set(k, typeof v === 'string' ? v : JSON.stringify(v));
        return 'OK';
      },
      del: async (...keys: string[]) => {
        let n = 0;
        for (const k of keys) {
          if (fakeStore.delete(k)) n += 1;
        }
        return n;
      },
      sadd: async () => 1,
      srem: async () => 1,
      smembers: async <T extends unknown[]>() => [] as unknown as T,
      expire: async () => 1,
      evalsha: (async () => null) as unknown as import('../server/lib/redis').RedisLike['evalsha'],
    });

    try {
      const ghostToken = 'ghost-session-token-1234567890';
      const ghostHash = hashToken(ghostToken);
      fakeStore.set(
        redisKeys.session(ghostHash),
        JSON.stringify({
          id: 'nonexistent-user-id',
          username: 'ghost_user',
          email: null,
          phone: null,
          role: 'user',
          sessionId: 'nonexistent-session-id',
          deviceId: null,
        }),
      );

      const ghostRes = await api('/api/v1/conversations', { token: ghostToken });
      expect(ghostRes.status).toBe(401);
      expect(fakeStore.has(redisKeys.session(ghostHash))).toBe(false);

      // Search rate limiter headers emitted when enabled
      process.env.ENABLE_TEST_RATE_LIMIT = 'true';
      const rlRes = await fetch(`${baseUrl}/api/v1/users/search?q=bob`, {
        headers: { Authorization: `Bearer ${alice.token}` },
      });
      expect(rlRes.status).toBe(200);
      expect(rlRes.headers.get('X-RateLimit-Limit')).toBe('60');
    } finally {
      delete process.env.ENABLE_TEST_RATE_LIMIT;
      resetRedisClientForTests();
    }
  });

  it('emits same-origin-allow-popups COOP header and verifies signed Firebase ID tokens strictly', async () => {
    const healthRes = await fetch(`${baseUrl}/api/v1/health`);
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get('cross-origin-opener-policy')).toBe('same-origin-allow-popups');

    const { verifySignedJwtWithCert } = await import('../server/lib/firebaseToken');
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const certs = { 'test-kid-1': pubPem };

    const signJwt = (payload: Record<string, unknown>, kid = 'test-kid-1') => {
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url');
      const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
      const signer = crypto.createSign('RSA-SHA256');
      signer.update(`${header}.${body}`);
      signer.end();
      const sig = signer.sign(privateKey).toString('base64url');
      return `${header}.${body}.${sig}`;
    };

    const now = Math.floor(Date.now() / 1000);
    const validToken = signJwt({
      iss: 'https://securetoken.google.com/my-proj',
      aud: 'my-proj',
      sub: 'firebase-uid-123',
      email: 'alice@example.com',
      email_verified: true,
      name: 'Alice Google',
      iat: now - 30,
      auth_time: now - 30,
      exp: now + 3600,
    });

    const verified = verifySignedJwtWithCert(validToken, certs, 'my-proj', now);
    expect(verified).toEqual({
      sub: 'firebase-uid-123',
      email: 'alice@example.com',
      email_verified: true,
      name: 'Alice Google',
      picture: undefined,
    });

    // Reject expired, wrong audience, wrong issuer, or tampered signature
    const expiredToken = signJwt({
      iss: 'https://securetoken.google.com/my-proj',
      aud: 'my-proj',
      sub: 'firebase-uid-123',
      iat: now - 7200,
      exp: now - 10,
    });
    expect(verifySignedJwtWithCert(expiredToken, certs, 'my-proj', now)).toBeNull();
    expect(verifySignedJwtWithCert(validToken, certs, 'other-proj', now)).toBeNull();
    expect(verifySignedJwtWithCert(`${validToken}tamper`, certs, 'my-proj', now)).toBeNull();
  });

  it('completes full Supabase Google OAuth workflow: auto profile creation, duplicate prevention, username update, search, chat, WS messaging, logout, and security checks', async () => {
    const { setSupabaseVerifierForTests } = await import('../server/db/supabaseClient');
    const existingPeer = await registerUser('peer_existing', 'peer_existing@example.com');

    const supaTokens: Record<
      string,
      {
        id: string;
        email: string;
        email_confirmed_at: string;
        user_metadata: Record<string, unknown>;
      }
    > = {
      'supa-tok-google-1': {
        id: 'supa-uid-google-1',
        email: 'New.Google.User@gmail.com',
        email_confirmed_at: new Date().toISOString(),
        user_metadata: {
          full_name: 'Google Tester',
          avatar_url: 'https://lh3.googleusercontent.com/a/avatar-test',
          email_verified: true,
        },
      },
    };

    setSupabaseVerifierForTests(async (tok) => supaTokens[tok] ?? null);

    try {
      // 1. Reject invalid/missing Supabase tokens & untrusted redirect destinations
      const missingTok = await api('/api/v1/auth/supabase-exchange', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      expect(missingTok.status).toBe(400);

      const badRedirect = await api('/api/v1/auth/supabase-exchange', {
        method: 'POST',
        body: JSON.stringify({
          supabaseAccessToken: 'supa-tok-google-1',
          redirectTo: 'https://evil.example/steal',
        }),
      });
      expect(badRedirect.status).toBe(400);

      const invalidTok = await api('/api/v1/auth/supabase-exchange', {
        method: 'POST',
        body: JSON.stringify({ supabaseAccessToken: 'forged-token' }),
      });
      expect(invalidTok.status).toBe(401);

      // 2. Concurrent first-time Google OAuth exchanges create exactly ONE profile (duplicate prevention)
      const [ex1, ex2] = await Promise.all([
        api<{
          accessToken: string;
          isNewUser: boolean;
          user: { id: string; username: string; displayName: string; email: string; avatarUrl: string | null };
        }>('/api/v1/auth/supabase-exchange', {
          method: 'POST',
          body: JSON.stringify({
            supabaseAccessToken: 'supa-tok-google-1',
            redirectTo: '/auth/supabase-callback',
          }),
        }),
        api<{
          accessToken: string;
          user: { id: string; username: string; displayName: string; email: string; avatarUrl: string | null };
        }>('/api/v1/auth/supabase-exchange', {
          method: 'POST',
          body: JSON.stringify({
            supabaseAccessToken: 'supa-tok-google-1',
            redirectTo: '/auth/supabase-callback',
          }),
        }),
      ]);

      expect(ex1.status).toBe(200);
      expect(ex2.status).toBe(200);
      expect(ex1.data.user.id).toBe(ex2.data.user.id);
      expect(ex1.data.user.email).toBe('new.google.user@gmail.com');
      expect(ex1.data.user.displayName).toBe('Google Tester');
      expect(ex1.data.user.avatarUrl).toBe('https://lh3.googleusercontent.com/a/avatar-test');
      expect(ex1.data.user.username).toMatch(/^new_google_user_\d+$/);

      const googleToken = ex1.data.accessToken;
      const googleUserId = ex1.data.user.id;

      // 3. Session persistence (/api/v1/auth/me) and username customization
      const meRes = await api<{ user: { id: string } }>('/api/v1/auth/me', { token: googleToken });
      expect(meRes.status).toBe(200);
      expect(meRes.data.user.id).toBe(googleUserId);

      const customRes = await api<{ user: { username: string } }>('/api/v1/users/me/profile', {
        method: 'PATCH',
        token: googleToken,
        body: JSON.stringify({ username: 'google_custom_handle' }),
      });
      expect(customRes.status).toBe(200);
      expect(customRes.data.user.username).toBe('google_custom_handle');

      // 4. Existing peer discovers the newly registered Google user via partial case-insensitive search
      const searchRes = await api<{ users: Array<{ id: string; username: string }> }>(
        '/api/v1/users/search?q=GOOGLE_CUSTOM',
        { token: existingPeer.token },
      );
      expect(searchRes.status).toBe(200);
      expect(searchRes.data.users.some((u) => u.id === googleUserId)).toBe(true);

      // 5. Private conversation creation & deduplication
      const conv1 = await api<{ conversation: { id: string } }>('/api/v1/conversations/direct', {
        method: 'POST',
        token: googleToken,
        body: JSON.stringify({ targetUserId: existingPeer.userId }),
      });
      const conv2 = await api<{ conversation: { id: string } }>('/api/v1/conversations/direct', {
        method: 'POST',
        token: existingPeer.token,
        body: JSON.stringify({ targetUserId: googleUserId }),
      });
      expect([200, 201]).toContain(conv1.status);
      expect(conv1.data.conversation.id).toBe(conv2.data.conversation.id);
      const convId = conv1.data.conversation.id;

      // 6. Real-time messaging between Google user and existing user
      const wsPeer = new WebSocket(`${wsBaseUrl}/ws?token=${encodeURIComponent(existingPeer.token)}`);
      await new Promise<void>((r) => wsPeer.once('open', () => r()));

      const incomingMsg = new Promise<{ payload: { content: string } }>((resolve) => {
        wsPeer.on('message', (raw) => {
          const parsed = JSON.parse(raw.toString()) as { type: string; payload: { content: string } };
          if (parsed.type === 'message.created') {
            resolve(parsed);
          }
        });
      });

      const sendRes = await api('/api/v1/messages', {
        method: 'POST',
        token: googleToken,
        body: JSON.stringify({
          conversationId: convId,
          clientMessageId: crypto.randomUUID(),
          content: 'Live message from Supabase Google user!',
        }),
      });
      expect(sendRes.status).toBe(201);
      expect((await incomingMsg).payload.content).toBe('Live message from Supabase Google user!');
      wsPeer.close();

      // 7. Logout revokes session & prevents further authenticated requests
      const logoutRes = await api('/api/v1/auth/logout', { method: 'POST', token: googleToken });
      expect(logoutRes.status).toBe(200);

      const postLogoutMe = await api('/api/v1/auth/me', { token: googleToken });
      expect(postLogoutMe.status).toBe(401);
    } finally {
      setSupabaseVerifierForTests(null);
    }
  });
});
