import { ConflictException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { FakeSseResponse, eventsOf } from '../common/testing/fake-sse-response';
import { ConversationsController } from './conversations.controller';
import { ConversationsService } from './conversations.service';
import { CreateConversationDto } from './dto/create-conversation.dto';
import { SendMessageDto } from './dto/send-message.dto';
import { ApplyCompactionDto } from './dto/compact-conversation.dto';

describe('ConversationsController', () => {
  let controller: ConversationsController;
  let mockService: Record<string, jest.Mock>;

  beforeEach(async () => {
    mockService = {
      create: jest.fn().mockResolvedValue({ id: 'c-1', title: 'Test Conv' }),
      findAll: jest.fn().mockResolvedValue([{ id: 'c-1', title: 'Test Conv' }]),
      findOne: jest.fn().mockResolvedValue({ id: 'c-1', title: 'Test Conv', messages: [] }),
      delete: jest.fn().mockResolvedValue({ success: true }),
      inspectContext: jest.fn().mockResolvedValue({ withinBudget: true, assembledMessages: [] }),
      sendMessage: jest.fn().mockResolvedValue({ success: true, assistantMessage: { content: 'Hi' } }),
      previewCompaction: jest.fn().mockResolvedValue({ tokenSavings: 100 }),
      applyCompaction: jest.fn().mockResolvedValue({ success: true }),
      sendMessageStream: jest.fn(),
      resume: jest.fn().mockResolvedValue({ success: true, activeCheckpoint: null }),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [ConversationsController],
      providers: [
        {
          provide: ConversationsService,
          useValue: mockService,
        },
      ],
    }).compile();

    controller = module.get<ConversationsController>(ConversationsController);
  });

  it('delegates create to conversationsService', async () => {
    const dto: CreateConversationDto = {
      title: 'New Conversation',
      model: 'gpt-4o-mini',
      provider: 'openai',
    };
    const result = await controller.create(dto, 'dev-user-001');
    expect(mockService.create).toHaveBeenCalledWith(dto, 'dev-user-001');
    expect(result).toMatchObject({ id: 'c-1', title: 'Test Conv' });
  });

  it('delegates findAll with pagination query', async () => {
    const pagination = { limit: 10, offset: 0 };
    await controller.findAll('dev-user-001', pagination);
    expect(mockService.findAll).toHaveBeenCalledWith('dev-user-001', pagination);
  });

  it('delegates findOne, inspectContext, and delete by ID', async () => {
    await controller.findOne('c-1', 'dev-user-001');
    expect(mockService.findOne).toHaveBeenCalledWith('c-1', 'dev-user-001');

    await controller.inspectContext('c-1', 'dev-user-001', 'what is next?');
    expect(mockService.inspectContext).toHaveBeenCalledWith('c-1', 'what is next?', 'dev-user-001');

    await controller.delete('c-1', 'dev-user-001');
    expect(mockService.delete).toHaveBeenCalledWith('c-1', 'dev-user-001');
  });

  it('delegates sendMessage to service', async () => {
    const dto: SendMessageDto = { content: 'Hello assistant' };
    await controller.sendMessage('c-1', 'dev-user-001', dto, 'idemp-msg-12345');
    expect(mockService.sendMessage).toHaveBeenCalledWith('c-1', dto, 'dev-user-001', 'idemp-msg-12345');
  });

  it('delegates previewCompaction, applyCompaction, and resume', async () => {
    await controller.previewCompaction('c-1', 'dev-user-001', undefined, 'idemp-compact-12345');
    expect(mockService.previewCompaction).toHaveBeenCalledWith('c-1', undefined, 'dev-user-001', 'idemp-compact-12345');

    const applyDto: ApplyCompactionDto = {
      summary: 'Summary',
      retainedFacts: ['Fact 1'],
      compactedThroughSequence: 3,
    };
    await controller.applyCompaction('c-1', 'dev-user-001', applyDto);
    expect(mockService.applyCompaction).toHaveBeenCalledWith('c-1', applyDto, 'dev-user-001');

    await controller.resume('c-1', 'dev-user-001', 'chk-1');
    expect(mockService.resume).toHaveBeenCalledWith('c-1', 'chk-1', 'dev-user-001');
  });

  describe('sendMessageStream (SSE)', () => {
    const call = (res: FakeSseResponse) =>
      controller.sendMessageStream('c-1', 'dev-user-001', { content: 'hi' } as SendMessageDto, res.asResponse(), 'idem-1');

    it('rejects with the real error BEFORE flushing headers (404 / 409 reach the exception filter)', async () => {
      mockService.sendMessageStream.mockRejectedValueOnce(new ConflictException({ code: 'CONTEXT_BUDGET_EXCEEDED' }));
      const res = new FakeSseResponse();

      await expect(call(res)).rejects.toBeInstanceOf(ConflictException);

      expect(res.headersFlushed).toBe(false);
      expect(res.statusCode).toBe(0);
      expect(res.chunks).toHaveLength(0);
      expect(res.writableEnded).toBe(false);
    });

    it('streams events as SSE frames and terminates with an end frame', async () => {
      mockService.sendMessageStream.mockResolvedValueOnce(
        eventsOf(
          { type: 'meta', requestId: 'r1' },
          { type: 'delta', content: 'Hi' },
          { type: 'done', result: { success: true } },
        ),
      );
      const res = new FakeSseResponse();

      await call(res);

      expect(res.headersFlushed).toBe(true);
      expect(res.statusCode).toBe(200);
      expect(res.headers['Content-Type']).toBe('text/event-stream');
      expect(res.frameNames).toEqual(['meta', 'delta', 'done', 'end']);
      expect(res.writableEnded).toBe(true);
    });

    it('sends an error event carrying type "error" followed by end when the stream throws', async () => {
      async function* failing() {
        yield { type: 'delta', content: 'partial' };
        throw new Error('upstream exploded');
      }
      mockService.sendMessageStream.mockResolvedValueOnce(failing());
      const res = new FakeSseResponse();

      await call(res);

      expect(res.frameNames).toEqual(['delta', 'error', 'end']);
      const errorFrame = res.chunks.find((c) => c.startsWith('event: error')) as string;
      const payload = JSON.parse(errorFrame.split('data: ')[1]);
      expect(payload).toMatchObject({ type: 'error', error: { message: 'upstream exploded' } });
      expect(res.writableEnded).toBe(true);
    });

    it('aborts the upstream call when the client disconnects (res close without writableEnded)', async () => {
      let received: AbortSignal | undefined;
      mockService.sendMessageStream.mockImplementationOnce(async (...args: any[]) => {
        received = args[args.length - 1] as AbortSignal;
        async function* slow() {
          yield { type: 'delta', content: 'a' };
          res.disconnect();
          yield { type: 'delta', content: 'b' };
        }
        return slow();
      });
      const res = new FakeSseResponse();

      await call(res);

      expect(received?.aborted).toBe(true);
      expect(res.frameNames).toEqual(['delta']);
      expect(res.body).not.toContain('event: end');
    });

    it('does not abort after a normal completion (close after end is ignored)', async () => {
      let received: AbortSignal | undefined;
      mockService.sendMessageStream.mockImplementationOnce(async (...args: any[]) => {
        received = args[args.length - 1] as AbortSignal;
        return eventsOf({ type: 'done', result: { success: true } });
      });
      const res = new FakeSseResponse();

      await call(res);

      expect(received?.aborted).toBe(false);
    });
  });
});
