import { Injectable, Logger } from '@nestjs/common'
import { InjectRepository } from '@nestjs/typeorm'
import { In, Repository } from 'typeorm'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { Account } from '../entities/account.entity'
import { Permission } from '../entities/permission.entity'
import { Role } from '../entities/role.entity'
import { User } from '../entities/user.entity'
import { Company } from '../entities/company.entity'
import { UserCompany } from '../entities/user-company.entity'
import { SysConfig } from '../entities/sys-config.entity'
import { hashPassword } from '../common/utils/crypto.util'
import { generateStrongPassword, validatePasswordStrength } from '../common/utils/password-policy'
import { findRoleConflicts } from '../common/constants/role-exclusion'
import { ACCOUNT_SEED, CATEGORY_LABELS, KEEP, inferCategory } from './seeds/account.seed'
import { seedDefaultReportItemMaps } from '../common/report/report-item-map.catalog'
import {
  OBSOLETE_PERMISSION_CODES,
  PERMISSION_SEED,
  ROLE_SEED,
  SeedPermissionNode,
} from './seeds/permission.seed'

/** 首次启动时创建的默认公司编码 */
const DEFAULT_COMPANY_CODE = 'DEFAULT'

@Injectable()
export class SeedService {
  private readonly logger = new Logger(SeedService.name)

  constructor(
    @InjectRepository(Permission) private readonly permissionRepo: Repository<Permission>,
    @InjectRepository(Role) private readonly roleRepo: Repository<Role>,
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    @InjectRepository(Account) private readonly accountRepo: Repository<Account>,
    @InjectRepository(Company) private readonly companyRepo: Repository<Company>,
    @InjectRepository(UserCompany) private readonly linkRepo: Repository<UserCompany>,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    // 顺序：权限树 → 增量补权限 → 清理废弃权限 → 增量补角色 → 增量补角色权限。
    // 新增权限码必须先落库，seedRoles 在存量库里增量创建新角色时才能按 code 查到。
    await this.seedPermissions()
    await this.syncPermissions()
    await this.cleanupObsoletePermissions()
    await this.seedRoles()
    await this.syncRolePermissions()

    await this.seedUsers()

    // 多公司：全新库不预置「默认记账公司」，由用户在创建公司流程中自行建立；
    // 仅当存在 company_id 为空的历史数据（老库升级）时才补建默认公司承接
    const company = await this.ensureDefaultCompany()
    if (company) {
      await this.adoptOrphanData(company.id)
      await this.seedAccounts(company.id)
      await this.ensureUserCompanyAccess(company.id)
      await this.restoreCompanyBackup(company)
    }
    await this.ensureReportItemMaps()
  }

  /** RP-03/RP-04：为所有已有公司补齐报表默认映射（幂等，仅补缺失） */
  private async ensureReportItemMaps(): Promise<void> {
    const companies = await this.companyRepo.find()
    for (const c of companies) {
      await seedDefaultReportItemMaps(this.accountRepo.manager, c.id)
    }
  }

  /** 初始化权限树 */
  private async seedPermissions(): Promise<void> {
    const count = await this.permissionRepo.count()
    if (count > 0) return

    let sort = 0
    const saveRecursive = async (nodes: SeedPermissionNode[], parentId: string | null) => {
      for (const node of nodes) {
        sort += 1
        const entity = this.permissionRepo.create({
          code: node.code,
          name: node.name,
          module: node.module,
          type: node.type ?? 'action',
          parentId,
          path: node.path ?? null,
          icon: node.icon ?? null,
          sort: node.sort ?? sort,
          remark: null,
        })
        const saved = await this.permissionRepo.save(entity)
        if (node.children?.length) {
          await saveRecursive(node.children, saved.id)
        }
      }
    }

    await saveRecursive(PERMISSION_SEED, null)
    this.logger.log(`已初始化权限 ${await this.permissionRepo.count()} 条`)
  }

