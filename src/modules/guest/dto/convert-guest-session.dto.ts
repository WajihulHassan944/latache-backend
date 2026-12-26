import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, Length } from 'class-validator';

export class ConvertGuestSessionDto {
  @ApiPropertyOptional({
    description:
      'The raw guest token previously issued by POST /guest/token. Ownership of the token is the only proof required to link its session to the now-authenticated account; the converted account itself is always the caller, never a client-supplied ID. Omit it on the website, where the token is read from the HttpOnly cookie.',
    minLength: 64,
    maxLength: 256,
  })
  @IsOptional()
  @IsString()
  @Length(64, 256)
  guestToken?: string;
}
