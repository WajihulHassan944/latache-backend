import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsString, Length } from 'class-validator';

export class AdminDisputeMessageDto {
  @ApiProperty({ enum: ['customer', 'tasker', 'both'] })
  @IsIn(['customer', 'tasker', 'both'])
  to!: 'customer' | 'tasker' | 'both';

  @ApiProperty({ example: 'Could you share a photo of the work area, please?' })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(2, 4000)
  body!: string;
}
