import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { IsNull } from 'typeorm'
import { DataSource } from 'typeorm'
import { InitialBalance } from '../../entities/initial-balance.entity'
import { Account } from '../../entities/account.entity'
import { Partner } from '../../entities/partner.entity'
import { Department } from '../../entities/department.entity'
import { Project } from '../../entities/project.entity'
import { Employee } from '../../entities/hr.entity'
import { BalanceDirection } from '../../common/enums'
import { toCents, fromCents } from '../../common/utils/money.util'
import { CompanyScopedRepository } from '../../common/company/company.repository'
import { InjectCompanyRepo } from '../../common/company/company-repo.decorator'
import { SystemService } from '../system/system.service'
import { AuxValueService, CORE_AUX_FIELDS } from '../auxiliary/aux-value.service'
import { requireCompanyId } from '../../common/company/company-context'
import type {
  BatchSaveInitialBalanceDto,
  SaveInitialBalanceDto,
} from './dto/initial-balance.dto'

@Injectable()
export class InitialBalanceService {
  constructor(
    @InjectCompanyRepo(InitialBalance) private readonly repo: CompanyScopedRepository<InitialBalance>,
    @InjectCompanyRepo(Account) private readonly accountRepo: CompanyScopedRepository<Account>,
    @InjectCompanyRepo(Partner) private readonly partnerRepo: CompanyScopedRepository<Partner>,
    @InjectCompanyRepo(Department)
    private readonly departmentRepo: CompanyScopedRepository<Department>,
    @InjectCompanyRepo(Project) private readonly projectRepo: CompanyScopedRepository<Project>,
    @InjectCompanyRepo(Employee) private readonly employeeRepo: CompanyScopedRepository<Employee>,
    private readonly systemService: SystemService,
    private readonly dataSource: DataSource,
    private readonly auxValue: AuxValueService,
  ) {}

  /** 按年度查询期初余额（可按科目过滤） */
  async findByYear(fiscalYear: number, accountId?: string): Promise<any[]> {
    // 注意：getRawMany 会对实体列自动加「别名_」前缀（如 ib_id），
    // 因此这里用显式别名把原始列统一映射为无前缀字段，保证 toVo 取值正确。
    const qb = this.repo
      .createQueryBuilder('ib')
      .leftJoin('Account', 'a', 'a.id = ib.accountId')
      .leftJoin('Partner', 'p', 'p.id = ib.partnerId')
      .leftJoin('Department', 'd', 'd.id = ib.departmentId')
      .leftJoin('Project', 'pr', 'pr.id = ib.projectId')
      .leftJoin('Employee', 'emp', 'emp.id = ib.employeeId')
      .select('ib.id', 'id')
      .addSelect('ib.fiscalYear', 'fiscalYear')
      .addSelect('ib.accountId', 'accountId')
      .addSelect('ib.accountCode', 'accountCode')
      .addSelect('ib.accountName', 'accountName')
      .addSelect('ib.partnerId', 'partnerId')
      .addSelect('ib.departmentId', 'departmentId')
      .addSelect('ib.projectId', 'projectId')
      .addSelect('ib.employeeId', 'employeeId')
      .addSelect('ib.direction', 'direction')
      .addSelect('ib.amount', 'amount')
      .addSelect('ib.remark', 'remark')
      .addSelect('ib.locked', 'locked')
      .addSelect('ib.lockedAt', 'lockedAt')
      .addSelect('ib.lockedBy', 'lockedBy')
      .addSelect('ib.createdAt', 'createdAt')
      .addSelect('ib.updatedAt', 'updatedAt')
      .addSelect('a.code', 'a_code')
      .addSelect('a.name', 'a_name')
      .addSelect('a.fullName', 'a_fullName')
      .addSelect('a.category', 'a_category')
      .addSelect('a.direction', 'a_direction')
      .addSelect('a.level', 'a_level')
      .addSelect('p.name', 'p_name')
      .addSelect('d.name', 'd_name')
      .addSelect('pr.name', 'pr_name')
      .addSelect('emp.name', 'emp_name')
      .where('ib.fiscalYear = :fiscalYear', { fiscalYear })

    if (accountId) {
      qb.andWhere('ib.accountId = :accountId', { accountId })
    }

    const rows: any[] = await qb.orderBy('ib.accountCode', 'ASC').getRawMany()
    const resolved = await this.auxValue.readInitialBalances(rows)
    return resolved.map((r: any) => this.toVo(r))
  }

