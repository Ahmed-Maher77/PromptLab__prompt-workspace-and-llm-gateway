import {
  Controller,
  Get,
  Put,
  Post,
  Param,
  Body,
  Query,
  ForbiddenException,
  Inject,
} from '@nestjs/common';
import { UsageService } from './usage.service';
import { UpdateQuotaPolicyDto } from './dto/usage.dto';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { AuthenticatedUser } from '../common/auth/authenticated-user.interface';
import { AUTH_CONFIG, ValidatedEnvironment } from '../common/config/env.validation';

@Controller('usage')
export class UsageController {
  constructor(
    private readonly usageService: UsageService,
    @Inject(AUTH_CONFIG) private readonly authConfig: ValidatedEnvironment,
  ) {}

  @Get('status')
  async getStatus(@CurrentUser('id') userId: string) {
    return this.usageService.getStatus(userId);
  }

  @Get('ledger')
  async getLedger(
    @CurrentUser('id') userId: string,
    @Query('limit') limit?: string,
  ) {
    const parsed = limit ? parseInt(limit, 10) : 50;
    const numLimit = Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 100) : 50;
    return this.usageService.getUsageLedger(userId, numLimit);
  }

  @Get('attribution')
  async getCostAttribution(
    @CurrentUser() user: AuthenticatedUser,
    @Query('tenantId') tenantId?: string,
    @Query('feature') feature?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.usageService.getCostAttribution({
      callerUserId: user.id,
      callerRole: user.role,
      tenantId,
      feature,
      from,
      to,
    });
  }

  @Get('egress-audit')
  @Roles('admin')
  async getEgressAudit(
    @Query('serviceName') serviceName?: string,
    @Query('model') model?: string,
    @Query('tenantId') tenantId?: string,
    @Query('limit') limit?: string,
  ) {
    const parsed = limit ? parseInt(limit, 10) : 50;
    const numLimit = Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 200) : 50;
    return this.usageService.getEgressAudit({
      serviceName,
      model,
      tenantId,
      limit: numLimit,
    });
  }

  @Get('policy')
  async getPolicy(@CurrentUser('id') userId: string) {
    return this.usageService.getPolicy(userId);
  }

  @Put('policy')
  @Roles('admin')
  async updatePolicy(
    @CurrentUser('id') userId: string,
    @Body() dto: UpdateQuotaPolicyDto,
  ) {
    return this.usageService.updatePolicy(dto, userId);
  }

  @Put('policy/:userId')
  @Roles('admin')
  async updatePolicyForUser(
    @Param('userId') targetUserId: string,
    @Body() dto: UpdateQuotaPolicyDto,
  ) {
    return this.usageService.updatePolicyForTargetUser(dto, targetUserId);
  }

  @Post('reset')
  @Roles('admin')
  async resetPeriod(@CurrentUser('id') userId: string) {
    if (!this.authConfig?.ENABLE_DEMO_ENDPOINTS) {
      throw new ForbiddenException('Demo endpoints are disabled in this environment.');
    }
    return this.usageService.resetPeriodForDemo(userId);
  }
}

