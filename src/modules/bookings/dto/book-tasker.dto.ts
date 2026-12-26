import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  Max,
  IsOptional,
  IsString,
  Length,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { IsClockTime } from '../../../common/validators/is-clock-time.validator';
import { IsWithinMorocco } from '../../../common/validators/is-within-morocco.validator';
import { IsDateOnly } from '../../../common/validators/is-date-only.validator';
import { FileMetadataDto } from '../../taskers/dto/file-metadata.dto';
import { ApiPropertyOptional } from '@nestjs/swagger';

export class BookingLocationDto {
  @IsString()
  @Length(1, 255)
  label!: string;

  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  @IsWithinMorocco('lng')
  lat!: number;

  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  lng!: number;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  city?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  area?: string;
}

export class BookingDetailsDto {
  @IsString()
  @Length(1, 500)
  venueAddress!: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  apartmentSuite?: string;

  @IsString()
  @Length(1, 5000)
  description!: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => FileMetadataDto)
  attachments?: FileMetadataDto[];
}

export class BookTaskerDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  taskerId!: number;

  @IsString()
  @Length(1, 120)
  serviceSlug!: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  serviceOptionId?: number;

  @IsOptional()
  @IsIn(['stripe', 'wallet', 'cash'])
  @ApiPropertyOptional({
    enum: ['stripe', 'wallet', 'cash'],
    nullable: true,
    description:
      'Optional. Omit to choose the payment method after the Tasker accepts (POST /bookings/:id/complete-payment); the booking then has paymentSource null. Cash is paid directly to the Tasker and later requires an explicit, idempotent physical-collection confirmation.',
  })
  paymentSource?: 'stripe' | 'wallet' | 'cash';

  @IsOptional()
  @IsString()
  @Length(3, 255)
  stripePaymentMethodId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100000)
  tipAmount?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100000)
  donationAmount?: number;

  @IsOptional()
  @IsBoolean()
  donationDropoffRequested?: boolean;

  @ValidateNested()
  @Type(() => BookingLocationDto)
  location!: BookingLocationDto;

  @IsDateOnly()
  date!: string;

  @IsClockTime()
  time!: string;

  @ValidateNested()
  @Type(() => BookingDetailsDto)
  bookingDetails!: BookingDetailsDto;

  @ApiPropertyOptional({
    description:
      'Id of an accepted custom-time request for this exact tasker/service/date/time. Skips the open-slot match for this one booking and marks the request fulfilled.',
  })
  @IsOptional()
  @IsString()
  @Length(1, 40)
  customTimeRequestId?: string;

  @ApiPropertyOptional({
    description:
      'Inferred by default: a date/time matching an open listed slot books that slot; any other time becomes ' +
      'a custom-time request (isCustomTime=true) the Tasker accepts or rejects like any pending booking. ' +
      'Send false to require an open listed slot instead (409 when there is none).',
  })
  @IsOptional()
  @IsBoolean()
  customTime?: boolean;

  @ApiPropertyOptional({
    description:
      'Estimated job length in minutes (60-720). When sent, `time` may be any start inside the Tasker open hours: ' +
      'only that range is booked and the rest of the window stays open. A range that does not fit the open hours ' +
      'becomes a custom-time request the Tasker accepts or rejects.',
    minimum: 60,
    maximum: 720,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(60)
  @Max(720)
  durationMinutes?: number;
}