  /**
   * 初始化角色并分配权限。
   *
   * 首次启动创建全部种子角色；存量库按 code 增量创建缺失角色
   * （如 IC-02 新增的 reviewer/bookkeeper），不删除、不改既有角色 code 与自定义权限。
   */
  private async seedRoles(): Promise<void> {
    const existedCount = await this.roleRepo.count()
    const allPermissions = await this.permissionRepo.find()
    const byCode = new Map(allPermissions.map((p) => [p.code, p]))

    let created = 0
    for (const def of ROLE_SEED) {
      const existing = await this.roleRepo.findOne({ where: { code: def.code } })
      if (existing) {
        // IC-02：存量库会计角色保留权限不动，仅把「一人多岗」说明补进 description
        if (
          def.code === 'accountant' &&
          existing.description !== def.description
        ) {
          existing.description = def.description
          await this.roleRepo.save(existing)
          this.logger.warn(
            '存量库角色 accountant 已补充说明：保留一人多岗，可与 reviewer/bookkeeper 配合拆分（与出纳互斥）',
          )
        }
        continue
      }

      const role = this.roleRepo.create({
        code: def.code,
        name: def.name,
        description: def.description,
        isSystem: true,
        permissionCustomized: false,
        sort: def.sort,
      })
      const permissions = def.allPermissions
        ? allPermissions
        : (def.permissions.map((code) => byCode.get(code)).filter(Boolean) as Permission[])
      role.permissions = permissions
      await this.roleRepo.save(role)
      created += 1
      if (existedCount > 0) {
        this.logger.warn(
          `存量库已新建角色 ${def.code}（${def.name}），分配权限 ${permissions.length} 条`,
        )
      }
    }

    if (existedCount === 0) {
      this.logger.log(`已初始化角色 ${await this.roleRepo.count()} 个`)
    } else if (created > 0) {
      this.logger.warn(`存量库增量创建角色 ${created} 个`)
    }
  }

  /**
   * 增量补齐权限：把种子里新增的权限点写入已存在的库。
   *
   * seedPermissions 仅在权限表为空时执行，老库不会自动获得新权限点，
   * 因此按 code 做增量插入（不删除、不改动已有节点）。
   */
  private async syncPermissions(): Promise<void> {
    const existing = await this.permissionRepo.find()
    const byCode = new Map(existing.map((p) => [p.code, p]))
    let added = 0

    const walk = async (nodes: SeedPermissionNode[], parentId: string | null): Promise<void> => {
      for (const node of nodes) {
        let entity = byCode.get(node.code)
        if (!entity) {
          entity = await this.permissionRepo.save(
            this.permissionRepo.create({
              code: node.code,
              name: node.name,
              module: node.module,
              type: node.type ?? 'action',
              parentId,
              path: node.path ?? null,
              icon: node.icon ?? null,
              sort: node.sort ?? 0,
              remark: null,
            }),
          )
          byCode.set(node.code, entity)
          added += 1
        }
        if (node.children?.length) await walk(node.children, entity.id)
      }
    }

    await walk(PERMISSION_SEED, null)
    if (added > 0) this.logger.log(`增量补齐权限 ${added} 条`)
  }

  /**
   * 清理已废弃的权限码（老库升级用）。
   *
   * 典型场景：插件合并后旧权限码（如 ai-voice:use）仍留在库里，
   * 权限树会显示指向不存在菜单的死节点。这里先解绑角色关联再删权限，
   * 避免 join 表留下悬空行。
   */
  private async cleanupObsoletePermissions(): Promise<void> {
    if (!OBSOLETE_PERMISSION_CODES.length) return

    const rows = await this.permissionRepo.find({
      where: { code: In(OBSOLETE_PERMISSION_CODES) },
    })
    if (!rows.length) return

    const ids = rows.map((r) => r.id)

    await this.permissionRepo
      .createQueryBuilder()
      .delete()
      .from('sys_role_permission')
      .where('permission_id IN (:...ids)', { ids })
      .execute()

    await this.permissionRepo.delete(ids)
    this.logger.log(`清理废弃权限 ${ids.length} 条：${rows.map((r) => r.code).join(', ')}`)
  }

  /** 当前种子全部权限码（扁平化） */
  private collectSeedCodes(): string[] {
    const codes: string[] = []
    const walk = (nodes: SeedPermissionNode[]) => {
      for (const n of nodes) {
        codes.push(n.code)
        if (n.children?.length) walk(n.children)
      }
    }
    walk(PERMISSION_SEED)
    return codes
  }

