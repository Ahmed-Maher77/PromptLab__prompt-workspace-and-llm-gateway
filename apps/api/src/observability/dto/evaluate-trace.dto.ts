import {
  IsBoolean,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Max,
  Min,
} from 'class-validator';

export class EvaluateTraceDto {
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(5)
  score?: number;

  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(100)
  maxScore?: number;

  @IsOptional()
  @IsString()
  rubric?: string;

  @IsOptional()
  @IsString()
  reasoning?: string;

  @IsOptional()
  @IsObject()
  dimensions?: Record<string, number>;

  @IsOptional()
  @IsString()
  judgeModel?: string;

  @IsOptional()
  @IsString()
  prompt?: string;

  @IsOptional()
  @IsString()
  output?: string;

  @IsOptional()
  @IsBoolean()
  runJudge?: boolean;
}
