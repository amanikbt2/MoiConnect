import { describe, expect, it } from 'vitest';
import { serializeCommunityMessagePushSnapshot } from './pushNotificationService';

describe('serializeCommunityMessagePushSnapshot', () => {
  it('preserves the server message id and millisecond timestamp', () => {
    const serialized = serializeCommunityMessagePushSnapshot({
      _id: 'message-123',
      senderId: 'student-456',
      senderName: 'Student',
      text: 'Offline-ready message',
      createdAt: '2026-12-09T10:11:12.345Z'
    });

    expect(serialized).toBeDefined();
    expect(JSON.parse(serialized!)).toMatchObject({
      id: 'message-123',
      senderId: 'student-456',
      createdAt: '2026-12-09T10:11:12.345Z',
      text: 'Offline-ready message'
    });
  });

  it('omits snapshots without a canonical timestamp or within the push size limit', () => {
    expect(serializeCommunityMessagePushSnapshot({
      _id: 'message-123',
      createdAt: 'not-a-date'
    })).toBeUndefined();
    expect(serializeCommunityMessagePushSnapshot({
      _id: 'message-123',
      createdAt: '2026-12-09T10:11:12.345Z',
      text: 'x'.repeat(2500)
    })).toBeUndefined();
  });
});
