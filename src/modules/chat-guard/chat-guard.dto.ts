import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';

export class ChatGuardEventsQueryDto {
  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  userId?: number;

  @ApiPropertyOptional({ enum: ['blocked', 'flagged'] })
  @IsOptional()
  @IsIn(['blocked', 'flagged'])
  action?: 'blocked' | 'flagged';

  @ApiPropertyOptional({ enum: ['true', 'false'], description: 'true = only events nobody has reviewed' })
  @IsOptional()
  @IsIn(['true', 'false'])
  pending?: 'true' | 'false';

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ default: 30, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class ReviewChatGuardEventDto {
  @ApiProperty({ description: 'false = the block was a mistake and stops counting against the user' })
  @IsBoolean()
  upheld!: boolean;
}
