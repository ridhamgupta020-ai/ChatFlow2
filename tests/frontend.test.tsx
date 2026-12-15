// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthScreen } from '../src/components/AuthScreen';
import { useChatStore } from '../src/store/useChatStore';
import type { MessageItem } from '../src/types/chatflow';

afterEach(() => {
  cleanup();
  useChatStore.getState().resetOnLogout();
});

describe('ChatFlow Frontend Auth & Store', () => {
  it('renders ChatFlow Google-only sign-in and optional QR device link toggle', () => {
    render(<AuthScreen />);

    expect(screen.getByText('ChatFlow')).toBeInTheDocument();
    expect(screen.getByText('Connect. Communicate. Stay Close.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /continue with google/i })).toBeInTheDocument();

    expect(screen.queryByPlaceholderText(/enter your password/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /link a signed-in device with qr/i }));
    expect(screen.getByRole('button', { name: /back to google sign-in/i })).toBeInTheDocument();
  });

  it('reconciles optimistic messages by clientMessageId without duplicates and clears state on logout', () => {
    const store = useChatStore.getState();
    const cid = 'client-uuid-999';
    const optimistic: MessageItem = {
      id: cid,
      seq: 0,
      conversationId: 'conv-1',
      senderId: 'u1',
      clientMessageId: cid,
      type: 'text',
      content: 'Sending...',
      metadata: {},
      replyToId: null,
      forwardedFromId: null,
      status: 'pending',
      isEdited: false,
      deletedForEveryone: false,
      isViewOnce: false,
      viewedBy: [],
      scheduledAt: null,
      dispatchedAt: null,
      expiresAt: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      attachments: [],
      reactions: [],
      receipts: [],
      isStarred: false,
      isPinned: false,
    };

    store.upsertMessage(optimistic);
    expect(useChatStore.getState().messagesByConv['conv-1']).toHaveLength(1);
    expect(useChatStore.getState().messagesByConv['conv-1'][0].status).toBe('pending');

    // Server reconciliation arrives with real UUID & seq
    store.upsertMessage({
      ...optimistic,
      id: 'server-uuid-123',
      seq: 42,
      status: 'sent',
    });

    const reconciled = useChatStore.getState().messagesByConv['conv-1'];
    expect(reconciled).toHaveLength(1);
    expect(reconciled[0].id).toBe('server-uuid-123');
    expect(reconciled[0].seq).toBe(42);
    expect(reconciled[0].status).toBe('sent');

    store.resetOnLogout();
    expect(useChatStore.getState().messagesByConv).toEqual({});
    expect(useChatStore.getState().user).toBeNull();
  });

  it('parses, serializes, and sanitizes chat wallpaper configurations safely', async () => {
    const { parseChatWallpaper, serializeChatWallpaper, resolveWallpaperLayers } = await import(
      '../src/lib/wallpapers'
    );

    expect(parseChatWallpaper('obsidian;dim=30;pat=topo')).toEqual({
      base: 'obsidian',
      dim: 30,
      pattern: 'topo',
    });

    expect(serializeChatWallpaper({ base: 'solid:#1e293b', dim: 20, pattern: 'grid' })).toBe(
      'solid:#1e293b;dim=20;pat=grid',
    );

    // Unsafe external URL falls back to clean default
    expect(parseChatWallpaper('https://evil.example/payload.jpg')).toEqual({
      base: 'default',
      dim: 0,
      pattern: 'none',
    });

    const resolved = resolveWallpaperLayers('solid:#1E293B;dim=20;pat=dots', 'dark');
    expect(resolved.baseStyle.backgroundColor).toBe('#1E293B');
    expect(resolved.dimOpacity).toBe(0.2);
    expect(resolved.patternStyle?.backgroundImage).toContain('data:image/svg+xml');
  });

  it('renders custom chat wallpaper selection panel in Settings and persists preset, custom hex, and reset selections', async () => {
    const { vi } = await import('vitest');
    const { SettingsAndProfileView } = await import('../src/components/SettingsAndProfileView');

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/sessions') {
        return new Response(JSON.stringify({ sessions: [] }), { status: 200 });
      }
      if (url === '/api/v1/users/me/blocked') {
        return new Response(JSON.stringify({ blocked: [] }), { status: 200 });
      }
      if (url === '/api/v1/settings/storage') {
        return new Response(JSON.stringify({ totalBytes: 0, conversations: [] }), { status: 200 });
      }
      if (url === '/api/v1/settings' && init?.method === 'PATCH') {
        const patch = JSON.parse(String(init.body)) as Record<string, unknown>;
        const current = useChatStore.getState().user?.settings;
        return new Response(JSON.stringify({ settings: { ...current, ...patch } }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    useChatStore.getState().setUser({
      id: 'user-wp-1',
      authProvider: 'google',
      email: 'wp@example.com',
      phone: null,
      username: 'wp_tester',
      role: 'user',
      twoStepEnabled: false,
      displayName: 'Wallpaper Tester',
      about: 'Testing wallpapers',
      avatarUrl: null,
      qrCodeToken: 'qr-123',
      isOnline: true,
      lastSeenAt: null,
      createdAt: new Date().toISOString(),
      settings: {
        theme: 'dark',
        fontSize: 'medium',
        chatWallpaper: 'default',
        profilePhotoVisibility: 'everyone',
        lastSeenVisibility: 'everyone',
        onlineVisibility: 'everyone',
        aboutVisibility: 'everyone',
        groupAddPermission: 'everyone',
        statusVisibility: 'contacts',
        readReceiptsEnabled: true,
        notificationPreview: true,
        notificationSound: true,
        doNotDisturb: false,
        disappearingDefaultSeconds: 0,
        aiConsentGranted: false,
        aiFeaturesEnabled: false,
      },
    });

    try {
      render(<SettingsAndProfileView initialTab="appearance" />);

      expect(screen.getByRole('heading', { name: /chat wallpaper/i })).toBeInTheDocument();
      expect(screen.getByTestId('wallpaper-live-preview')).toBeInTheDocument();

      // Select curated preset
      fireEvent.click(screen.getByRole('button', { name: /midnight dune/i }));
      await vi.waitFor(() => {
        expect(useChatStore.getState().user?.settings?.chatWallpaper).toBe('midnight_dune');
      });

      // Apply custom hex color
      const hexInput = screen.getByLabelText(/custom wallpaper hex code/i);
      fireEvent.change(hexInput, { target: { value: '#243B53' } });
      fireEvent.click(screen.getByRole('button', { name: /^apply$/i }));
      await vi.waitFor(() => {
        expect(useChatStore.getState().user?.settings?.chatWallpaper).toBe('solid:#243B53');
      });

      // Toggle pattern overlay
      fireEvent.click(screen.getByRole('button', { name: /^contours$/i }));
      await vi.waitFor(() => {
        expect(useChatStore.getState().user?.settings?.chatWallpaper).toBe('solid:#243B53;pat=topo');
      });

      // Reset to default
      fireEvent.click(screen.getByRole('button', { name: /reset to default/i }));
      await vi.waitFor(() => {
        expect(useChatStore.getState().user?.settings?.chatWallpaper).toBe('default');
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('retries transient GET network failures once and converts persistent fetch errors into ApiError', async () => {
    const { vi } = await import('vitest');
    const { ApiError, apiFetch } = await import('../src/lib/api');

    let attempts = 0;
    const flakyGet = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new TypeError('Failed to fetch');
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal('fetch', flakyGet);

    try {
      const recovered = await apiFetch<{ ok: boolean }>('/api/v1/health');
      expect(recovered.ok).toBe(true);
      expect(attempts).toBe(2);

      const alwaysFail = vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      });
      vi.stubGlobal('fetch', alwaysFail);

      await expect(apiFetch('/api/v1/messages', { method: 'POST', body: '{}' })).rejects.toBeInstanceOf(ApiError);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('debounces user search by 300ms, displays contacts/empty/error states cleanly, and opens a conversation on selection', async () => {
    const { vi } = await import('vitest');
    const { ConversationList } = await import('../src/components/ConversationList');

    const requestedUrls: string[] = [];
    let failNextSearch = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      requestedUrls.push(url);

      if (url.startsWith('/api/v1/users/search')) {
        if (failNextSearch) {
          failNextSearch = false;
          return new Response(JSON.stringify({ error: 'Search service busy' }), { status: 503 });
        }
        const parsed = new URL(url, 'http://localhost');
        const q = (parsed.searchParams.get('q') ?? '').trim().toLowerCase().replace(/^@+/, '');
        const allUsers = [
          {
            id: 'bob-u2',
            username: 'bob_flow',
            displayName: 'Bob Flow',
            about: 'Available for chat',
            avatarUrl: null,
            isOnline: true,
            lastSeenAt: null,
            isBlockedByMe: false,
            hasBlockedMe: false,
            isContact: false,
          },
        ];
        const filtered = q
          ? allUsers.filter(
              (u) => u.username.toLowerCase().includes(q) || u.displayName.toLowerCase().includes(q),
            )
          : allUsers;
        return new Response(JSON.stringify({ users: filtered }), { status: 200 });
      }

      if (url === '/api/v1/conversations/direct' && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            conversation: {
              id: 'conv-direct-bob',
              type: 'direct',
              title: 'Bob Flow',
              description: '',
              avatarUrl: null,
              disappearingSeconds: 0,
              myRole: 'member',
              isPinned: false,
              isArchived: false,
              isMuted: false,
              isLocked: false,
              folder: 'all',
              draftText: '',
              unreadCount: 0,
              lastReadSeq: 0,
              lastMessageAt: new Date().toISOString(),
              lastMessage: null,
              peer: null,
              groupMeta: null,
              channelMeta: null,
              pinnedMessages: [],
            },
          }),
          { status: 201 },
        );
      }

      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    useChatStore.getState().setUser({
      id: 'alice-u1',
      authProvider: 'google',
      email: 'alice@example.com',
      phone: null,
      username: 'alice_flow',
      role: 'user',
      twoStepEnabled: false,
      displayName: 'Alice Flow',
      about: 'Hey',
      avatarUrl: null,
      qrCodeToken: 'qr-1',
      isOnline: true,
      lastSeenAt: null,
      createdAt: new Date().toISOString(),
      settings: {
        theme: 'dark',
        fontSize: 'medium',
        chatWallpaper: 'default',
        profilePhotoVisibility: 'everyone',
        lastSeenVisibility: 'everyone',
        onlineVisibility: 'everyone',
        aboutVisibility: 'everyone',
        groupAddPermission: 'everyone',
        statusVisibility: 'contacts',
        readReceiptsEnabled: true,
        notificationPreview: true,
        notificationSound: true,
        doNotDisturb: false,
        disappearingDefaultSeconds: 0,
        aiConsentGranted: false,
        aiFeaturesEnabled: false,
      },
    });
    useChatStore.getState().setConversations([]);

    const onSelectConversation = vi.fn();

    try {
      render(<ConversationList onSelectConversation={onSelectConversation} />);

      // Open Start New Conversation modal (initial fetch runs immediately)
      fireEvent.click(screen.getByLabelText(/new chat/i));
      await vi.waitFor(() => {
        expect(screen.getByText('Bob Flow')).toBeInTheDocument();
      });
      expect(screen.getByText('@bob_flow')).toBeInTheDocument();

      // Test 300ms debounce when typing a non-matching query
      vi.useFakeTimers();
      const searchCallsBeforeType = requestedUrls.filter((u) => u.startsWith('/api/v1/users/search')).length;
      const modalInput = screen.getByLabelText(/search users/i);
      fireEvent.change(modalInput, { target: { value: 'nobody_xyz' } });

      // Must NOT fire before 300ms; loading state shown immediately
      expect(screen.getByText(/searching users/i)).toBeInTheDocument();
      await vi.advanceTimersByTimeAsync(200);
      expect(requestedUrls.filter((u) => u.startsWith('/api/v1/users/search')).length).toBe(
        searchCallsBeforeType,
      );

      // Advance past 300ms debounce -> fires search & shows "No matching users found" (no hardcoded dev copy)
      await vi.advanceTimersByTimeAsync(150);
      vi.useRealTimers();

      await vi.waitFor(() => {
        expect(screen.getByText('No matching users found')).toBeInTheDocument();
      });
      expect(screen.queryByText(/incognito/i)).not.toBeInTheDocument();

      // Test API error handling + Retry button + Clear search button
      failNextSearch = true;
      fireEvent.click(screen.getByLabelText(/clear search/i));
      await vi.waitFor(() => {
        expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: /retry/i }));
      await vi.waitFor(() => {
        expect(screen.getByText('Bob Flow')).toBeInTheDocument();
      });

      // Selecting Bob opens the direct conversation
      fireEvent.click(screen.getByRole('button', { name: /bob flow/i }));
      await vi.waitFor(() => {
        expect(onSelectConversation).toHaveBeenCalledWith('conv-direct-bob');
      });
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('initiates Supabase Google OAuth, validates redirect URLs, and handles login/register tabs & callback errors', async () => {
    const { vi } = await import('vitest');
    const supaAuth = await import('../src/lib/supabaseAuth');
    const supaMod = await import('../src/lib/supabase');

    // Error mapping & redirect URL safety checks
    expect(supaAuth.mapSupabaseOAuthError('access_denied').code).toBe('oauth/access_denied');
    expect(supaAuth.mapSupabaseOAuthError('Invalid flow state').code).toBe('oauth/state_expired');
    expect(supaAuth.isSafeClientRedirectUrl('/auth/supabase-callback')).toBe(true);
    expect(supaAuth.isSafeClientRedirectUrl('//evil.com')).toBe(false);
    expect(supaAuth.isSafeClientRedirectUrl('https://evil.com/steal')).toBe(false);

    // Mock Supabase OAuth initiation with signInWithOAuth({ provider: 'google' })
    const signInWithOAuthMock = vi.fn(async () => ({
      data: { url: 'https://byrtotcmgmadqypxfoee.supabase.co/auth/v1/authorize?provider=google' },
      error: null,
    }));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/v1/auth/public-config') {
          return new Response(
            JSON.stringify({
              supabaseUrl: 'https://byrtotcmgmadqypxfoee.supabase.co',
              supabaseAnonKey: 'anon-key-test',
            }),
            { status: 200 },
          );
        }
        return new Response('{}', { status: 200 });
      }),
    );

    const supabaseClient = await supaMod.initSupabaseClient();
    if (!supabaseClient) {
      throw new Error('Expected initialized Supabase client');
    }
    vi.spyOn(supabaseClient.auth, 'signInWithOAuth').mockImplementation(
      signInWithOAuthMock as unknown as typeof supabaseClient.auth.signInWithOAuth,
    );

    try {
      const oauthUrl = await supaAuth.prepareSupabaseGoogleOAuthUrl({
        preferredUsername: 'alice_oauth',
      });
      expect(oauthUrl).toContain('https://byrtotcmgmadqypxfoee.supabase.co/auth/v1/authorize');
      expect(signInWithOAuthMock).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: 'google',
          options: expect.objectContaining({
            redirectTo: `${window.location.origin}/auth/supabase-callback`,
            skipBrowserRedirect: true,
          }),
        }),
      );
      expect(supaAuth.consumePendingOAuthUsername()).toBe('alice_oauth');

      // Render AuthScreen with callback error and verify Sign In / Create Account tabs both offer Continue with Google
      window.history.replaceState({}, '', '/?auth_error=OAuth%20state%20expired');
      render(<AuthScreen />);

      await vi.waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent('OAuth state expired');
      });
      expect(window.location.search).toBe('');

      fireEvent.click(screen.getByRole('tab', { name: /create account/i }));
      expect(screen.getByLabelText(/preferred @username/i)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /continue with google/i })).toBeInTheDocument();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      supaMod.resetSupabaseClientForTests();
    }
  });
});
