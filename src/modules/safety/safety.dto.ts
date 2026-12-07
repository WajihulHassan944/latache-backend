import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsIn, IsInt, IsLatitude, IsLongitude, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export const SAFETY_CATEGORIES = [
  'unsafe',
  'harassment',
  'injury',
  'property_damage',
  'theft',
  'other',
] as const;
export type SafetyCategory = (typeof SAFETY_CATEGORIES)[number];

export const SAFETY_STATUSES = ['open', 'acknowledged', 'resolved'] as const;
export type SafetyStatus = (typeof SAFETY_STATUSES)[number];

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class CreateSafetyReportDto {
  @ApiProperty({ enum: SAFETY_CATEGORIES })
  @IsIn(SAFETY_CATEGORIES)
  category!: SafetyCategory;

  @ApiPropertyOptional({ maxLength: 2000, description: 'What happened (optional).' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(2000)
  message?: string;

  @ApiPropertyOptional({ description: 'Sent only when the reporter chose to share their location.' })
  @IsOptional()
  @Type(() => Number)
  @IsLatitude()
  lat?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsLongitude()
  lng?: number;
}

export class SafetyReportsQueryDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
  @ApiPropertyOptional({ enum: SAFETY_STATUSES }) @IsOptional() @IsIn(SAFETY_STATUSES) status?: SafetyStatus;
}

export class UpdateSafetyReportDto {
  @ApiPropertyOptional({ enum: SAFETY_STATUSES })
  @IsOptional()
  @IsIn(SAFETY_STATUSES)
  status?: SafetyStatus;

  @ApiPropertyOptional({ maxLength: 2000, description: 'Internal note, never shown to the reporter.' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(2000)
  adminNote?: string;
}
