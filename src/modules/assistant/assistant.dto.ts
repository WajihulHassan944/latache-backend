import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsIn, IsOptional, IsString, Length } from 'class-validator';

const trim = ({ value }: { value: unknown }): unknown => (typeof value === 'string' ? value.trim() : value);

export class AssistantMessageDto {
  @ApiProperty({ example: 'When will I get my refund?', maxLength: 2000 })
  @Transform(trim)
  @IsString()
  @Length(1, 2000)
  message!: string;
}

export class SaveArticleDto {
  @ApiProperty({ example: 'How refunds work' })
  @Transform(trim)
  @IsString()
  @Length(3, 255)
  title!: string;

  @ApiProperty({ description: 'Plain text. Leave an empty line between topics.' })
  @Transform(trim)
  @IsString()
  @Length(10, 30_000)
  body!: string;

  @ApiProperty({ enum: ['all', 'customer', 'tasker'] })
  @IsIn(['all', 'customer', 'tasker'])
  audience!: 'all' | 'customer' | 'tasker';

  @ApiProperty()
  @IsBoolean()
  isPublished!: boolean;
}

export class AssistantFeedbackDto {
  @ApiProperty()
  @IsBoolean()
  helpful!: boolean;
}

export class AssistantInsightsQueryDto {
  @ApiPropertyOptional({ enum: [7, 30, 90], default: 30 })
  @IsOptional()
  @Type(() => Number)
  @IsIn([7, 30, 90])
  days?: number;
}
