import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ObservabilityService } from './observability.service';
import { ObservabilityController } from './observability.controller';
import { CostAnomalyService } from './cost-anomaly.service';
import { SloService } from './slo.service';
import { ProvidersModule } from '../providers/providers.module';

@Module({
  imports: [ConfigModule, ProvidersModule],
  controllers: [ObservabilityController],
  providers: [ObservabilityService, CostAnomalyService, SloService],
  exports: [ObservabilityService, CostAnomalyService, SloService],
})
export class ObservabilityModule {}
