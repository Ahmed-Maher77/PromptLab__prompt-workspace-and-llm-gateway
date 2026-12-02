import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { ApiKeysService } from './api-keys.service';
import { IssueServiceKeyDto, RotateServiceKeyDto } from './dto/api-keys.dto';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';

@Controller('api-keys')
@Roles('admin')
export class ApiKeysController {
  constructor(private readonly apiKeysService: ApiKeysService) {}

  @Post()
  issueKey(
    @Body() dto: IssueServiceKeyDto,
    @CurrentUser('id') adminUserId: string,
  ) {
    return this.apiKeysService.issueKey(dto, adminUserId);
  }

  @Get()
  listKeys(@Query('serviceName') serviceName?: string) {
    return this.apiKeysService.listKeys(serviceName);
  }

  @Post(':id/rotate')
  rotateKey(
    @Param('id') id: string,
    @Body() dto: RotateServiceKeyDto,
    @CurrentUser('id') adminUserId: string,
  ) {
    return this.apiKeysService.rotateKey(id, dto, adminUserId);
  }

  @Post(':id/revoke')
  revokeKey(@Param('id') id: string) {
    return this.apiKeysService.revokeKey(id);
  }
}
