import { BadRequestException, ConflictException, ValidationPipe } from '@nestjs/common';
import { FakeSseResponse, eventsOf } from '../common/testing/fake-sse-response';
import { ListPromptsQueryDto } from './dto/list-prompts-query.dto';
import { Test, TestingModule } from '@nestjs/testing';
import { PromptsController } from './prompts.controller';
import { PromptsService } from './prompts.service';
import { CreatePromptDto } from './dto/create-prompt.dto';
import { CreateVersionDto } from './dto/create-version.dto';
import { PreviewPromptDto, RunPlaygroundDto } from './dto/run-prompt.dto';

describe('PromptsController', () => {
  let controller: PromptsController;
  let mockService: Record<string, jest.Mock>;

  beforeEach(async () => {
    mockService = {
      findAll: jest.fn().mockResolvedValue([{ id: 'p-1', name: 'Test Prompt' }]),
      findById: jest.fn().mockResolvedValue({ id: 'p-1', name: 'Test Prompt', versions: [] }),
      create: jest.fn().mockResolvedValue({ id: 'p-1', name: 'Test Prompt' }),
      createVersion: jest.fn().mockResolvedValue({ id: 'v-2', versionNumber: 2 }),
      resolveTemplate: jest.fn().mockReturnValue({ resolvedPrompt: 'Hello Alice', missingVariables: [] }),
      runPlaygroundStream: jest.fn(),
      runPlayground: jest.fn().mockResolvedValue({ output: 'Generated response', estimatedInputTokens: 5 }),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [PromptsController],
      providers: [
        {
          provide: PromptsService,
          useValue: mockService,
        },
      ],
    }).compile();

    controller = module.get<PromptsController>(PromptsController);
  });

  it('delegates findAll with search, technique and pagination', async () => {
    const query = { limit: 10, offset: 5, search: 'classifier', technique: 'few_shot' };
    const res = await controller.findAll('dev-user-001', query);
    expect(mockService.findAll).toHaveBeenCalledWith('dev-user-001', {
      search: 'classifier',
      technique: 'few_shot',
      limit: 10,
      offset: 5,
    });
    expect(res.length).toBe(1);
  });

  it('delegates findById to service', async () => {
    const res = await controller.findById('p-1', 'dev-user-001');
    expect(mockService.findById).toHaveBeenCalledWith('p-1', 'dev-user-001');
    expect(res.id).toBe('p-1');
  });

  it('delegates create and createVersion to service', async () => {
    const createDto: CreatePromptDto = {
      name: 'Prompt',
      description: 'Desc',
      techniques: ['zero_shot'],
      templateBody: 'Do {{task}}',
      variables: [{ name: 'task', required: true }],
    };
    await controller.create(createDto, 'dev-user-001');
    expect(mockService.create).toHaveBeenCalledWith(createDto, 'dev-user-001');

    const versionDto: CreateVersionDto = {
      templateBody: 'Do {{task}} carefully',
      variables: [{ name: 'task', required: true }],
    };
    await controller.createVersion('p-1', versionDto, 'dev-user-001');
    expect(mockService.createVersion).toHaveBeenCalledWith('p-1', versionDto, 'dev-user-001');
  });

  it('delegates preview and runPlayground to service', async () => {
    const previewDto: PreviewPromptDto = {
      templateBody: 'Hello {{name}}',
      variables: { name: 'Alice' },
    };
    const previewRes = controller.preview(previewDto);
    expect(mockService.resolveTemplate).toHaveBeenCalledWith(previewDto);
    expect(previewRes.resolvedPrompt).toBe('Hello Alice');

    const runDto: RunPlaygroundDto = {
      promptId: 'p-1',
      versionNumber: 1,
      templateBody: 'Hello {{name}}',
      model: 'gpt-4o-mini',
    };
    await controller.runPlayground(runDto, 'dev-user-001', 'idemp-key-12345');
    expect(mockService.runPlayground).toHaveBeenCalledWith(runDto, 'dev-user-001', 'idemp-key-12345');
  });


  describe('ListPromptsQueryDto validation', () => {
    const pipe = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    });
    const validate = (value: Record<string, unknown>) =>
      pipe.transform(value, { type: 'query', metatype: ListPromptsQueryDto });

    it('accepts search and technique together with pagination', async () => {
      await expect(
        validate({ search: 'support', technique: 'few-shot', limit: '5', offset: '0' }),
      ).resolves.toMatchObject({ search: 'support', technique: 'few-shot', limit: 5, offset: 0 });
    });

    it('rejects unknown parameters and malformed techniques', async () => {
      await expect(validate({ unknown: 'x' })).rejects.toBeInstanceOf(BadRequestException);
      await expect(validate({ technique: 'few shot; drop' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      await expect(validate({ search: 'x'.repeat(201) })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  });

  describe('runPlaygroundStream (SSE)', () => {
    const call = (res: FakeSseResponse) =>
      controller.runPlaygroundStream({ templateBody: 'x', model: 'm' } as RunPlaygroundDto, 'dev-user-001', res.asResponse(), 'idem-1');

    it('rejects with the real error BEFORE flushing headers (404 / 409 reach the exception filter)', async () => {
      mockService.runPlaygroundStream.mockRejectedValueOnce(new ConflictException({ code: 'CONTEXT_BUDGET_EXCEEDED' }));
      const res = new FakeSseResponse();

      await expect(call(res)).rejects.toBeInstanceOf(ConflictException);

      expect(res.headersFlushed).toBe(false);
      expect(res.statusCode).toBe(0);
      expect(res.chunks).toHaveLength(0);
      expect(res.writableEnded).toBe(false);
    });

    it('streams events as SSE frames and terminates with an end frame', async () => {
      mockService.runPlaygroundStream.mockResolvedValueOnce(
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
      mockService.runPlaygroundStream.mockResolvedValueOnce(failing());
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
      mockService.runPlaygroundStream.mockImplementationOnce(async (...args: any[]) => {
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
      mockService.runPlaygroundStream.mockImplementationOnce(async (...args: any[]) => {
        received = args[args.length - 1] as AbortSignal;
        return eventsOf({ type: 'done', result: { success: true } });
      });
      const res = new FakeSseResponse();

      await call(res);

      expect(received?.aborted).toBe(false);
    });
  });
});
