import { afterEach, describe, expect, it, vi } from 'vitest';
import { CommunityMessage } from '../models/CommunityMessage';
import { getConversationPrompt, CAMPUS_AI_EMAIL, CAMPUS_BOT_EMAIL } from './campusBotService';

vi.mock('../models/AppSetting', () => ({
  getAppSettingValue: vi.fn(async (_key: string, fallback: unknown) => fallback),
  setAppSettingValue: vi.fn()
}));

describe('Campus assistant conversation context', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses the latest three public user messages for a direct mention', async () => {
    const newestFirst = [
      { senderName: 'Student Three', text: 'latest user message' },
      { senderName: 'Student Two', text: 'middle user message' },
      { senderName: 'Student One', text: 'oldest user message' }
    ];
    const query = {
      sort: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      lean: vi.fn().mockResolvedValue(newestFirst)
    };
    const find = vi.spyOn(CommunityMessage, 'find').mockReturnValue(query as any);
    const currentMessage = {
      _id: 'current-message',
      createdAt: new Date('2026-12-05T10:00:00Z'),
      senderName: 'Current Student',
      text: '@bot what do you think?'
    };

    const prompt = await getConversationPrompt(currentMessage, { kind: 'bot' } as any);

    expect(find).toHaveBeenCalledOnce();
    const filter = find.mock.calls[0][0] as any;
    expect(filter.isPrivate).toEqual({ $ne: true });
    expect(filter._id).toEqual({ $ne: currentMessage._id });
    expect(filter.createdAt.$lte).toEqual(currentMessage.createdAt);
    expect(filter.senderFaculty).toEqual({ $ne: 'AI assistant' });
    expect(filter.senderId.$nin.map(String)).toContain('000000000000000000000001');
    expect(filter.senderId.$nin.map(String)).toContain('000000000000000000000002');
    expect(filter.senderEmail.$nin).toContain(CAMPUS_BOT_EMAIL);
    expect(filter.senderEmail.$nin).toContain(CAMPUS_AI_EMAIL);
    expect(query.sort).toHaveBeenCalledWith({ createdAt: -1, _id: -1 });
    expect(query.limit).toHaveBeenCalledWith(3);
    expect(prompt.indexOf('oldest user message')).toBeLessThan(prompt.indexOf('middle user message'));
    expect(prompt.indexOf('middle user message')).toBeLessThan(prompt.indexOf('latest user message'));
  });

  it('collects up to four user messages from a reply chain while skipping assistants', async () => {
    const thread = new Map<string, any>([
      ['assistant-3', {
        senderId: '000000000000000000000001',
        senderEmail: CAMPUS_BOT_EMAIL,
        senderName: 'Campus Bot',
        text: 'bot response 3',
        replyTo: { id: 'human-4' }
      }],
      ['human-4', {
        senderId: '100000000000000000000004',
        senderName: 'Student Four',
        text: 'user message four',
        replyTo: { id: 'assistant-2' }
      }],
      ['assistant-2', {
        senderId: '000000000000000000000002',
        senderEmail: CAMPUS_AI_EMAIL,
        senderName: 'Campus AI',
        text: 'AI response 2',
        replyTo: { id: 'human-3' }
      }],
      ['human-3', {
        senderId: '100000000000000000000003',
        senderName: 'Student Three',
        text: 'user message three',
        replyTo: { id: 'assistant-1' }
      }],
      ['assistant-1', {
        senderId: '000000000000000000000001',
        senderEmail: CAMPUS_BOT_EMAIL,
        senderName: 'Campus Bot',
        text: 'bot response 1',
        replyTo: { id: 'human-2' }
      }],
      ['human-2', {
        senderId: '100000000000000000000002',
        senderName: 'Student Two',
        text: 'user message two',
        replyTo: { id: 'human-1' }
      }],
      ['human-1', {
        senderId: '100000000000000000000001',
        senderName: 'Student One',
        text: 'user message one',
        replyTo: { id: 'human-0' }
      }],
      ['human-0', {
        senderId: '100000000000000000000000',
        senderName: 'Student Zero',
        text: 'user message zero'
      }]
    ]);

    vi.spyOn(CommunityMessage, 'findById').mockImplementation(((id: unknown) => ({
      lean: () => Promise.resolve(thread.get(String(id)) || null)
    })) as any);
    const find = vi.spyOn(CommunityMessage, 'find');

    const prompt = await getConversationPrompt({
      senderName: 'Current Student',
      text: 'following up',
      replyTo: { id: 'assistant-3', senderName: 'Campus Bot', senderEmail: CAMPUS_BOT_EMAIL }
    }, { kind: 'bot' } as any);

    expect(find).not.toHaveBeenCalled();
    expect(prompt).toContain('user message one');
    expect(prompt).toContain('user message two');
    expect(prompt).toContain('user message three');
    expect(prompt).toContain('user message four');
    expect(prompt).not.toContain('user message zero');
    expect(prompt).not.toContain('bot response');
    expect(prompt).not.toContain('AI response');
    expect(prompt.indexOf('user message one')).toBeLessThan(prompt.indexOf('user message four'));
  });
});
