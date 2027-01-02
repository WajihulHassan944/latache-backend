import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, Length, MaxLength } from 'class-validator';
import { SupportTicketParamDto } from './support.dto';
import { AI_LANGUAGES, type AiLanguage } from '../ticket-ai.service';

const trim = ({ value }: { value: unknown }): unknown => (typeof value === 'string' ? value.trim() : value);
const LANGUAGES = Object.keys(AI_LANGUAGES);

export class SupportMessageParamDto extends SupportTicketParamDto {
  @ApiProperty()
  @IsString()
  @Length(1, 40)
  messageId!: string;
}

export class AiLanguageDto {
  @ApiProperty({ enum: LANGUAGES })
  @IsIn(LANGUAGES)
  language!: AiLanguage;
}

export class DraftReplyDto {
  @ApiPropertyOptional({ description: 'What the agent wants to say, in any language.', maxLength: 2000 })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(2000)
  points?: string;
}

export class SaveReplyDto {
  @ApiProperty({ example: 'Refund timing' })
  @Transform(trim)
  @IsString()
  @Length(2, 120)
  title!: string;

  @ApiProperty({ description: "[name] becomes the user's first name.", example: 'Hello [name], ...' })
  @Transform(trim)
  @IsString()
  @Length(2, 4000)
  body!: string;
}