  /**
   * IC-08 增量补齐角色权限（差集 + 自定义标记）。
   *
   * - admin 与未自定义的系统角色：保持「只增不减」补齐种子权限。
   * - 自定义系统角色（permissionCustomized=true）：不再补回被管理员撤销的种子权限，
   *   只补本版本新增的权限码。新增码通过 sys_config 的 seed.permission.codes
   *   快照做差集识别；老库首次无快照时以当前种子码初始化，不补任何旧码。
   */
  private async syncRolePermissions(): Promise<void> {
    const all = await this.permissionRepo.find()
    const byCode = new Map(all.map((p) => [p.code, p]))
    const configRepo = this.dataSource.getRepository(SysConfig)
    const SNAPSHOT_KEY = 'seed.permission.codes'
    const seedCodes = this.collectSeedCodes()

    let knownCodes: string[] | null = null
    const snapshotRow = await configRepo.findOne({ where: { key: SNAPSHOT_KEY } })
    if (snapshotRow?.value) {
      try {
        const parsed = JSON.parse(snapshotRow.value)
        if (Array.isArray(parsed)) knownCodes = parsed.filter((x) => typeof x === 'string')
      } catch {
        knownCodes = null
      }
    }
    // 老库首次无快照：以当前种子码初始化为已知，不补任何「旧」码
    const knownSet = new Set(knownCodes ?? seedCodes)
    const newCodes = new Set(seedCodes.filter((c) => !knownSet.has(c)))
    if (!knownCodes) {
      this.logger.log(`角色权限快照初始化：已记录已知权限码 ${seedCodes.length} 个（不补旧码）`)
    }

    let changed = 0
    const skippedCustom: string[] = []

    for (const def of ROLE_SEED) {
      const role = await this.roleRepo.findOne({
        where: { code: def.code },
        relations: { permissions: true },
      })
      if (!role) continue

      const owned = new Set((role.permissions ?? []).map((p) => p.id))
      const wanted = def.allPermissions
        ? all
        : (def.permissions.map((code) => byCode.get(code)).filter(Boolean) as Permission[])
      const isAdmin = def.code === 'admin'
      const isCustom = !isAdmin && Boolean(role.permissionCustomized)
      const candidates = isCustom ? wanted.filter((p) => newCodes.has(p.code)) : wanted
      const missing = candidates.filter((p) => !owned.has(p.id))

      if (isCustom) {
        const pending = wanted.filter((p) => !owned.has(p.id) && !newCodes.has(p.code))
        if (missing.length) {
          this.logger.warn(
            `角色 ${def.code} 为自定义权限，仅补新增码：${missing.map((p) => p.code).join(', ')}`,
          )
        }
        if (pending.length) {
          skippedCustom.push(`${def.code}（待补：${pending.map((p) => p.code).join(', ')}）`)
        }
      }

      if (missing.length === 0) continue

      role.permissions = [...(role.permissions ?? []), ...missing]
      await this.roleRepo.save(role)
      changed += missing.length
      const missingCodes = missing.map((p) => p.code)
      if (!isCustom) {
        this.logger.warn(`角色 ${def.code} 已补齐种子权限：${missingCodes.join(', ')}`)
      }
      // 存量库升级提示：出纳补 voice:commit（RC-12）等关键增量
      if (def.code === 'cashier' && missingCodes.includes('voice:commit')) {
        this.logger.warn('存量库角色 cashier 已补权限 voice:commit（可上传/查看/确认票据）')
      }
      if (def.code === 'accountant' && missingCodes.includes('voice:commit')) {
        this.logger.warn('存量库角色 accountant 已补权限 voice:commit')
      }
    }

    if (changed > 0) this.logger.log(`增量补齐角色权限 ${changed} 条`)
    if (skippedCustom.length) {
      this.logger.warn(`以下自定义权限系统角色已跳过补回种子权限：${skippedCustom.join('；')}`)
    }

    const snapshotJson = JSON.stringify([...seedCodes].sort())
    if (!snapshotRow) {
      await configRepo.save(configRepo.create({ key: SNAPSHOT_KEY, value: snapshotJson, remark: 'IC-08 已知种子权限码快照' }))
    } else if (snapshotRow.value !== snapshotJson) {
      snapshotRow.value = snapshotJson
      await configRepo.save(snapshotRow)
    }

    await this.reportRoleConflicts()
  }

