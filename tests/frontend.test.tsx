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
});
