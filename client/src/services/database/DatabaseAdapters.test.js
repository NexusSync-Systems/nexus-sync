import { describe, it, expect, vi } from 'vitest';
import {
  DatabaseBackedWhatsAppAdapter,
  DatabaseBackedSMSAdapter,
  DatabaseBackedWebChatAdapter,
} from './DatabaseAdapters';

function createMockDatabase() {
  return {
    messages: {
      createMessage: vi.fn(async (msg) => ({ id: 'db-msg-1', ...msg })),
      updateMessage: vi.fn(async () => ({ ok: true })),
      markAsRead: vi.fn(async () => ({ ok: true })),
    },
    conversations: {
      createConversation: vi.fn(async () => ({ id: 'db-conv-1' })),
      getConversation: vi.fn(async () => null),
      getConversations: vi.fn(async () => []),
      closeConversation: vi.fn(async () => ({ ok: true })),
      assignOperator: vi.fn(async () => ({ ok: true })),
    },
    analytics: {
      trackEvent: vi.fn(async () => ({ ok: true })),
    },
  };
}

describe('DatabaseAdapters', () => {
  it('DatabaseBackedWhatsAppAdapter používá this.database.messages při markAsRead', async () => {
    const db = createMockDatabase();
    const adapter = new DatabaseBackedWhatsAppAdapter({}, db);

    await adapter.markAsRead('msg-1', 'conv-1');

    expect(db.messages.markAsRead).toHaveBeenCalledWith('msg-1', 'conv-1');
  });

  it('DatabaseBackedSMSAdapter používá this.database.messages při send a markAsRead', async () => {
    const db = createMockDatabase();
    const adapter = new DatabaseBackedSMSAdapter({}, db);
    adapter.isConnected = true;

    const result = await adapter.send({ to: '+420777123456', content: 'Test SMS' });
    await adapter.markAsRead(result.id, 'conv-1');

    expect(db.messages.createMessage).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'sms', status: 'queued', content: 'Test SMS' })
    );
    expect(db.messages.updateMessage).toHaveBeenCalledWith(
      'db-msg-1',
      expect.objectContaining({ status: 'sent', externalId: result.id })
    );
    expect(db.messages.markAsRead).toHaveBeenCalledWith(result.id, 'conv-1');
  });

  it('DatabaseBackedWebChatAdapter používá this.database.messages při send a markAsRead', async () => {
    const db = createMockDatabase();
    const adapter = new DatabaseBackedWebChatAdapter({}, db);
    adapter.isConnected = true;

    const session = await adapter.startSession({ visitorId: 'v-1', name: 'Test' });
    const result = await adapter.send({ sessionId: session.sessionId, content: 'Ahoj', isOperator: false });
    await adapter.markAsRead(result.id, session.sessionId);

    expect(db.messages.createMessage).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'webchat', conversationId: session.sessionId, content: 'Ahoj' })
    );
    expect(db.messages.markAsRead).toHaveBeenCalledWith(result.id, session.sessionId);
  });
});