  /** 存量库互斥角色冲突清单（IC-11）：启动时告警，提醒管理员拆分角色 */
  private async reportRoleConflicts(): Promise<void> {
    const users = await this.userRepo.find({ relations: { roles: true } })
    const hits: string[] = []
    for (const user of users) {
      const conflicts = findRoleConflicts((user.roles ?? []).map((r) => r.code))
      if (!conflicts.length) continue
      const pairs = conflicts.map((c) => `${c.roleA}↔${c.roleB}`).join('、')
      hits.push(`${user.username}（${pairs}）`)
    }
    if (hits.length) {
      this.logger.warn(
        `互斥角色冲突清单（单用户账套可确认保留，建议尽快拆分）：${hits.join('；')}`,
      )
    }
  }

  /**
   * 确保存在记账公司。
   *
   * 已有公司直接返回最早创建的一家；全新库不预置公司（返回 null），
   * 仅当存在未归属公司的历史数据（老库升级）时才补建默认公司承接。
   */
  private async ensureDefaultCompany(): Promise<Company | null> {
    const existing = await this.companyRepo.find({ order: { createdAt: 'ASC' } })
    if (existing.length) return existing[0]

    if (!(await this.hasOrphanData())) return null

    const company = await this.companyRepo.save(
      this.companyRepo.create({
        code: DEFAULT_COMPANY_CODE,
        name: '默认记账公司',
        taxNo: null,
        legalPerson: null,
        industry: null,
        address: null,
        bankName: null,
        bankAccount: null,
        fiscalStartMonth: 1,
        status: 1,
        remark: '系统升级自动创建（承接历史数据）',
      }),
    )
    this.logger.log(`检测到历史数据，已创建默认记账公司「${company.name}」承接`)
    return company
  }

  /** 是否存在 company_id 为空的历史数据行 */
  private async hasOrphanData(): Promise<boolean> {
    for (const repo of this.orphanRepos()) {
      try {
        const count = await repo.count({ where: { companyId: '' } } as any)
        if (count > 0) return true
      } catch {
        // 个别表可能尚未建表，跳过
      }
    }
    return false
  }

  /**
   * cleanup.bat 删库前会导出公司信息到 data/company-backup.json，
   * 重建后在此回填，避免公司配置（名称/税号等）随删库丢失。
   */
  private async restoreCompanyBackup(company: Company): Promise<void> {
    const backupPath = path.resolve(process.cwd(), 'data/company-backup.json')
    if (!fs.existsSync(backupPath)) return
    try {
      const saved = JSON.parse(fs.readFileSync(backupPath, 'utf8')) as Record<string, unknown>
      const patch: Record<string, unknown> = {}
      const pick = (col: string, field: string, allowNull = false) => {
        if (saved[col] !== undefined) {
          const v = saved[col]
          if (!(v === null && !allowNull)) patch[field] = v
        }
      }
      pick('name', 'name')
      pick('tax_no', 'taxNo', true)
      pick('taxpayer_type', 'taxpayerType', true)
      pick('vat_rate', 'vatRate', true)
      pick('tax_declare_cycle', 'taxDeclareCycle', true)
      pick('auto_post_threshold', 'autoPostThreshold', true)
      pick('auto_post_enabled', 'autoPostEnabled', false)
      pick('legal_person', 'legalPerson', true)
      pick('industry', 'industry', true)
      pick('address', 'address', true)
      pick('bank_name', 'bankName', true)
      pick('bank_account', 'bankAccount', true)
      pick('fiscal_start_month', 'fiscalStartMonth', true)
      if (Object.keys(patch).length === 0) {
        fs.rmSync(backupPath, { force: true })
        return
      }
      Object.assign(company, patch)
      await this.companyRepo.save(company)
      fs.rmSync(backupPath, { force: true })
      this.logger.log(`已从备份恢复公司信息「${company.name}」`)
    } catch (err) {
      this.logger.warn(`公司信息备份恢复失败: ${(err as Error).message}`)
    }
  }

  /**
   * 把 company_id 为空的历史数据归入默认公司。
   *
   * 多公司字段以 default '' 加入，老库行升级后为空串，必须回填，
   * 否则这些数据对任何公司都不可见。
   */
  private async adoptOrphanData(companyId: string): Promise<void> {
    let total = 0
    for (const repo of this.orphanRepos()) {
      try {
        const res = await repo.update({ companyId: '' }, { companyId } as any)
        total += res?.affected ?? 0
      } catch (err) {
        this.logger.warn(`历史数据归入默认公司时跳过一张表: ${(err as Error).message}`)
      }
    }

    if (total > 0) this.logger.log(`已将 ${total} 条历史数据归入默认记账公司`)
  }

