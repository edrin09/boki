import { Global, Module } from '@nestjs/common'
import { JwtModule } from '@nestjs/jwt'
import { TypeOrmModule } from '@nestjs/typeorm'
import { User } from '../../entities/user.entity'
import { Company } from '../../entities/company.entity'
import { UserCompany } from '../../entities/user-company.entity'
import { SysLoginLog } from '../../entities/sys-login-log.entity'
import { SysAuthSession } from '../../entities/sys-auth-session.entity'
import { SysLoginIpGuard } from '../../entities/sys-login-ip-guard.entity'
import { AuthService } from './auth.service'
import { AuthIdentityService } from './auth-identity.service'
import { LoginIpGuardService } from './login-ip-guard.service'
import { TotpService } from './totp.service'
import { AuthController } from './auth.controller'
import { JwtStrategy } from './jwt.strategy'
import { getJwtExpiresIn, getJwtSecret } from '../../config/jwt.config'

@Global()
@Module({
  imports: [
    TypeOrmModule.forFeature([User, Company, UserCompany, SysLoginLog, SysAuthSession, SysLoginIpGuard]),
    JwtModule.registerAsync({
      global: true,
      useFactory: () => ({
        secret: getJwtSecret(),
        signOptions: {
          expiresIn: getJwtExpiresIn() as any,
        },
      }),
    }),
  ],
  controllers: [AuthController],
  providers: [AuthService, AuthIdentityService, LoginIpGuardService, TotpService, JwtStrategy],
  exports: [AuthService, AuthIdentityService, LoginIpGuardService, TotpService, JwtModule],
})
export class AuthModule {}
