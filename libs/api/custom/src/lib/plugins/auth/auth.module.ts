import { ApiCoreDataAccessModule } from '@nestled-template/api/core/data-access'
import { Module } from '@nestjs/common'
import { HttpModule } from '@nestjs/axios'
import { JwtModule } from '@nestjs/jwt'
import { PassportModule } from '@nestjs/passport'
import { AuthService } from './auth.service'
import { SessionService } from './session.service'
import { JwtStrategy } from './strategies/jwt.strategy'
import { AuthResolver } from './auth.resolver'
import { UserExtensionResolver } from './user-extension.resolver'
import { OAuthService } from './oauth.service'
import { OAuthController } from './oauth.controller'
import { EmailIntegrationModule } from '@nestled-template/api/integrations'
import { SecurityEventsModule } from '../security'
import { ApiTokensModule } from '../api-tokens/api-tokens.module'
import {
  createThrottlerStorage,
  EmailHygieneService,
  SignupFormTrapService,
  TurnstileService,
} from './signup-protection'
import { hasLoginThrottle } from '@nestled-template/api/utils'
import { UnverifiedAccountCleanupService } from './unverified-accounts'
import { ThrottlerModule } from '@nestjs/throttler'
import { ConfigModule, ConfigService } from '@nestjs/config'
import { PlatformAccessControlModule } from '../access-control'

@Module({
  imports: [
    ApiCoreDataAccessModule,
    EmailIntegrationModule,
    SecurityEventsModule,
    ApiTokensModule,
    PlatformAccessControlModule,
    PassportModule.register({ defaultStrategy: 'jwt' }),
    HttpModule,
    JwtModule.register({
      secret: process.env['JWT_SECRET'],
    }),
    // Two named throttlers. `signup` applies wherever GqlThrottlerGuard (or the MCP OAuth routes'
    // ThrottlerGuard) is declared: register, resendVerificationEmail, forgotPassword, and the MCP
    // client registration and authorization. `login` applies only to operations marked
    // @LoginThrottle() (login, forgotPassword). Note for downstream: a throttler added here applies
    // to every guarded operation unless it skips them, since the guard evaluates every throttler.
    //
    // Counts live in Redis when REDIS_URL is set, so a deploy does not reset them and every
    // instance shares them; without it (local development, unit tests) they live in memory.
    ThrottlerModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const throttle = config.getOrThrow<{ enabled: boolean; ttlSeconds: number; limit: number }>(
          'signupProtection.throttle',
        )
        const login = config.get<{ enabled: boolean; ttlSeconds: number; limit: number }>(
          'signupProtection.loginThrottle',
        ) ?? { enabled: false, ttlSeconds: 900, limit: 10 }
        return {
          throttlers: [
            {
              name: 'signup',
              ttl: throttle.ttlSeconds * 1000, // config is seconds; throttler wants milliseconds
              limit: throttle.limit,
              skipIf: () => !throttle.enabled,
            },
            {
              name: 'login',
              ttl: login.ttlSeconds * 1000,
              limit: login.limit,
              skipIf: context => !login.enabled || !hasLoginThrottle(context),
            },
          ],
          storage: createThrottlerStorage(),
        }
      },
    }),
  ],
  exports: [AuthService, OAuthService, SessionService],
  providers: [
    AuthService,
    SessionService,
    OAuthService,
    AuthResolver,
    UserExtensionResolver,
    JwtStrategy,
    TurnstileService,
    EmailHygieneService,
    SignupFormTrapService,
    UnverifiedAccountCleanupService,
  ],
  controllers: [OAuthController],
})
export class AuthModule {}
