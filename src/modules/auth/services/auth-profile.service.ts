import { Injectable, UnauthorizedException } from '@nestjs/common';
import type { UserRole } from '../../../common/enums/user-role.enum';
import { serializeUser, type PublicUser } from '../../../common/utils/user.util';
import { success, type SuccessEnvelope } from '../auth-response';
import type { UpdateProfileDto } from '../dto';
import { AuthRepository } from '../repositories/auth.repository';
import { LocaleService } from '../../localization/locale.service';
import { AuthRoleService } from './auth-role.service';
import { NameChangesService } from '../../name-changes/name-changes.service';

@Injectable()
export class AuthProfileService {
  constructor(
    private readonly repository: AuthRepository,
    private readonly locales: LocaleService,
    private readonly roles: AuthRoleService,
    private readonly nameChanges: NameChangesService,
  ) {}

  async me(
    userId: number,
    activeRole?: UserRole,
  ): Promise<SuccessEnvelope<{ user: PublicUser; profiles: unknown }>> {
    const user = await this.repository.findUserById(userId);
    if (!user || user.deletedAt) throw new UnauthorizedException('Account not found');
    const profiles = await this.roles.profileStates(userId);
    return success(
      { user: serializeUser(user, activeRole), profiles },
      'Authenticated profile retrieved.',
    );
  }

  async update(
    userId: number,
    dto: UpdateProfileDto,
    activeRole?: UserRole,
  ): Promise<SuccessEnvelope<{ user: PublicUser }>> {
    if (dto.preferredLanguage !== undefined) {
      dto.preferredLanguage = this.locales.requireSupported(dto.preferredLanguage);
    }
    // Name changes are logged; an approved Tasker's new name waits for admin approval.
    const name = await this.nameChanges.intercept(userId, { firstName: dto.firstName, lastName: dto.lastName });
    const { firstName: _firstName, lastName: _lastName, ...rest } = dto;
    const user = await this.repository.updateUser(userId, { ...rest, ...name.apply } as UpdateProfileDto);
    return success(
      { user: serializeUser(user, activeRole), nameChangeRequested: name.requested },
      name.requested
        ? 'Profile updated. Your new name will show once an admin approves it.'
        : 'Profile updated successfully.',
    );
  }
}
