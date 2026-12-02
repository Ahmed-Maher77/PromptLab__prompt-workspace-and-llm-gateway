import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Query,
  NotFoundException,
  ForbiddenException,
  Inject,
} from '@nestjs/common';
import { ObservabilityService } from './observability.service';
import { EvaluateTraceDto } from './dto/evaluate-trace.dto';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { AUTH_CONFIG, ValidatedEnvironment } from '../common/config/env.validation';

@Controller('observability')
export class ObservabilityController {
  constructor(
    private readonly observabilityService: ObservabilityService,
    @Inject(AUTH_CONFIG) private readonly authConfig: ValidatedEnvironment,
  ) {}

  @Get('traces')
  @Roles('admin')
  getTraces(
    @Query('status') status?: string,
    @Query('model') model?: string,
    @Query('operation') operation?: string,
    @Query('limit') limit?: string,
    @Query('traceId') traceId?: string,
  ) {
    const numLimit = limit ? parseInt(limit, 10) : 50;
    return this.observabilityService.getTraces({
      status,
      model,
      operation,
      traceId,
      limit: numLimit,
    });
  }

  @Get('traces/:traceId')
  @Roles('admin')
  getTrace(@Param('traceId') traceId: string) {
    const trace = this.observabilityService.getTrace(traceId);
    if (!trace) {
      throw new NotFoundException(`Trace with ID "${traceId}" was not found.`);
    }
    return trace;
  }

  @Post('traces/:traceId/evaluate')
  @Roles('admin')
  evaluateTrace(
    @Param('traceId') traceId: string,
    @Body() dto: EvaluateTraceDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.observabilityService.evaluateTrace(traceId, dto, userId);
  }

  @Get('traces/:traceId/evaluations')
  @Roles('admin')
  getTraceEvaluations(@Param('traceId') traceId: string) {
    return this.observabilityService.getTraceEvaluations(traceId);
  }

  @Get('metrics')
  @Roles('admin')
  getMetrics() {
    return this.observabilityService.getMetrics();
  }

  @Get('slos')
  @Roles('admin')
  getSlos() {
    return this.observabilityService.getSlos();
  }

  @Get('alerts')
  @Roles('admin')
  getAlerts() {
    return this.observabilityService.getAlerts();
  }

  @Get('status')
  getStatus() {
    return this.observabilityService.getStatus();
  }

  @Post('clear')
  @Roles('admin')
  clearTraces() {
    if (!this.authConfig?.ENABLE_DEMO_ENDPOINTS) {
      throw new ForbiddenException('Demo endpoints are disabled in this environment.');
    }
    this.observabilityService.clearTraces();
    return { success: true, message: 'In-memory trace buffer cleared.' };
  }
}