  /** 涉及历史数据归属的表（容错访问，个别表缺失不影响其余表） */
  private orphanRepos(): Repository<any>[] {
    return [
      this.accountRepo as Repository<any>,
      this.partnerRepoSafe(),
      this.bankRepoSafe(),
      this.deptRepoSafe(),
      this.projectRepoSafe(),
      this.voucherRepoSafe(),
      this.entryRepoSafe(),
      this.receiptRepoSafe(),
      this.employeeRepoSafe(),
      this.claimRepoSafe(),
      this.claimItemRepoSafe(),
      this.payrollRepoSafe(),
      this.payrollItemRepoSafe(),
      this.initialBalanceRepoSafe(),
      this.cashFlowRepoSafe(),
      this.writeOffRepoSafe(),
      this.incomeExpenseRepoSafe(),
      this.classifyRuleRepoSafe(),
    ]
  }

  /** 初始化会计科目（默认公司） */
  private async seedAccounts(companyId: string): Promise<void> {
    const count = await this.accountRepo.count()
    if (count > 0) return

    let order = 0
    const saveRecursive = async (
      nodes: typeof ACCOUNT_SEED,
      parentId: string | null,
      parentPath: string[],
    ) => {
      for (const node of nodes) {
        order += 1
        const category = inferCategory(node.code)
        const path = [CATEGORY_LABELS[category] ?? category, ...parentPath, node.name]
        const level = path.length - 1
        const entity = this.accountRepo.create({
          companyId,
          code: node.code,
          name: node.name,
          fullName: path.join('.'),
          category,
          level,
          direction: node.direction,
          parentId,
          isLeaf: !node.children?.length,
          auxiliaryTypes: node.auxiliaryTypes ?? null,
          isCash: node.isCash ?? false,
          isBank: node.isBank ?? false,
          status: 1,
          sort: node.sort ?? order,
          remark: node.remark ?? null,
          // AC-07：预置明细科目打 is_system 标记，删除接口据此拒绝（可停用不可删）。
          // 全新库建表时 fin_account 为空，20261215-01 迁移的 UPDATE 回填不到这些行，
          // 只能由种子自己写入。
          isSystem: node.remark === KEEP,
        })
        const saved = await this.accountRepo.save(entity)
        if (node.children?.length) {
          await saveRecursive(node.children, saved.id, path)
        }
      }
    }

    await saveRecursive(ACCOUNT_SEED, null, [])
    await seedDefaultReportItemMaps(this.accountRepo.manager, companyId)
    this.logger.log(`已初始化会计科目 ${await this.accountRepo.count()} 个`)
  }

  /**
   * 初始化管理员账号（IC-07）
   * - 全新库只创建 INIT_ADMIN_USERNAME||admin 一个管理员，不再预置演示账号；
   * - 未设置 INIT_ADMIN_PASSWORD 时生成 16 位加密安全强随机密码，仅在首次启动日志显示一次；
   * - 显式设置 INIT_ADMIN_PASSWORD 时须满足密码策略，否则启动失败；
   * - 初始账号 must_change_password=1，首次登录必须改密。
   */
  private async seedUsers(): Promise<void> {
    const count = await this.userRepo.count()
    if (count > 0) return

    const roles = await this.roleRepo.find()
    const roleMap = new Map(roles.map((r) => [r.code, r]))

    const adminUsername = process.env.INIT_ADMIN_USERNAME || 'admin'
    const adminNickname = process.env.INIT_ADMIN_NICKNAME || '系统管理员'
    const explicitPassword = process.env.INIT_ADMIN_PASSWORD
    let adminPassword: string
    let generated = false
    if (explicitPassword !== undefined && explicitPassword !== '') {
      const policyError = validatePasswordStrength(explicitPassword, adminUsername)
      if (policyError) {
        throw new Error(`INIT_ADMIN_PASSWORD 不符合密码策略：${policyError}`)
      }
      adminPassword = explicitPassword
    } else {
      adminPassword = generateStrongPassword(16, adminUsername)
      generated = true
    }

    const adminRole = roleMap.get('admin')
    const user = this.userRepo.create({
      username: adminUsername,
      password: await hashPassword(adminPassword),
      nickname: adminNickname,
      email: null,
      phone: null,
      status: 1,
      remark: '系统初始化账号',
      mustChangePassword: 1,
      failedLoginAttempts: 0,
      lockedUntil: null,
      roles: adminRole ? [adminRole] : [],
    })
    await this.userRepo.save(user)
    this.logger.log(`已初始化管理员账号 ${adminUsername}（首次登录需修改密码，不再创建演示账号）`)
    if (generated) {
      this.logger.log('================ 初始管理员账号（仅本次启动显示一次） ================')
      this.logger.log(`用户名：${adminUsername}`)
      this.logger.log(`初始随机密码：${adminPassword}`)
      this.logger.log('请立即登录并按提示修改密码；该密码不会写入数据库或文件，重启后不再显示。')
      this.logger.log('====================================================================')
    }
  }