  /**
   * 保存（同一年度+科目+辅助核算组合唯一，存在则更新）。
   *
   * 返回值在原有字段之外附带 `balance`：该年度的借贷合计与差额，
   * 供前端「逐条录入实时提示平衡状态」使用（IB-05）。
   */
  async save(dto: SaveInitialBalanceDto): Promise<any> {
    await this.assertUnlocked(dto.fiscalYear)
    const account = await this.accountRepo.findOne({ where: { id: dto.accountId } })
    if (!account) throw new NotFoundException('会计科目不存在')
    // 期初只能录在末级科目：录到父级会与下级余额重复计入报表，且父级禁用校验会失真
    if (!account.isLeaf) {
      throw new BadRequestException(
        `科目「${account.fullName}」不是明细科目，期初余额只能录入最末级科目`,
      )
    }
    if (toCents(dto.amount) === 0) {
      throw new BadRequestException('期初金额不能为 0，如需清空请删除该条记录')
    }

    const resolvedAux = await this.assertAuxiliaryValid(account, dto)
    const aux = resolvedAux.values
    const auxNames = resolvedAux.names
    const legacy = this.legacyOf(aux)

    const existing = await this.findExisting(dto, aux)
    const beforeSnapshot = existing
      ? { fiscalYear: existing.fiscalYear, direction: existing.direction, amount: Number(existing.amount ?? 0), remark: existing.remark ?? null }
      : null
    let saved: InitialBalance

    const companyId = requireCompanyId()
    await this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(InitialBalance)
      if (existing) {
        const row = await repo.findOne({ where: { id: existing.id, companyId } })
        if (!row) throw new NotFoundException('期初余额不存在')
        row.direction = dto.direction as BalanceDirection
        row.amount = dto.amount
        row.remark = dto.remark ?? null
        row.partnerId = legacy.partnerId
        row.departmentId = legacy.departmentId
        row.projectId = legacy.projectId
        row.employeeId = legacy.employeeId
        saved = await repo.save(row)
      } else {
        const entity = repo.create({
          companyId,
          fiscalYear: dto.fiscalYear,
          accountId: account.id,
          accountCode: account.code,
          accountName: account.name,
          partnerId: legacy.partnerId,
          departmentId: legacy.departmentId,
          projectId: legacy.projectId,
          employeeId: legacy.employeeId,
          direction: dto.direction as BalanceDirection,
          amount: dto.amount,
          remark: dto.remark ?? null,
        })
        saved = await repo.save(entity)
      }
      await this.auxValue.writeInitialAux(manager, companyId, [
        { id: saved.id, fiscalYear: saved.fiscalYear, accountId: saved.accountId, aux, auxNames },
      ])
    })
    // AU-03：期初余额新增/修改前后值留痕
    await this.systemService.recordChange({
      entityType: 'initial-balance',
      recordId: saved.id,
      action: existing ? '修改期初余额' : '新增期初余额',
      module: 'initial-balance',
      method: existing ? 'PUT' : 'POST',
      path: existing ? `/initial-balance/${saved.id}` : '/initial-balance',
      before: beforeSnapshot,
      after: {
        fiscalYear: saved.fiscalYear,
        accountCode: saved.accountCode,
        accountName: saved.accountName,
        direction: saved.direction,
        amount: Number(saved.amount ?? 0),
        remark: saved.remark ?? null,
      },
    })

    return {
      ...(await this.toResolvedVo(saved, account, auxNames)),
      balance: await this.checkBalance(dto.fiscalYear),
    }
  }

  /** 批量保存 */
  async batchSave(dto: BatchSaveInitialBalanceDto): Promise<{ count: number; message: string }> {
    await this.assertUnlocked(dto.fiscalYear)
    // 批量导入视为一套完整期初，先校验借贷平衡，避免把不平衡数据落库
    let debitCents = 0
    let creditCents = 0
    for (const item of dto.items) {
      const cents = toCents(item.amount)
      if (cents === 0) continue
      if (item.direction === BalanceDirection.DEBIT) debitCents += cents
      else creditCents += cents
    }
    if (debitCents !== creditCents) {
      throw new BadRequestException(
        `期初余额借贷不平衡：借方 ${fromCents(debitCents)}，贷方 ${fromCents(creditCents)}，` +
          `差额 ${fromCents(Math.abs(debitCents - creditCents))}`,
      )
    }

    let count = 0
    for (const item of dto.items) {
      if (toCents(item.amount) === 0) continue
      await this.save({ ...item, fiscalYear: dto.fiscalYear })
      count += 1
    }
    return { count, message: `已保存 ${count} 条期初余额` }
  }

  async remove(id: string): Promise<{ message: string }> {
    const entity = await this.repo.findOne({ where: { id } })
    if (!entity) throw new NotFoundException('期初余额不存在')
    await this.assertUnlocked(entity.fiscalYear)
    const companyId = requireCompanyId()
    await this.dataSource.transaction(async (manager) => {
      await this.auxValue.deleteInitialAux(manager, [id])
      await manager.getRepository(InitialBalance).delete({ id, companyId } as any)
    })
    // AU-03：期初余额删除留痕
    await this.systemService.recordChange({
      entityType: 'initial-balance',
      recordId: id,
      action: '删除期初余额',
      module: 'initial-balance',
      method: 'DELETE',
      path: `/initial-balance/${id}`,
      before: {
        fiscalYear: entity.fiscalYear,
        accountCode: entity.accountCode,
        accountName: entity.accountName,
        direction: entity.direction,
        amount: Number(entity.amount ?? 0),
      },
    })
    return { message: '删除成功' }
  }

  /** 按年度清空（谨慎使用） */
  async clearYear(fiscalYear: number): Promise<{ message: string }> {
    await this.assertUnlocked(fiscalYear)
    const companyId = requireCompanyId()
    let affected = 0
    await this.dataSource.transaction(async (manager) => {
      await this.auxValue.deleteInitialAuxForYear(manager, companyId, fiscalYear)
      const res = await manager.getRepository(InitialBalance).delete({ fiscalYear, companyId } as any)
      affected = res.affected ?? 0
    })
    return { message: `已删除 ${fiscalYear} 年度的 ${affected} 条期初余额` }
  }

  /**
   * 期初是否已锁定（IB-02）。
   *
   * 锁是「年度级」的：只要该年度存在任意一条 locked=1 的行，整年视为锁定。
   * 用 exists 查询而不是全表扫描，且不依赖行数——首次结账时整年一起写，不存在部分锁定。
   */
  async isYearLocked(fiscalYear: number): Promise<boolean> {
    const count = await this.repo.count({ where: { fiscalYear, locked: true } as any })
    return count > 0
  }

  /** 锁定时写入的操作人信息（自动锁定取结账人） */
  private lockedByOf(operator?: { id?: string; nickname?: string | null }): string | null {
    return operator?.id ?? null
  }

  /**
   * 写入闸门：该年度期初已锁定则拒绝一切增删改（IB-02）。
   */
  async assertUnlocked(fiscalYear: number): Promise<void> {
    if (await this.isYearLocked(fiscalYear)) {
      throw new BadRequestException(
        `${fiscalYear} 年期初余额已锁定，如需修改请先解锁`,
      )
    }
  }

  /**
   * 锁定期初（IB-02）：首次结账后自动调用，把该年度全部期初行置 locked=1。
   *
   * 这里只做纯写入，不依赖 PeriodService，也不反向调用它——PeriodService.markClosed
   * 通过 forwardRef 注入本服务后调用此方法，避免两个模块循环依赖。
   * 年度内没有期初行时也照常返回 0，不报错（新账套首个期间常常没有期初）。
   */
  async lockYear(
    fiscalYear: number,
    operator?: { id?: string; nickname?: string | null },
  ): Promise<{ locked: number }> {
    const lockedAt = new Date()
    const lockedBy = this.lockedByOf(operator)
    const result = await this.repo.update(
      { fiscalYear } as any,
      { locked: true, lockedAt, lockedBy } as any,
    )
    return { locked: result?.affected ?? 0 }
  }

  /**
   * 解锁期初（IB-02）：管理员显式操作，必须填原因，并写一条审计。
   *
   * 解锁后该年度期初重新可编辑，直到下次结账再次自动锁定。
   */
  async unlockYear(
    fiscalYear: number,
    operator: { id: string; nickname?: string | null },
    reason: string,
  ): Promise<{ unlocked: number; message: string }> {
    const text = (reason ?? '').trim()
    if (text.length < 2) {
      throw new BadRequestException('解锁原因至少 2 个字')
    }
    if (!(await this.isYearLocked(fiscalYear))) {
      throw new BadRequestException(`${fiscalYear} 年期初余额未锁定，无需解锁`)
    }

    const result = await this.repo.update(
      { fiscalYear } as any,
      { locked: false, lockedBy: operator.id } as any,
    )

    await this.systemService.record({
      userId: operator.id,
      username: operator.nickname || operator.id,
      module: 'initial-balance',
      action: '解锁期初余额',
      method: 'POST',
      path: '/initial-balances/unlock',
      params: JSON.stringify({ fiscalYear, reason: text.slice(0, 200) }),
    })

    return {
      unlocked: result?.affected ?? 0,
      message: `已解锁 ${fiscalYear} 年期初余额`,
    }
  }

  /** 试算平衡校验 */
  async checkBalance(fiscalYear: number): Promise<{
    debitTotal: number
    creditTotal: number
    balanced: boolean
    difference: number
    count: number
  }> {
    const rows = await this.repo.find({ where: { fiscalYear } })
    let debit = 0
    let credit = 0
    for (const row of rows) {
      if (row.direction === BalanceDirection.DEBIT) debit += toCents(row.amount)
      else credit += toCents(row.amount)
    }
    return {
      debitTotal: fromCents(debit),
      creditTotal: fromCents(credit),
      balanced: debit === credit,
      difference: fromCents(Math.abs(debit - credit)),
      count: rows.length,
    }
  }

  // ==================== 内部 ====================

  /**
   * 查找已存在的同组合记录。
   * 注意：辅助核算列存为 NULL，而 SQLite 唯一索引不把 NULL 视为相等，
   * 因此这里必须用 IsNull() 显式匹配空值。
   */
  private async findExisting(
    dto: SaveInitialBalanceDto,
    aux: Record<string, string>,
  ): Promise<InitialBalance | null> {
    const rows = await this.repo.find({
      where: { fiscalYear: dto.fiscalYear, accountId: dto.accountId },
    })
    const resolved = await this.auxValue.readInitialBalances(rows)
    const keyOf = (map: Record<string, { valueId?: string } | string | null | undefined>) =>
      Object.entries(map ?? {})
        .map(([code, ref]) => [code, typeof ref === 'string' ? ref : ref?.valueId] as const)
        .filter(([, value]) => Boolean(value))
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([code, value]) => `${code}=${value}`)
        .join('&')
    const target = keyOf(aux)
    return (resolved.find((r: any) => keyOf(r.aux) === target) as InitialBalance | undefined) ?? null
  }

  /**
   * 辅助核算校验：科目声明了该维度则必填
   */
  /** 合并旧四字段与通用 aux，按科目声明校验必填，再通过统一服务校验维度与值 */
  private async assertAuxiliaryValid(
    account: Account,
    dto: SaveInitialBalanceDto,
  ): Promise<{ values: Record<string, string>; names: Record<string, string> }> {
    const merged = this.auxValue.normalizeAux(
      {
        partnerId: dto.partnerId,
        departmentId: dto.departmentId,
        projectId: dto.projectId,
        employeeId: dto.employeeId,
      },
      dto.aux,
    )
    const types: string[] = (account.auxiliaryTypes ?? []) as unknown as string[]
    for (const code of types) {
      if (!merged[code]) {
        throw new BadRequestException(`科目「${account.fullName}」必须指定${this.auxValue.labelOf(code)}`)
      }
    }
    try {
      return await this.auxValue.resolveValues(merged)
    } catch (err) {
      if (err instanceof BadRequestException && /不存在$/.test(err.message)) {
        throw new NotFoundException(err.message)
      }
      throw err
    }
  }

  private legacyOf(aux: Record<string, string>) {
    const out: Record<string, string | null> = {}
    for (const [code, field] of Object.entries(CORE_AUX_FIELDS)) {
      out[field] = aux[code] ?? null
    }
    return out as { partnerId: string | null; departmentId: string | null; projectId: string | null; employeeId: string | null }
  }

  private async toResolvedVo(saved: InitialBalance, account: Account, auxNames: Record<string, string>): Promise<any> {
    const plain: any = {
      ...saved,
      a_code: account.code,
      a_name: account.name,
      a_fullName: account.fullName,
      a_category: account.category,
      a_direction: account.direction,
      a_level: account.level,
    }
    const resolved = await this.auxValue.readInitialBalances([plain])
    const row: any = resolved[0]
    row.auxNames = { ...(row.auxNames ?? {}), ...auxNames }
    return this.toVo(row)
  }

  private toVo(row: any): any {
    return {
      id: row.id,
      fiscalYear: row.fiscalYear,
      accountId: row.accountId,
      accountCode: row.accountCode,
      accountName: row.accountName,
      accountFullName: row.a_fullName ?? row.accountName,
      category: row.a_category ?? null,
      accountDirection: row.a_direction ?? null,
      level: row.a_level ?? null,
      partnerId: row.partnerId,
      partnerName: row.aux?.partner?.valueName ?? row.p_name ?? null,
      departmentId: row.departmentId,
      departmentName: row.aux?.department?.valueName ?? row.d_name ?? null,
      projectId: row.projectId,
      projectName: row.aux?.project?.valueName ?? row.pr_name ?? null,
      employeeId: row.employeeId,
      employeeName: row.aux?.employee?.valueName ?? row.emp_name ?? null,
      aux: Object.fromEntries(
        Object.entries((row.aux ?? {}) as Record<string, { valueId?: string }>)
          .filter(([, ref]) => Boolean(ref?.valueId))
          .map(([code, ref]) => [code, ref.valueId as string]),
      ),
      auxNames: row.auxNames ?? {},
      direction: row.direction,
      amount: row.amount,
      locked: Boolean(row.locked),
      lockedAt: row.lockedAt ?? null,
      lockedBy: row.lockedBy ?? null,
      remark: row.remark,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }
  }
}
