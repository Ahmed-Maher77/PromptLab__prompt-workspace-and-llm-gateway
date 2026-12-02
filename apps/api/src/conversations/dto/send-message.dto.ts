import { IsBoolean, IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export class SendMessageDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(32768, { message: 'content must not exceed 32768 characters' })
  content!: string;

  @IsOptional()
  @IsBoolean()
  compressPrompt?: boolean;

  @IsOptional()
  @IsIn(['light', 'moderate', 'aggressive'])
  compressionLevel?: 'light' | 'moderate' | 'aggressive';

  @IsOptional()
  @IsBoolean()
  useSemanticCache?: boolean;
}