  /**
   * 确保所有用户都至少能访问默认公司。
   *
   * 老用户没有 user_company 记录，若不补齐将无法登录。
   */
  private async ensureUserCompanyAccess(companyId: string): Promise<void> {
    const users = await this.userRepo.find()
    if (!users.length) return

    const links = await this.linkRepo.find({ where: { companyId } })
    const linked = new Set(links.map((l) => l.userId))
    const missing = users.filter((u) => !linked.has(u.id))
    if (!missing.length) return

    // 拥有 admin 角色或内置 admin 账号的用户标记为该公司所有者
    const isAdmin = (u: User) =>
      (u.roles ?? []).some((r) => r.code === 'admin') || u.username === 'admin'

    await this.linkRepo.save(
      missing.map((u) =>
        this.linkRepo.create({
          userId: u.id,
          companyId,
          isOwner: isAdmin(u),
          status: 1,
        }),
      ),
    )
    this.logger.log(`已为 ${missing.length} 个用户开通默认公司访问权`)
  }

  /**
   * 检查初始化状态（供系统信息接口使用）
   */
  async getInitStatus(): Promise<{
    permissions: number
    roles: number
    users: number
    accounts: number
    companies: number
    initialized: boolean
  }> {
    const [permissions, roles, users, accounts, companies] = await Promise.all([
      this.permissionRepo.count(),
      this.roleRepo.count(),
      this.userRepo.count(),
      this.accountRepo.count(),
      this.companyRepo.count(),
    ])
    return {
      permissions,
      roles,
      users,
      accounts,
      companies,
      initialized: users > 0 && accounts > 0,
    }
  }

  // ==================== 便捷访问器（延迟解析，避免构造顺序依赖） ====================

  private get dataSource() {
    return this.accountRepo.manager
  }

  private partnerRepoSafe(): Repository<any> {
    return this.repoOf('fin_partner')
  }
  private bankRepoSafe(): Repository<any> {
    return this.repoOf('fin_bank_account')
  }
  private deptRepoSafe(): Repository<any> {
    return this.repoOf('fin_department')
  }
  private projectRepoSafe(): Repository<any> {
    return this.repoOf('fin_project')
  }
  private voucherRepoSafe(): Repository<any> {
    return this.repoOf('fin_voucher')
  }
  private entryRepoSafe(): Repository<any> {
    return this.repoOf('fin_voucher_entry')
  }
  private receiptRepoSafe(): Repository<any> {
    return this.repoOf('fin_receipt')
  }
  private employeeRepoSafe(): Repository<any> {
    return this.repoOf('fin_employee')
  }
  private claimRepoSafe(): Repository<any> {
    return this.repoOf('fin_expense_claim')
  }
  private claimItemRepoSafe(): Repository<any> {
    return this.repoOf('fin_expense_claim_item')
  }
  private payrollRepoSafe(): Repository<any> {
    return this.repoOf('fin_payroll')
  }
  private payrollItemRepoSafe(): Repository<any> {
    return this.repoOf('fin_payroll_item')
  }
  private initialBalanceRepoSafe(): Repository<any> {
    return this.repoOf('fin_initial_balance')
  }
  private cashFlowRepoSafe(): Repository<any> {
    return this.repoOf('fin_cash_flow')
  }
  private writeOffRepoSafe(): Repository<any> {
    return this.repoOf('fin_write_off')
  }
  private incomeExpenseRepoSafe(): Repository<any> {
    return this.repoOf('fin_income_expense')
  }
  private classifyRuleRepoSafe(): Repository<any> {
    return this.repoOf('fin_classify_rule')
  }

  private repoOf(table: string): Repository<any> {
    return this.dataSource.getRepository(table)
  }
}
