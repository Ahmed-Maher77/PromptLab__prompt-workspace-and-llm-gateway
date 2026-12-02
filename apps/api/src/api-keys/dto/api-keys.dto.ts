import {
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  Min,
  MinLength,
} from 'class-validator';
import { API_KEY_SCOPES } from '../../common/auth/api-key-scopes';

export class IssueServiceKeyDto {
  @IsString()
  @MinLength(2)
  serviceName!: string;

  @IsOptional()
  @IsString()
  tenantId?: string;

  /**
   * Optional principal id. It is always placed in the `svc-` namespace (a missing prefix is
   * added) so a service key can never act as, or overwrite, a human user.
   */
  @IsOptional()
  @IsString()
  userId?: string;

  @IsOptional()
  @IsIn(['admin', 'user'])
  role?: 'admin' | 'user';

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @IsIn(API_KEY_SCOPES, { each: true })
  scopes?: string[];

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3650)
  expiresInDays?: number;
}

export class RotateServiceKeyDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3650)
  expiresInDays?: number;
}
