import type { ConversationSummary, MessageItem } from '../types/chatflow';

const DB_NAME = 'chatflow_offline_store';
const DB_VERSION = 1;

export interface OfflineQueuedMessage {
  clientMessageId: string;
  conversationId: string;
  type: string;
  content: string;
  metadata?: Record<string, unknown>;
  replyToId?: string | null;
  createdAt: string;
}

function openOfflineDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('conversations')) {
        db.createObjectStore('conversations', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('messages')) {
        db.createObjectStore('messages', { keyPath: 'conversationId' });
      }
      if (!db.objectStoreNames.contains('outbox')) {
        db.createObjectStore('outbox', { keyPath: 'clientMessageId' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function cacheConversations(conversations: ConversationSummary[]): Promise<void> {
  try {
    const db = await openOfflineDb();
    const tx = db.transaction('conversations', 'readwrite');
    const store = tx.objectStore('conversations');
    store.clear();
    for (const c of conversations.slice(0, 60)) {
      store.put(c);
    }
  } catch {
    // ignore in restricted environments
  }
}

export async function loadCachedConversations(): Promise<ConversationSummary[]> {
  try {
    const db = await openOfflineDb();
    return await new Promise((resolve) => {
      const tx = db.transaction('conversations', 'readonly');
      const req = tx.objectStore('conversations').getAll();
      req.onsuccess = () => resolve((req.result as ConversationSummary[]) ?? []);
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function cacheMessages(conversationId: string, messages: MessageItem[]): Promise<void> {
  try {
    const db = await openOfflineDb();
    const tx = db.transaction('messages', 'readwrite');
    tx.objectStore('messages').put({ conversationId, messages: messages.slice(-100) });
  } catch {
    // ignore
  }
}

export async function loadCachedMessages(conversationId: string): Promise<MessageItem[]> {
  try {
    const db = await openOfflineDb();
    return await new Promise((resolve) => {
      const tx = db.transaction('messages', 'readonly');
      const req = tx.objectStore('messages').get(conversationId);
      req.onsuccess = () => resolve((req.result as { messages?: MessageItem[] } | undefined)?.messages ?? []);
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function enqueueOfflineMessage(item: OfflineQueuedMessage): Promise<void> {
  try {
    const db = await openOfflineDb();
    const tx = db.transaction('outbox', 'readwrite');
    tx.objectStore('outbox').put(item);
  } catch {
    // ignore
  }
}

export async function getOfflineOutbox(): Promise<OfflineQueuedMessage[]> {
  try {
    const db = await openOfflineDb();
    return await new Promise((resolve) => {
      const tx = db.transaction('outbox', 'readonly');
      const req = tx.objectStore('outbox').getAll();
      req.onsuccess = () => resolve((req.result as OfflineQueuedMessage[]) ?? []);
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function removeFromOfflineOutbox(clientMessageId: string): Promise<void> {
  try {
    const db = await openOfflineDb();
    const tx = db.transaction('outbox', 'readwrite');
    tx.objectStore('outbox').delete(clientMessageId);
  } catch {
    // ignore
  }
}

export async function clearAllOfflinePrivateData(): Promise<void> {
  try {
    const db = await openOfflineDb();
    const tx = db.transaction(['conversations', 'messages', 'outbox'], 'readwrite');
    tx.objectStore('conversations').clear();
    tx.objectStore('messages').clear();
    tx.objectStore('outbox').clear();
  } catch {
    // ignore
  }
}
