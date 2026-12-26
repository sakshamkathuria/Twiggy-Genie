import { randomUUID } from 'node:crypto';
import { HttpError } from '../lib/errors.js';

const DEFAULT_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_CONVERSATIONS = 200;

export function createConversationStore({
  ttlMs = DEFAULT_TTL_MS,
  maxSize = DEFAULT_MAX_CONVERSATIONS,
  clock = () => new Date(),
} = {}) {
  const store = new Map();

  function prune() {
    const nowMs = clock().getTime();
    for (const [id, conv] of store) {
      if (nowMs - conv.updatedAtMs > ttlMs) {
        store.delete(id);
      }
    }
    while (store.size > maxSize) {
      const oldestKey = store.keys().next().value;
      if (!oldestKey) break;
      store.delete(oldestKey);
    }
  }

  function createRecord(id, userId, wasReset = false) {
    const nowMs = clock().getTime();
    const record = {
      id,
      userId,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      inFlight: false,
      wasReset,
      pendingApproval: null,
      priceCap: null,
      minPrice: null,
      maxEta: null,
      minSpice: null,
      maxSpice: null,
      minRating: null,
      extraAllergens: new Set(),
      extraDiet: null,
      lastLanguage: 'en',
      seenDishIds: new Set(),
      seenDishes: new Map(),
      history: [],
    };
    store.set(id, record);
    return record;
  }

  return {
    getOrCreate(userId, conversationId) {
      prune();

      if (conversationId) {
        const existing = store.get(conversationId);
        if (existing) {
          if (existing.userId !== userId) {
            throw new HttpError(404, 'Conversation not found.', undefined, 'CONVERSATION_NOT_FOUND');
          }
          existing.updatedAtMs = clock().getTime();
          // Move to end (LRU order)
          store.delete(conversationId);
          store.set(conversationId, existing);
          return { conversation: existing, wasReset: false };
        }
        // Unknown id (e.g. after server restart or TTL expiry) -> fresh conversation with reset flag.
        const fresh = createRecord(conversationId, userId, true);
        return { conversation: fresh, wasReset: true };
      }

      const id = randomUUID();
      const fresh = createRecord(id, userId, false);
      return { conversation: fresh, wasReset: false };
    },

    clearPendingApprovalsForUser(userId) {
      for (const conv of store.values()) {
        if (conv.userId === userId) {
          conv.pendingApproval = null;
        }
      }
    },

    size() {
      prune();
      return store.size;
    },

    clear() {
      store.clear();
    },
  };
}
