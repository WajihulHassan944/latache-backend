import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService, type JwtSignOptions } from '@nestjs/jwt';
import { AccountStatus } from '../../../common/enums/account-status.enum';
import { ADMINISTRATIVE_ROLES, UserRole } from '../../../common/enums/user-role.enum';
import type { AccessTokenPayload } from '../../../common/types/jwt-payload';
import { generateOpaqueToken, hashOpaqueToken } from '../../../common/utils/crypto.util';
import { hasUserRole, userRoles } from '../../../common/utils/user-role.util';
import { PrismaService } from '../../../database/prisma.service';
import type { Prisma, User } from '../../../generated/prisma/client';
import { AuthRepository } from '../repositories/auth.repository';
import { AuthSessionsRepository } from '../repositories/auth-sessions.repository';

/** Maximum simultaneously active sessions per account; the least recently used are revoked beyond this. */
const MAX_ACTIVE_SESSIONS = 10;

export interface SessionMetadata {
  device?: string;
  deviceId?: string;
  deviceName?: string;
  ipAddress?: string;
  userAgent?: string;
}

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  tokenType: 'Bearer';
}

@Injectable()
export class AuthTokenService {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly users: AuthRepository,
    private readonly sessions: AuthSessionsRepository,
  ) {}

  async issue(
    user: User,
    metadata: SessionMetadata = {},
    transaction?: Prisma.TransactionClient,
    activeRole?: UserRole,
  ): Promise<AuthTokens> {
    if (!this.canUseTokens(user)) {
      throw new UnauthorizedException('Account cannot create an authentication session');
    }
    const selectedRole = activeRole ?? (user.role as UserRole);
    if (!hasUserRole(user, selectedRole)) {
      throw new UnauthorizedException('Selected role is not enabled for this account');
    }
    const refreshToken = generateOpaqueToken();
    await this.supersedeDeviceSessions(user.id, selectedRole, metadata, transaction);
    const session = await this.sessions.create(
      {
        userId: user.id,
        tokenHash: hashOpaqueToken(refreshToken),
        device: metadata.device ?? null,
        deviceId: metadata.deviceId ?? null,
        deviceName: metadata.deviceName ?? null,
        ipAddress: metadata.ipAddress?.slice(0, 64) ?? null,
        userAgent: metadata.userAgent?.slice(0, 512) ?? null,
        activeRole: selectedRole,
        lastUsedAt: new Date(),
        expiresAt: this.refreshExpiry(),
      },
      transaction,
    );
    await this.sessions.enforceActiveCap(user.id, MAX_ACTIVE_SESSIONS, transaction);

    return {
      accessToken: await this.signAccessToken(user, session.id, selectedRole),
      refreshToken,
      tokenType: 'Bearer',
    };
  }

  /**
   * Shape-compatible tokens that grant nothing: no session row backs them, so
   * every guarded route and /auth/refresh rejects them. Used when a signup must
   * first prove email ownership for an already-verified account.
   */
  inertVerificationTokens(): AuthTokens {
    return { accessToken: generateOpaqueToken(), refreshToken: generateOpaqueToken(), tokenType: 'Bearer' };
  }

  async issueVerificationSession(
    user: User,
    metadata: SessionMetadata = {},
    transaction?: Prisma.TransactionClient,
    pendingRole: UserRole = UserRole.Customer,
  ): Promise<AuthTokens> {
    if (
      user.deletedAt ||
      user.isVerified ||
      user.accountStatus !== AccountStatus.PendingVerification ||
      user.onboardingStatus !== this.pendingVerificationOnboardingStatus(pendingRole)
    ) {
      throw new UnauthorizedException('Account cannot create a verification session');
    }

    const refreshToken = generateOpaqueToken();
    await this.supersedeDeviceSessions(user.id, pendingRole, metadata, transaction);
    const session = await this.sessions.create(
      {
        userId: user.id,
        tokenHash: hashOpaqueToken(refreshToken),
        device: metadata.device ?? null,
        deviceId: metadata.deviceId ?? null,
        deviceName: metadata.deviceName ?? null,
        ipAddress: metadata.ipAddress?.slice(0, 64) ?? null,
        userAgent: metadata.userAgent?.slice(0, 512) ?? null,
        activeRole: pendingRole,
        lastUsedAt: new Date(),
        expiresAt: this.refreshExpiry(),
      },
      transaction,
    );
    await this.sessions.enforceActiveCap(user.id, MAX_ACTIVE_SESSIONS, transaction);

    return {
      accessToken: await this.signAccessToken(user, session.id, pendingRole, true),
      refreshToken,
      tokenType: 'Bearer',
    };
  }

  async refresh(refreshToken: string, metadata: SessionMetadata = {}): Promise<AuthTokens> {
    const tokenHash = hashOpaqueToken(refreshToken);

    const outcome = await this.prisma.$transaction(
      async (transaction: Prisma.TransactionClient) => {
        const stored = await this.sessions.lockByHash(tokenHash, transaction);
        if (!stored) return { kind: 'invalid' as const };

        if (stored.revokedAt) {
          await this.sessions.revokeAll(stored.userId, transaction);
          return { kind: 'reused' as const };
        }
        if (stored.expiresAt.getTime() <= Date.now()) {
          await transaction.refreshToken.update({
            where: { id: stored.id },
            data: { revokedAt: new Date() },
          });
          return { kind: 'expired' as const };
        }

        const user = await this.users.findUserByIdForUpdate(stored.userId, transaction);
        if (!user || !this.canUseTokens(user)) {
          if (user) await this.sessions.revokeAll(user.id, transaction);
          return { kind: 'account' as const };
        }

        const replacement = generateOpaqueToken();
        const replacementHash = hashOpaqueToken(replacement);
        const replacementSession = await this.sessions.create(
          {
            userId: user.id,
            tokenHash: replacementHash,
            device: metadata.device ?? stored.device,
            deviceId: metadata.deviceId ?? stored.deviceId,
            deviceName: metadata.deviceName ?? stored.deviceName,
            ipAddress: metadata.ipAddress?.slice(0, 64) ?? stored.ipAddress,
            userAgent: metadata.userAgent?.slice(0, 512) ?? stored.userAgent,
            activeRole: this.resolveRefreshRole(user, stored.activeRole),
            lastUsedAt: new Date(),
            expiresAt: this.refreshExpiry(),
          },
          transaction,
        );

        await transaction.refreshToken.update({
          where: { id: stored.id },
          data: {
            revokedAt: new Date(),
            replacedByTokenHash: replacementHash,
            lastUsedAt: new Date(),
          },
        });

        return {
          kind: 'success' as const,
          tokens: {
            accessToken: await this.signAccessToken(
              user,
              replacementSession.id,
              this.resolveRefreshRole(user, replacementSession.activeRole),
              this.pendingVerificationRole(user) !== null,
            ),
            refreshToken: replacement,
            tokenType: 'Bearer' as const,
          },
        };
      },
    );

    if (outcome.kind === 'invalid') throw new UnauthorizedException('Refresh token is invalid');
    if (outcome.kind === 'reused') throw new UnauthorizedException('Refresh token reuse detected');
    if (outcome.kind === 'expired') throw new UnauthorizedException('Refresh token has expired');
    if (outcome.kind === 'account')
      throw new UnauthorizedException('Account cannot use this session');
    return outcome.tokens;
  }

  private async supersedeDeviceSessions(
    userId: number,
    role: UserRole,
    metadata: SessionMetadata,
    transaction?: Prisma.TransactionClient,
  ): Promise<void> {
    // Only a real client-supplied deviceId identifies a device (the mobile
    // apps send one). Browsers don't, and a user-agent string is shared by
    // everyone on the same browser version: matching on it made two people
    // signed in to one account (e.g. the super admin from two offices) log
    // each other out on every login. Web sessions are bounded by
    // MAX_ACTIVE_SESSIONS instead.
    if (!metadata.deviceId) return;
    await this.sessions.revokeSameDevice(
      userId,
      role,
      {
        deviceId: metadata.deviceId,
        userAgent: metadata.userAgent?.slice(0, 512) ?? null,
        device: metadata.device ?? null,
      },
      transaction,
    );
  }

  private canUseTokens(user: User): boolean {
    // Registration sessions must remain refreshable while the account is
    // pending email verification; otherwise a user whose short-lived access
    // token expires cannot complete POST /auth/verify-email.
    return Boolean(
      !user.deletedAt &&
        user.accountStatus !== AccountStatus.Suspended &&
        user.accountStatus !== AccountStatus.Deactivated,
    );
  }

  private signAccessToken(
    user: User,
    sessionId: number,
    role: UserRole,
    allowPendingVerification = false,
  ): Promise<string> {
    if (
      !hasUserRole(user, role) &&
      !(allowPendingVerification && this.pendingVerificationRole(user) === role)
    ) {
      throw new UnauthorizedException('Selected role is no longer enabled for this account');
    }
    const payload: AccessTokenPayload = {
      sub: user.id,
      id: user.id,
      role,
      roles: userRoles(user),
      permissions: user.permissions,
      sessionId,
      isVerified: user.isVerified,
      isAdmin: ADMINISTRATIVE_ROLES.includes(role),
    };

    return this.jwt.signAsync(payload, {
      secret: this.accessSecret(role),
      expiresIn: this.config.get<string>(
        'auth.accessTokenExpiresIn',
        '1d',
      ) as JwtSignOptions['expiresIn'],
    });
  }

  private resolveRefreshRole(user: User, storedRole: string | null): UserRole {
    const candidate = (storedRole || user.role) as UserRole;
    if (this.pendingVerificationRole(user) === candidate) {
      return candidate;
    }
    if (!hasUserRole(user, candidate)) {
      throw new UnauthorizedException('Session role is no longer enabled for this account');
    }
    return candidate;
  }

  /** The role a not-yet-verified account is pending, if any; null once verified or for any other state. */
  private pendingVerificationRole(user: User): UserRole | null {
    if (
      user.deletedAt ||
      user.isVerified ||
      user.accountStatus !== AccountStatus.PendingVerification
    ) {
      return null;
    }
    if (user.onboardingStatus === 'pending_customer_verification') return UserRole.Customer;
    if (user.onboardingStatus === 'pending_tasker_verification') return UserRole.Tasker;
    return null;
  }

  private pendingVerificationOnboardingStatus(role: UserRole): string {
    return role === UserRole.Tasker ? 'pending_tasker_verification' : 'pending_customer_verification';
  }

  private accessSecret(role: UserRole): string {
    if (ADMINISTRATIVE_ROLES.includes(role)) {
      return this.config.getOrThrow<string>('auth.adminJwtSecret');
    }
    return this.config.getOrThrow<string>('auth.jwtSecret');
  }

  private refreshExpiry(): Date {
    const days = this.config.get<number>('auth.refreshTokenExpiresInDays', 30);
    return new Date(Date.now() + days * 86_400_000);
  }
}
