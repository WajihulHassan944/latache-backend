import { NameChangesCoreModule } from '../name-changes/name-changes.module';
import { IpGeolocationService } from './services/ip-geolocation.service';
import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { MailModule } from '../mail/mail.module';
import { UsersModule } from '../users/users.module';
import { RbacCoreModule } from '../rbac/rbac-core.module';
import { AdminAuditModule } from '../admin-audit/admin-audit.module';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { AdminAuthGuard } from './guards/admin-auth.guard';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { OptionalJwtAuthGuard } from './guards/optional-jwt-auth.guard';
import { JwtIdentityGuard } from './guards/jwt-identity.guard';
import { AuthRepository } from './repositories/auth.repository';
import { AuthSessionsRepository } from './repositories/auth-sessions.repository';
import { AuthLoginService } from './services/auth-login.service';
import { AuthPasswordService } from './services/auth-password.service';
import { AuthProfileService } from './services/auth-profile.service';
import { AuthRegistrationService } from './services/auth-registration.service';
import { AuthSessionService } from './services/auth-session.service';
import { AuthTokenService } from './services/auth-token.service';
import { AuthCodeService } from './services/auth-code.service';
import { AuthLockoutService } from './services/auth-lockout.service';
import { AuthRoleService } from './services/auth-role.service';
import { OidcJwtVerifierService } from './services/oidc-jwt-verifier.service';
import { SocialAuthProviderService } from './services/social-auth-provider.service';
import { SocialAuthService } from './services/social-auth.service';
import { TurnstileService } from './services/turnstile.service';

@Module({
  imports: [JwtModule.register({}), UsersModule, MailModule, RbacCoreModule, AdminAuditModule, NameChangesCoreModule],
  controllers: [AuthController],
  providers: [
    AuthService,
    AuthRegistrationService,
    AuthLoginService,
    AuthPasswordService,
    AuthProfileService,
    AuthSessionService,
    IpGeolocationService,
    AuthTokenService,
    AuthCodeService,
    AuthLockoutService,
    AuthRoleService,
    OidcJwtVerifierService,
    SocialAuthProviderService,
    SocialAuthService,
    TurnstileService,
    AuthRepository,
    AuthSessionsRepository,
    JwtIdentityGuard,
    JwtAuthGuard,
    OptionalJwtAuthGuard,
    AdminAuthGuard,
    RolesGuard,
    PermissionsGuard,
  ],
  exports: [
    AuthService,
    AuthCodeService,
    JwtIdentityGuard,
    JwtAuthGuard,
    OptionalJwtAuthGuard,
    AdminAuthGuard,
    RolesGuard,
    PermissionsGuard,
    AuthSessionsRepository,
    AuthRoleService,
    TurnstileService,
    JwtModule,
    UsersModule,
  ],
})
export class AuthModule {}
