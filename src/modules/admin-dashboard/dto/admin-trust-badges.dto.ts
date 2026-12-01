import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsArray, IsIn, IsInt, IsNumber, IsOptional, Max, Min, ValidateNested } from 'class-validator';
import { TRUST_BADGE_CODES, type TrustBadgeCode } from '../../taskers/trust-badges.util';

export class TrustBadgeInputDto {
  @IsIn(TRUST_BADGE_CODES)
  code!: TrustBadgeCode;

  @ApiPropertyOptional({ description: 'fast_response: minutes shown to customers ("Responds within ...").' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10_080)
  responseMinutes?: number;

  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) @Max(5) rating?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) reviewsCount?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(100) completionRate?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) completedTasks?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(100) years?: number;
}

export class AdminTrustBadgesUpdateDto {
  @ApiPropertyOptional({
    type: [TrustBadgeInputDto],
    nullable: true,
    description: 'The badges customers see. Send null to go back to the automatically computed badges.',
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => TrustBadgeInputDto)
  override?: TrustBadgeInputDto[] | null;
}
