import { DynamicModule, Module } from '@nestjs/common'
import { APP_GUARD, APP_INTERCEPTOR, DiscoveryModule } from '@nestjs/core'
import { ConfigModule } from '@nestjs/config'
import { TypeOrmModule } from '@nestjs/typeorm'
import { ThrottlerModule } from '@nestjs/throttler'
import { getThrottleLimit, getThrottleTtlMs } from '../config/security.config'
import { AppThrottlerGuard } from '../common/guards/app-throttler.guard'
import { buildDatabaseOptions } from '../config/database.config'
import { GlobalAuthGuard } from '../common/guards/global-auth.guard'
import { PermissionsGuard } from '../common/guards/permissions.guard'
import { RolesGuard } from '../common/guards/roles.guard'
import { RoutePolicyScannerService } from '../common/guards/route-policy-scanner.service'
import { SeedService } from '../db/seed.service'
import { Permission } from '../entities/permission.entity'
import { Role } from '../entities/role.entity'
import { User } from '../entities/user.entity'
import { Account } from '../entities/account.entity'
import { Company } from '../entities/company.entity'
import { UserCompany } from '../entities/user-company.entity'
import { AuthModule } from './auth/auth.module'
import { AccountsModule } from './accounts/accounts.module'
import { PartnersModule } from './partners/partners.module'
import { VouchersModule } from './vouchers/vouchers.module'
import { InitialBalanceModule } from './initial-balance/initial-balance.module'
import { BooksModule } from './books/books.module'
import { ClosingModule } from './closing/closing.module'
import { PeriodModule } from './period/period.module'
import { SystemModule } from './system/system.module'
import { SetupModule } from './setup/setup.module'
import { MetaModule } from './meta/meta.module'
import { AiBridgeModule } from './ai-bridge/ai-bridge.module'
import { McpModule } from './mcp/mcp.module'
import { ApprovalModule } from './approval/approval.module'
import { ReportsModule } from './reports/reports.module'
import { TaxModule } from './tax/tax.module'
import { CompanyReposModule } from '../common/company/company-repos.module'
import { DataScopeModule } from '../common/company/data-scope.module'
import { CompanyScopeInterceptor } from '../common/company/company-scope.interceptor'
import { PluginsModule } from '../plugins/plugins.module'
import { VaultModule } from '../vault/vault.module'
import { AuxModule } from './auxiliary/auxiliary.module'

/** 内核模块（迁移完成后只保留记账底座与系统管理） */
const CORE_MODULES = [
  SetupModule,
  // 辅助核算维度注册表与统一读写服务（@Global，供凭证/账簿/期初/报表/归档复用）
  AuxModule,
  // Vault 必须在 AuthModule 之前：启动时的密钥加载与旧库转换都在内核完成，
  // 这里只保留公开的加密状态查询接口。
  VaultModule,
  AuthModule,
  AccountsModule,
  PartnersModule,
  VouchersModule,
  InitialBalanceModule,
  BooksModule,
  // 会计期间（结账/反结账）：期间锁与结转解耦，是凭证写入的总闸门
  PeriodModule,
  // 期末结转损益（内核功能：每月月末把损益类科目余额转入本年利润）
  ClosingModule,
  SystemModule,
  // /api/meta：应用身份与联系方式（根 .env → 桌面 sidecar env / ConfigModule），
  // 前端登录页署名等消费；无数据库依赖，必须排在最前尽快就绪
  MetaModule,
  // AI 操作中间层内核（协议 / 动作注册表 / 一次性令牌 / 草稿闸门）。
  // @Global()：插件在 onModuleInit 里注册动作，内核不反向依赖任何插件。
  AiBridgeModule,
  // 只读 MCP 服务：/api/mcp（JSON-RPC），把查账/余额/凭证查询暴露给外部 AI 客户端
  McpModule,
  // 审批矩阵（IC-09 / GAP-12）：规则/记录与审批链推进服务，供 hr 插件报销单/借款单接入
  ApprovalModule,
  // 法定报表（RP-08）/ 报表附注（GAP-16）/ 正式导出（RP-07）/ 年度归档（AU-08）
  ReportsModule,
  // 税务（P6 GAP-13）：增值税底稿、附加税计提、税款缴纳凭证与税务配置
  TaxModule,
]

@Module({})
export class AppModule {
  /**
   * 创建应用根模块。
   *
   * @param pluginModules  已启用插件的 Nest 模块（按依赖顺序）
   * @param pluginEntities 已安装插件的 TypeORM 实体（含已停用，避免同步时误删表）
   */
  static register(pluginModules: any[] = [], pluginEntities: any[] = []): DynamicModule {
    return {
      module: AppModule,
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          // 应用身份与联系方式的统一源在仓库根 .env；桌面 sidecar 由桌面壳
          // 经 spawn env 注入（见 desktop/shell/BackendProcess.cs），此处按 cwd 逐级回退
          envFilePath: ['.env.local', '.env', '../.env'],
          ignoreEnvFile: false,
        }),
        TypeOrmModule.forRootAsync({
          imports: [ConfigModule],
          useFactory: () => buildDatabaseOptions(pluginEntities),
        }),
        TypeOrmModule.forFeature([Permission, Role, User, Account, Company, UserCompany]),
        ThrottlerModule.forRoot({
          throttlers: [
            {
              name: 'default',
              ttl: () => getThrottleTtlMs(),
              limit: () => getThrottleLimit(),
            },
          ],
          errorMessage: '请求过于频繁，请稍后再试',
        }),
        DiscoveryModule,
        CompanyReposModule,
        DataScopeModule,
        ...CORE_MODULES,
        PluginsModule,
        ...pluginModules,
      ],
      providers: [
        // SE-03：限流守卫最先执行，超限直接 429 RATE_LIMITED
        { provide: APP_GUARD, useClass: AppThrottlerGuard },
        { provide: APP_GUARD, useClass: GlobalAuthGuard },
        { provide: APP_GUARD, useClass: PermissionsGuard },
        // 注意：RolesGuard 此前未注册，导致 @RequireRoles('admin') 形同虚设
        { provide: APP_GUARD, useClass: RolesGuard },
        // 多公司隔离：守卫通过后写入公司上下文
        { provide: APP_INTERCEPTOR, useClass: CompanyScopeInterceptor },
        SeedService,
        RoutePolicyScannerService,
      ],
    }
  }
}
