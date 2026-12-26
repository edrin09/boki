import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { createHash } from 'crypto'
import { DataSource, EntityManager, In } from 'typeorm'
import { Account } from '../../entities/account.entity'
import { Voucher } from '../../entities/voucher.entity'
import { VoucherEntry } from '../../entities/voucher-entry.entity'
import { Partner } from '../../entities/partner.entity'
import { Department } from '../../entities/department.entity'
import { Project } from '../../entities/project.entity'
import { Employee } from '../../entities/hr.entity'
import { InitialBalance } from '../../entities/initial-balance.entity'
import {
  AccountCategory,
  BalanceDirection,
  InitialBalanceSource,
  VoucherSource,
  VoucherStatus,
  VoucherWord,
} from '../../common/enums'
import { fromCents, toCents } from '../../common/utils/money.util'
import { currentPeriod, periodEndDate, toPeriod } from '../../common/utils/date.util'
import { CompanyScopedRepository } from '../../common/company/company.repository'
import { InjectCompanyRepo } from '../../common/company/company-repo.decorator'
import { requireCompanyId } from '../../common/company/company-context'
import { VouchersService } from '../vouchers/vouchers.service'
import { InitialBalanceService } from '../initial-balance/initial-balance.service'
import { PeriodService } from '../period/period.service'
import { SystemService } from '../system/system.service'
import { AuxValueService, AuxMap } from '../auxiliary/aux-value.service'
import type { Operator } from '../../common/types/operator'
import type { VoucherEntryDto } from '../vouchers/dto/voucher.dto'
import type { ClosingExecuteDto, ClosingQueryDto, ClosingRollbackDto } from './dto/closing.dto'

/** 本年利润科目编码（未分配前挂在 3102） */
const PROFIT_ACCOUNT_CODE = '3102'

/** 未分配利润科目编码 */
const UNDISTRIBUTED_PROFIT_CODE = '3103.01'

/** 结转摘要 */
const CLOSING_SUMMARY = '结转本期损益'

/** 年末结转摘要 */
const YEAR_END_SUMMARY = '结转本年利润至未分配利润'

/** 参与结转的损益发生额（按科目 + 辅助核算组合聚合） */
interface ProfitRow {
  accountId: string
  accountCode: string
  accountName: string
  /** 余额方向（借/贷），即该科目此时的余额落在哪一方 */
  direction: BalanceDirection
  /** 余额绝对值 */
  amount: number
  /** 结转时记入的方向：借方余额→贷方结转，贷方余额→借方结转 */
  closingDirection: BalanceDirection
  partnerId: string | null
  departmentId: string | null
  projectId: string | null
  employeeId: string | null
  partnerName: string | null
  departmentName: string | null
  projectName: string | null
  employeeName: string | null
  /** 通用辅助核算：code -> { valueId, valueName } */
  aux?: AuxMap
  auxNames?: Record<string, string>
}

/**
 * 计算结转预览指纹（CL-09）。
 *
 * 输入只取「参与结转的已审核凭证条数 + 借贷金额合计（分）」这两类稳定数值，
 * 拼成固定顺序的字符串再做 sha256，不依赖任何 Map / 查询结果的迭代顺序。
 */
function buildFingerprint(entryCount: number, debitCents: number, creditCents: number): string {
  const payload = [entryCount, debitCents, creditCents].join('|')
  return createHash('sha256').update(payload, 'utf8').digest('hex')
}

const auxKeyOf = (aux: AuxMap | undefined | null): string => {
  const parts = Object.entries(aux ?? {})
    .filter(([, ref]) => Boolean(ref?.valueId))
    .map(([code, ref]) => `${code}=${ref.valueId}`)
    .sort()
  return parts.length ? parts.join('|') : '-'
}
const auxIdsOf = (aux: AuxMap | undefined | null): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const [code, ref] of Object.entries(aux ?? {})) if (ref?.valueId) out[code] = ref.valueId
  return out
}
const auxNamesOf = (aux: AuxMap | undefined | null): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const [code, ref] of Object.entries(aux ?? {})) out[code] = ref.valueName ?? ref.valueId
  return out
}

export interface ClosingPreview {
  period: number
  voucherDate: string
  profitAccount: { id: string; code: string; name: string } | null
  rows: ProfitRow[]
  /** 损益类借方合计（费用结转到本年利润借方） */
  expenseTotal: number
  /** 损益类贷方合计（收入结转到本年利润贷方） */
  revenueTotal: number
  /** 本期利润（收入 - 费用），正数为盈利 */
  netProfit: number
  /** 预览分录 */
  entries: VoucherEntryDto[]
  /** 本期是否已结转 */
  closed: boolean
  existingVoucher: {
    id: string
    word: string
    voucherNo: number
    voucherDate: string
    status: string
    debitTotal: number
    creditTotal: number
  } | null
  /** 本期未审核凭证数（>0 时不允许结转；只增不减，保留原字段） */
  draftCount: number
  /** VO-09：本期已审核但尚未记账的凭证数（>0 时不允许结转） */
  pendingPostCount: number
  /**
   * 结转预览指纹（CL-09）：由「参与结转的已审核凭证条数 + 借贷金额合计（分）」
   * 稳定哈希得出。执行时必须回传该指纹，数据在此期间变化则拒绝执行。
   */
  fingerprint: string
  /** 12 月年末结转本年利润到未分配利润；非 12 月为 null */
  yearEnd: {
    /** 本年利润余额绝对值 */
    profitBalance: number
    /** 3102 余额方向：贷方为盈利，借方为亏损 */
    direction: BalanceDirection
    entries: VoucherEntryDto[]
    undistributedAccount: { id: string; code: string; name: string } | null
    /** 年末结转后自动生成下一年期初余额的结果（仅执行时返回） */
    carryForward?: CarryForwardResult
  } | null
}

/** 年末结转生成下一年期初余额的结果（CL-04 覆盖式重跑） */
export interface CarryForwardResult {
  /** 本次写入的下一年期初条数 */
  created: number
  /** 一条都没写入、且全部被手工期初挡住时为 true（前端据此提示「已存在，未覆盖」） */
  skipped: boolean
  /** 因同键已有手工录入（sourceType=manual）而跳过的科目（形如「1001 库存现金」） */
  manualConflicts: string[]
}

/**
 * 期末结转损益。
 *
 * 会计处理：把损益类（category=profit）科目的本期余额全部转入「本年利润」——
 * 收入类 借 收入 / 贷 本年利润，费用类 借 本年利润 / 贷 费用。
 *
 * 三个约束（与手工做账一致）：
 * 1. 只结转已入账（POSTED）凭证；本期存在未审核或已审核未入账凭证时拒绝结转；
 * 2. 同一期间只允许一张结转凭证，已结转需先「取消结转」；
 * 3. 按「科目 + 辅助核算」拆分结转，保证 6001（往来单位）/6601（部门）等
 *    声明了辅助核算的科目不会因为缺辅助项而无法记账。
 */
@Injectable()
export class ClosingService {
  constructor(
    @InjectCompanyRepo(Account) private readonly accountRepo: CompanyScopedRepository<Account>,
    @InjectCompanyRepo(Voucher) private readonly voucherRepo: CompanyScopedRepository<Voucher>,
    @InjectCompanyRepo(VoucherEntry) private readonly entryRepo: CompanyScopedRepository<VoucherEntry>,
    @InjectCompanyRepo(Partner) private readonly partnerRepo: CompanyScopedRepository<Partner>,
    @InjectCompanyRepo(Department) private readonly deptRepo: CompanyScopedRepository<Department>,
    @InjectCompanyRepo(Project) private readonly projectRepo: CompanyScopedRepository<Project>,
    @InjectCompanyRepo(Employee) private readonly employeeRepo: CompanyScopedRepository<Employee>,
    @InjectCompanyRepo(InitialBalance)
    private readonly initialBalanceRepo: CompanyScopedRepository<InitialBalance>,
    private readonly vouchersService: VouchersService,
    private readonly initialBalanceService: InitialBalanceService,
    private readonly periodService: PeriodService,
    private readonly dataSource: DataSource,
    private readonly systemService: SystemService,
    private readonly auxValue: AuxValueService,
  ) {}

  /** 结转预览（不落库） */
  async preview(query: ClosingQueryDto): Promise<ClosingPreview> {
    const period = query.period ?? currentPeriod()
    const built = await this.build(period)
    const yearEnd = await this.buildYearEnd(period, built.profitCents)
    const [existing, draftCount, pendingPostCount, fingerprint] = await Promise.all([
      this.findClosingVoucher(period),
      this.voucherRepo.count({ where: { period, status: VoucherStatus.DRAFT } }),
      this.voucherRepo.count({ where: { period, status: VoucherStatus.APPROVED } }),
      this.computeFingerprint(period),
    ])

    return {
      period,
      fingerprint,
      voucherDate: periodEndDate(period),
      profitAccount: built.profitAccount
        ? { id: built.profitAccount.id, code: built.profitAccount.code, name: built.profitAccount.name }
        : null,
      rows: built.rows,
      expenseTotal: fromCents(built.expenseCents),
      revenueTotal: fromCents(built.revenueCents),
      netProfit: fromCents(built.revenueCents - built.expenseCents),
      entries: built.entries,
      closed: Boolean(existing),
      existingVoucher: existing
        ? {
            id: existing.id,
            word: existing.word,
            voucherNo: existing.voucherNo,
            voucherDate: existing.voucherDate,
            status: existing.status,
            debitTotal: existing.debitTotal,
            creditTotal: existing.creditTotal,
          }
        : null,
      draftCount,
      pendingPostCount,
      yearEnd,
    }
  }

  /**
   * 执行结转：生成已审核的结转凭证。
   *
   * CL-05：损益结转凭证 + 年末结转凭证 + 下一年期初余额三处写入在同一个事务里，
   * 任一步失败整体回滚；不再用手工 unapprove/remove 做补偿（补偿自身失败时会留下半套数据）。
   */
  async execute(dto: ClosingExecuteDto, operator: Operator): Promise<ClosingPreview> {
    const period = dto.period

    // CL-09：预览后数据若被改动（凭证新增/审核/反审核/改金额），指纹必然变化，
    // 此时拒绝执行，避免用户按过期预览结出一张错误的结转凭证。
    if (dto.fingerprint) {
      const current = await this.computeFingerprint(period)
      if (current !== dto.fingerprint) {
        throw new BadRequestException('结转数据已变化，请重新预览后再执行')
      }
    }

    const existing = await this.findClosingVoucher(period)
    if (existing) {
      const no = `${existing.word}-${String(existing.voucherNo).padStart(4, '0')}`
      throw new BadRequestException(`本期已结转（${no}），如需重做请先取消结转`)
    }

    // 后期已结转时不允许再结转本期，否则会打乱各期余额
    const laterClosed = await this.findLaterClosingPeriods(period)
    if (laterClosed.length) {
      throw new BadRequestException(
        `后期已结转（${laterClosed.join('、')}），请先取消后期结转后再结转本期`,
      )
    }

    // 期初余额借贷不平衡时，结转后的报表一定不平，先拦住
    const balance = await this.initialBalanceService.checkBalance(Math.floor(period / 100))
    if (!balance.balanced) {
      throw new BadRequestException(
        `期初余额借贷不平衡（借方 ${balance.debitTotal}，贷方 ${balance.creditTotal}，` +
          `差额 ${balance.difference}），请先调整期初余额后再结转`,
      )
    }

    const draftCount = await this.voucherRepo.count({
      where: { period, status: VoucherStatus.DRAFT },
    })
    if (draftCount > 0) {
      throw new BadRequestException(`本期还有 ${draftCount} 张未审核凭证，请先审核后再结转损益`)
    }
    const pendingPostCount = await this.voucherRepo.count({
      where: { period, status: VoucherStatus.APPROVED },
    })
    if (pendingPostCount > 0) {
      throw new BadRequestException(`还有 ${pendingPostCount} 张已审核未入账凭证（历史状态），请逐张执行「审核」完成入账或「反审核」退回草稿`)
    }

    // 强制按月顺序结转：以前期间若还有未结转的损益余额，必须先结转以前期间
    const profitAccountIds = (
      await this.accountRepo.find({ where: { category: AccountCategory.PROFIT } })
    ).map((a) => a.id)
    const unclosed = await this.findUnclosedProfitPeriods(period, profitAccountIds)
    if (unclosed.length) {
      throw new BadRequestException(
        `跳月结转被拒：${unclosed.join('、')} 仍有未结转的损益余额，请先按期顺序结转`,
      )
    }

    const built = await this.build(period)
    if (!built.entries.length) {
      throw new BadRequestException('本期没有需要结转的损益发生额')
    }
    if (!built.profitAccount) {
      throw new BadRequestException(`未找到「本年利润」科目（编码 ${PROFIT_ACCOUNT_CODE}），请先在会计科目中维护`)
    }

    const voucherDate = dto.voucherDate ?? periodEndDate(period)
    if (toPeriod(voucherDate) !== period) {
      throw new BadRequestException('结转凭证日期必须落在结转期间内')
    }

    const remark = dto.remark
      ? `${period} 期末结转损益：${dto.remark}`
      : `${period} 期末结转损益`

    // 年末结转分录要在生成损益结转凭证前算好：此时 3102 余额不含本期结转
    const yearEnd = await this.buildYearEnd(period, built.profitCents)

    const outcome = await this.dataSource.transaction(async (manager) => {
      // 事务内二次确认：并发下两个请求都通过事务外校验时，只允许一个落库
      const again = await this.findClosingVoucher(period, manager)
      if (again) {
        const no = `${again.word}-${String(again.voucherNo).padStart(4, '0')}`
        throw new BadRequestException(`本期已结转（${no}），如需重做请先取消结转`)
      }

      // 结转凭证使用独立凭证字「转」，与手工「记」字凭证分开编号（CL-10）；
      // 来源标记随创建一次写入，不再事后 update（否则事务外可能出现无标记的结转凭证）
      await this.vouchersService.create(
        {
          word: VoucherWord.TRANSFER,
          voucherDate,
          entries: built.entries,
          remark: remark.slice(0, 200),
        },
        operator,
        true,
        { type: VoucherSource.CLOSING, id: String(period) },
        manager,
        true,
      )

      // 结转后损益类余额必须为零，否则说明取数口径有漏（比如辅助核算拆分不全）。
      // 断言失败直接抛错，由事务回滚掉刚写入的凭证。
      await this.assertProfitCleared(period, profitAccountIds, manager)

      if (yearEnd?.entries.length) {
        await this.vouchersService.create(
          {
            word: VoucherWord.TRANSFER,
            voucherDate,
            entries: yearEnd.entries,
            remark: `${Math.floor(period / 100)} 年度结转本年利润至未分配利润`.slice(0, 200),
          },
          operator,
          true,
          { type: VoucherSource.CLOSING, id: String(period) },
          manager,
          true,
        )
      }

      // 12 月结转完成后，把资产负债表余额结转到下一年期初（CL-04 覆盖式重跑）
      const carryForward =
        period % 100 === 12
          ? await this.carryForwardNextYear(period, operator, manager)
          : undefined
      return { carryForward }
    })

    // 预览放在事务提交之后：只读已落库数据，避免事务内快照与实际结果不一致
    const result = await this.preview({ period })
    if (result.yearEnd && outcome.carryForward) result.yearEnd.carryForward = outcome.carryForward
    // AU-03：期末结转操作留痕（期间/结转凭证/是否年末结转）
    await this.systemService.recordChange({
      entityType: 'closing',
      recordId: String(period),
      action: '期末结转',
      module: 'closing',
      method: 'POST',
      path: '/closing/execute',
      userId: operator.id,
      username: operator.nickname || operator.id,
      before: { period, closed: false },
      after: {
        period,
        closed: true,
        closingVoucher: result.existingVoucher ? `${result.existingVoucher.word}-${result.existingVoucher.voucherNo}` : null,
        yearEnd: result.yearEnd ? { profitBalance: result.yearEnd.profitBalance, direction: result.yearEnd.direction, entryCount: result.yearEnd.entries.length } : null,
      },
    })
    return result
  }

  /**
   * 反结账：删除本期结转凭证（先反审核再删除）。
   * 属于破坏性操作，必须带原因并落一条审计事件（CL-11）。
   */
  async rollback(
    dto: ClosingRollbackDto,
    operator: Operator,
  ): Promise<{ message: string; reason: string }> {
    const period = dto.period ?? currentPeriod()
    const reason = this.periodService.assertReopenReason(dto.reason)
    const existingList = await this.findClosingVouchers(period)
    if (!existingList.length) throw new NotFoundException('本期尚未结转')

    // 后期已结转时不允许撤回本期，否则后续期间余额会失真
    const laterClosed = await this.findLaterClosingPeriods(period)
    if (laterClosed.length) {
      throw new BadRequestException(
        `请先取消后期结转（${laterClosed.join('、')}），再取消本期结转`,
      )
    }

    // 12 月可能同时有损益结转和年末结转两张凭证，按倒序全部删除
    // CL-04：先回收本年度结转生成的下一年期初，再删凭证。
    // 顺序不能反：回收只依赖期间、与凭证无关，先做则任一步失败都能再点一次「反结账」补救；
    // 若先删凭证后回收失败，凭证已没了，重试会 404「本期尚未结转」，次年残留期初无法再回收。
    const reclaimed = await this.reclaimCarriedForward(period)
    for (const voucher of existingList.sort((a, b) => b.voucherNo - a.voucherNo)) {
      // 反审核已支持从 POSTED 一步退回 DRAFT（同步清理派生资金流水），无需先 unpost 触发后续期间拦截
      if (voucher.status === VoucherStatus.POSTED || voucher.status === VoucherStatus.APPROVED) {
        await this.vouchersService.unapprove(voucher.id, operator, {
          allowClosing: true,
          bypassPermissions: true,
          reason,
        })
      }
      await this.vouchersService.remove(voucher.id, operator, { allowClosing: true, bypassStatusCheck: true, bypassPermissions: true })
    }
    // 反结账是破坏性操作，必须留痕（谁、什么原因、删了哪几张凭证）
    await this.systemService.record({
      userId: operator.id,
      username: operator.nickname || operator.id,
      module: 'closing',
      action: '反结账（取消期末结转）',
      method: 'POST',
      path: '/closing/rollback',
      params: JSON.stringify({
        period,
        reason,
        vouchers: existingList.map((v) => `${v.word}-${v.voucherNo}`),
        reclaimedInitialBalances: reclaimed,
      }),
    })
    return { message: `${period} 期间结转已取消`, reason }
  }

  // ==================== 内部 ====================

  /**
   * CL-04：反结账回收——删除本年度结转生成的下一年期初余额。
   *
   * 只删带 sourceType=carried_forward 标记的行（系统自己写的），
   * 用户手工录入的期初（manual）一条都不动。非 12 月结转不会写下一年期初，
   * 直接返回 0；回收条数写进审计，便于事后追溯反结账影响了哪些数据。
   */
  private async reclaimCarriedForward(period: number): Promise<number> {
    if (period % 100 !== 12) return 0
    const year = Math.floor(period / 100)
    const companyId = requireCompanyId()
    // 只有本年 12 月结转会写「下一年」的期初，因此 fiscalYear + sourceType 已足以定位；
    // 再叠加 carriedFromYear 会漏掉历史版本写入、未记录来源年份的旧行。
    // 期初纵表与期初主表没有数据库级联，删除下年系统结转期初时须一并清理其辅助核算行，
    // 否则反结账后 fin_initial_balance_aux 会残留孤儿记录。
    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(InitialBalance)
      const rows = await repo.find({
        where: { companyId, fiscalYear: year + 1, sourceType: InitialBalanceSource.CARRIED_FORWARD },
        select: ['id'],
      })
      if (!rows.length) return 0
      await this.auxValue.deleteInitialAux(manager, rows.map((r) => r.id))
      const result = await repo.delete({ id: In(rows.map((r) => r.id)) })
      return result.affected ?? rows.length
    })
  }

  /**
   * 汇总本期之前（含本期、不含本期结转凭证）的损益余额，并组装结转分录。
   */
  private async build(period: number): Promise<{
    rows: ProfitRow[]
    entries: VoucherEntryDto[]
    expenseCents: number
    revenueCents: number
    profitCents: number
    profitAccount: Account | null
  }> {
    const profitAccount = await this.accountRepo.findOne({ where: { code: PROFIT_ACCOUNT_CODE } })
    const accounts = await this.accountRepo.find({
      where: { category: AccountCategory.PROFIT },
      order: { code: 'ASC' },
    })
    const leafMap = new Map(accounts.filter((a) => a.isLeaf && a.status === 1).map((a) => [a.id, a]))
    if (!leafMap.size) {
      return { rows: [], entries: [], expenseCents: 0, revenueCents: 0, profitCents: 0, profitAccount }
    }

    // 只取「本期发生额」的明细行，经辅助核算服务解析（纵表优先、旧列回退）后
    // 按「科目 + 完整辅助核算组合」聚合；不再在 SQL 里硬编码四个旧列。
    const rawEntries = await this.entryRepo
      .createQueryBuilder('e')
      .select('e.id', 'id')
      .addSelect('e.companyId', 'companyId')
      .addSelect('e.accountId', 'accountId')
      .addSelect('e.partnerId', 'partnerId')
      .addSelect('e.departmentId', 'departmentId')
      .addSelect('e.projectId', 'projectId')
      .addSelect('e.employeeId', 'employeeId')
      .addSelect('e.debit', 'debit')
      .addSelect('e.credit', 'credit')
      .innerJoin(
        Voucher,
        'v',
        'v.id = e.voucherId AND v.company_id = e.company_id AND v.period = :period AND v.status = :status',
        {
          period,
          status: VoucherStatus.POSTED,
        },
      )
      .where('e.accountId IN (:...accountIds)', { accountIds: Array.from(leafMap.keys()) })
      .getRawMany<{ id: string; accountId: string; debit: number | string | null; credit: number | string | null }>()
    const resolvedEntries = await this.auxValue.readEntries(rawEntries)
    type Group = { accountId: string; aux: AuxMap; debitCents: number; creditCents: number }
    const grouped = new Map<string, Group>()
    for (const e of resolvedEntries) {
      const key = `${e.accountId}|${auxKeyOf(e.aux)}`
      const g = grouped.get(key) ?? { accountId: e.accountId, aux: { ...e.aux }, debitCents: 0, creditCents: 0 }
      g.debitCents += toCents(e.debit ?? 0)
      g.creditCents += toCents(e.credit ?? 0)
      grouped.set(key, g)
    }

    const rows: ProfitRow[] = []
    const entries: VoucherEntryDto[] = []
    let expenseCents = 0
    let revenueCents = 0

    for (const g of grouped.values()) {
      const account = leafMap.get(g.accountId)
      if (!account) continue
      const net = g.debitCents - g.creditCents
      if (net === 0) continue

      const isDebitBalance = net > 0
      const cents = Math.abs(net)
      const auxIds = auxIdsOf(g.aux)
      const legacy = {
        partnerId: auxIds.partner ?? undefined,
        departmentId: auxIds.department ?? undefined,
        projectId: auxIds.project ?? undefined,
        employeeId: auxIds.employee ?? undefined,
      }

      rows.push({
        accountId: account.id,
        accountCode: account.code,
        accountName: account.name,
        direction: isDebitBalance ? BalanceDirection.DEBIT : BalanceDirection.CREDIT,
        amount: fromCents(cents),
        closingDirection: isDebitBalance ? BalanceDirection.CREDIT : BalanceDirection.DEBIT,
        partnerId: legacy.partnerId ?? null,
        departmentId: legacy.departmentId ?? null,
        projectId: legacy.projectId ?? null,
        employeeId: legacy.employeeId ?? null,
        partnerName: g.aux.partner?.valueName ?? null,
        departmentName: g.aux.department?.valueName ?? null,
        projectName: g.aux.project?.valueName ?? null,
        employeeName: g.aux.employee?.valueName ?? null,
        aux: g.aux,
        auxNames: auxNamesOf(g.aux),
      })

      // 借方余额（费用/支出）→ 贷该科目；贷方余额（收入）→ 借该科目
      if (isDebitBalance) {
        expenseCents += cents
        entries.push({
          summary: CLOSING_SUMMARY,
          accountId: account.id,
          ...legacy,
          aux: auxIds,
          credit: fromCents(cents),
        })
      } else {
        revenueCents += cents
        entries.push({
          summary: CLOSING_SUMMARY,
          accountId: account.id,
          ...legacy,
          aux: auxIds,
          debit: fromCents(cents),
        })
      }
    }

    // 本年利润：盈利记贷方，亏损记借方
    const profitCents = revenueCents - expenseCents
    if (profitCents !== 0 && profitAccount) {
      entries.push(
        profitCents > 0
          ? { summary: CLOSING_SUMMARY, accountId: profitAccount.id, credit: fromCents(profitCents) }
          : { summary: CLOSING_SUMMARY, accountId: profitAccount.id, debit: fromCents(-profitCents) },
      )
    }

    return { rows, entries, expenseCents, revenueCents, profitCents, profitAccount }
  }

  /**
   * 按当前数据重算结转指纹（CL-09）。
   *
   * 取数与 build() 完全同源：本期已审核凭证、损益类末级科目、按辅助核算拆分。
   * 任一条被审核 / 反审核 / 修改金额，条数或金额合计都会变化，指纹随之失效。
   */
  private async computeFingerprint(period: number): Promise<string> {
    const raw = await this.entryRepo
      .createQueryBuilder('e')
      .select('COUNT(1)', 'cnt')
      .addSelect('SUM(e.debit)', 'debit')
      .addSelect('SUM(e.credit)', 'credit')
      .innerJoin(
        Voucher,
        'v',
        'v.id = e.voucherId AND v.company_id = e.company_id AND v.period = :period AND v.status = :status',
        { period, status: VoucherStatus.POSTED },
      )
      .innerJoin(Account, 'a', 'a.id = e.accountId AND a.company_id = e.company_id')
      .where('a.category = :category', { category: AccountCategory.PROFIT })
      .andWhere('a.is_leaf = 1')
      .andWhere('a.status = 1')
      .getRawOne<{ cnt: number | string | null; debit: number | string | null; credit: number | string | null }>()

    return buildFingerprint(
      Number(raw?.cnt ?? 0) || 0,
      toCents(raw?.debit ?? 0),
      toCents(raw?.credit ?? 0),
    )
  }

  /**
   * 年末结转：把 3102 本年利润的累计余额转入 3103.01 未分配利润。
   * 只在 12 月生成；盈利时 借 3102 / 贷 3103.01，亏损时反向。
   */
  private async buildYearEnd(
    period: number,
    profitCents: number,
  ): Promise<{
    profitBalance: number
    direction: BalanceDirection
    entries: VoucherEntryDto[]
    undistributedAccount: { id: string; code: string; name: string } | null
  } | null> {
    if (period % 100 !== 12) return null

    const [profitAccount, undistributed] = await Promise.all([
      this.accountRepo.findOne({ where: { code: PROFIT_ACCOUNT_CODE } }),
      this.accountRepo.findOne({ where: { code: UNDISTRIBUTED_PROFIT_CODE } }),
    ])
    if (!profitAccount) return null
    if (!undistributed) {
      throw new BadRequestException(
        `未找到「未分配利润」科目（编码 ${UNDISTRIBUTED_PROFIT_CODE}），请先在会计科目中维护`,
      )
    }

    // 3102 在本次结转前的余额（排除本期结转凭证）
    const raw = await this.entryRepo
      .createQueryBuilder('e')
      .select('SUM(e.debit)', 'debit')
      .addSelect('SUM(e.credit)', 'credit')
      .innerJoin(
        Voucher,
        'v',
        'v.id = e.voucherId AND v.company_id = e.company_id AND v.period <= :period AND v.status = :status AND NOT (v.sourceType = :closingType AND v.sourceId = :closingId)',
        {
          period,
          status: VoucherStatus.POSTED,
          closingType: VoucherSource.CLOSING,
          closingId: String(period),
        },
      )
      .where('e.accountId = :accountId', { accountId: profitAccount.id })
      .getRawOne<{ debit: number | string | null; credit: number | string | null }>()

    // 借方为正；利润结转会贷记 3102，所以减去 profitCents
    const netCents = toCents(raw?.debit ?? 0) - toCents(raw?.credit ?? 0) - profitCents
    const cents = Math.abs(netCents)
    if (cents === 0) {
      return {
        profitBalance: 0,
        direction: BalanceDirection.CREDIT,
        entries: [],
        undistributedAccount: {
          id: undistributed.id,
          code: undistributed.code,
          name: undistributed.name,
        },
      }
    }

    const entries: VoucherEntryDto[] =
      netCents < 0
        ? [
            { summary: YEAR_END_SUMMARY, accountId: profitAccount.id, debit: fromCents(cents) },
            { summary: YEAR_END_SUMMARY, accountId: undistributed.id, credit: fromCents(cents) },
          ]
        : [
            { summary: YEAR_END_SUMMARY, accountId: undistributed.id, debit: fromCents(cents) },
            { summary: YEAR_END_SUMMARY, accountId: profitAccount.id, credit: fromCents(cents) },
          ]

    return {
      profitBalance: fromCents(cents),
      direction: netCents < 0 ? BalanceDirection.CREDIT : BalanceDirection.DEBIT,
      entries,
      undistributedAccount: {
        id: undistributed.id,
        code: undistributed.code,
        name: undistributed.name,
      },
    }
  }

  /**
   * 年末结转后，把 12/31 的资产负债表科目余额结转到下一年期初。
   *
   * CL-04 覆盖式重跑：先删掉下一年由系统结转生成的期初（sourceType=carried_forward），
   * 再按当前余额重算写入；用户手工录入的期初（sourceType=manual）一律保留，
   * 同键（科目 + 辅助核算）已被手工占用时跳过该键并计入 manualConflicts，
   * 交给用户在「期初余额」里自行裁决，系统不擅自覆盖人工数据。
   */
  private async carryForwardNextYear(
    period: number,
    operator: Operator,
    manager: EntityManager,
  ): Promise<CarryForwardResult> {
    const year = Math.floor(period / 100)
    const nextYear = year + 1
    const yearStart = year * 100 + 1
    const companyId = requireCompanyId()
    const initialBalanceRepo = manager.getRepository(InitialBalance)

    // 先清掉上一年度结转留下的痕迹，保证重跑不会翻倍（幂等）
    const staleCarried = await initialBalanceRepo.find({
      where: { companyId, fiscalYear: nextYear, sourceType: InitialBalanceSource.CARRIED_FORWARD },
      select: ['id'],
    })
    if (staleCarried.length) {
      await this.auxValue.deleteInitialAux(manager, staleCarried.map((r) => r.id))
    }
    await initialBalanceRepo.delete({
      companyId,
      fiscalYear: nextYear,
      sourceType: InitialBalanceSource.CARRIED_FORWARD,
    })
    // 下一年仍保留的手工期初：同键不允许被系统覆盖
    const manualRaw = await initialBalanceRepo.find({
      where: { companyId, fiscalYear: nextYear, sourceType: InitialBalanceSource.MANUAL },
    })
    const manualRows = await this.auxValue.readInitialBalances(manualRaw, { manager })
    const manualKeys = new Set(
      manualRows.map((r) => `${r.accountId}|${auxKeyOf(r.aux)}`),
    )

    const accounts = await this.accountRepo.find()
    const accountMap = new Map(accounts.map((a) => [a.id, a]))
    const balanceAccountIds = new Set(
      accounts.filter((a) => a.category !== AccountCategory.PROFIT).map((a) => a.id),
    )

    type CarryItem = {
      accountId: string
      partnerId: string | null
      departmentId: string | null
      projectId: string | null
      employeeId: string | null
      aux: AuxMap
      netCents: number
    }
    const totals = new Map<string, CarryItem>()
    const ensureItem = (accountId: string, aux: AuxMap): CarryItem => {
      const key = `${accountId}|${auxKeyOf(aux)}`
      let item = totals.get(key)
      if (!item) {
        const ids = auxIdsOf(aux)
        item = {
          accountId,
          partnerId: ids.partner ?? null,
          departmentId: ids.department ?? null,
          projectId: ids.project ?? null,
          employeeId: ids.employee ?? null,
          aux: { ...aux },
          netCents: 0,
        }
        totals.set(key, item)
      }
      return item
    }

    // 本年已有期初余额先计入（下一年期初 = 本年年初 + 本年发生）
    const currentRaw = await initialBalanceRepo.find({ where: { companyId, fiscalYear: year } })
    const currentOpenings = await this.auxValue.readInitialBalances(currentRaw, { manager })
    for (const row of currentOpenings) {
      if (!balanceAccountIds.has(row.accountId)) continue
      const item = ensureItem(row.accountId, row.aux)
      item.netCents +=
        row.direction === BalanceDirection.DEBIT ? toCents(row.amount) : -toCents(row.amount)
    }

    // 本年已审核凭证发生额（走事务内 manager，才能读到本次刚生成的结转凭证）
    const entryRepo = new CompanyScopedRepository(manager.getRepository(VoucherEntry), VoucherEntry)
    const rawDetail = await entryRepo
      .createQueryBuilder('e')
      .select('e.id', 'id')
      .addSelect('e.companyId', 'companyId')
      .addSelect('e.accountId', 'accountId')
      .addSelect('e.partnerId', 'partnerId')
      .addSelect('e.departmentId', 'departmentId')
      .addSelect('e.projectId', 'projectId')
      .addSelect('e.employeeId', 'employeeId')
      .addSelect('e.debit', 'debit')
      .addSelect('e.credit', 'credit')
      .innerJoin(
        Voucher,
        'v',
        'v.id = e.voucherId AND v.company_id = e.company_id AND v.period >= :yearStart AND v.period <= :period AND v.status = :status',
        { yearStart, period, status: VoucherStatus.POSTED },
      )
      .getRawMany<{
        id: string
        accountId: string
        debit: number | string | null
        credit: number | string | null
      }>()
    const rows = await this.auxValue.readEntries(rawDetail, { manager })

    for (const r of rows) {
      if (!balanceAccountIds.has(r.accountId)) continue
      const item = ensureItem(r.accountId, r.aux)
      item.netCents += toCents(r.debit ?? 0) - toCents(r.credit ?? 0)
    }

    const entities: InitialBalance[] = []
    const writtenAux: Array<{ aux: AuxMap }> = []
    const manualConflicts: string[] = []
    const generatedAt = new Date()
    for (const item of totals.values()) {
      if (item.netCents === 0) continue
      const account = accountMap.get(item.accountId)
      if (!account) continue
      const key = `${item.accountId}|${auxKeyOf(item.aux)}`
      // 同键已有手工期初：保留人工数据，跳过该键并回传给前端提示
      if (manualKeys.has(key)) {
        manualConflicts.push(`${account.code} ${account.name}`)
        continue
      }
      entities.push(
        initialBalanceRepo.create({
          companyId,
          fiscalYear: nextYear,
          accountId: account.id,
          accountCode: account.code,
          accountName: account.name,
          partnerId: item.partnerId,
          departmentId: item.departmentId,
          projectId: item.projectId,
          employeeId: item.employeeId,
          direction: item.netCents > 0 ? BalanceDirection.DEBIT : BalanceDirection.CREDIT,
          amount: fromCents(Math.abs(item.netCents)),
          // CL-04：打全来源标记，重跑时据此识别「系统生成的」并覆盖，人工录入的不动
          sourceType: InitialBalanceSource.CARRIED_FORWARD,
          carriedFromYear: year,
          generatedAt,
          generatedBy: operator.id,
          remark: `${year} 年末自动结转`,
        }),
      )
      writtenAux.push({ aux: item.aux })
    }
    if (entities.length) await initialBalanceRepo.save(entities)
    if (entities.length) {
      await this.auxValue.writeInitialAux(
        manager,
        companyId,
        entities.map((e, i) => ({
          id: e.id,
          fiscalYear: e.fiscalYear,
          accountId: e.accountId,
          aux: auxIdsOf(writtenAux[i]?.aux),
          auxNames: auxNamesOf(writtenAux[i]?.aux),
        })),
      )
    }
    return {
      created: entities.length,
      skipped: entities.length === 0 && manualConflicts.length > 0,
      manualConflicts,
    }
  }

  /**
   * 找出 period 之前仍有未结转损益余额的期间（升序）。
   *
   * 会计上损益类科目每月必须结平，只要以前某期还留有余额，就说明那一期漏结转；
   * 此时直接结转本期会把两个月的损益混在一张凭证里，报表口径随即失真，因此必须拒绝。
   */
  private async findUnclosedProfitPeriods(
    period: number,
    profitAccountIds: string[],
  ): Promise<number[]> {
    if (!profitAccountIds.length) return []
    const rows = await this.entryRepo
      .createQueryBuilder('e')
      .select('v.period', 'period')
      .addSelect('SUM(e.debit)', 'debit')
      .addSelect('SUM(e.credit)', 'credit')
      .innerJoin(
        Voucher,
        'v',
        'v.id = e.voucherId AND v.company_id = e.company_id AND v.period < :period AND v.status = :status',
        { period, status: VoucherStatus.POSTED },
      )
      .where('e.accountId IN (:...accountIds)', { accountIds: profitAccountIds })
      .groupBy('v.period')
      .getRawMany<{ period: number | string; debit: number | string | null; credit: number | string | null }>()

    const dirty: number[] = []
    for (const r of rows) {
      const net = toCents(r.debit ?? 0) - toCents(r.credit ?? 0)
      if (net !== 0) dirty.push(Number(r.period))
    }
    return dirty.sort((a, b) => a - b)
  }

  /**
   * 结转后断言：损益类科目在 period 期末的余额必须为零。
   *
   * 覆盖「摘要必填/辅助核算拆分不全/取数漏期间」等一切导致结转不干净的场景；
   * 断言失败会把刚生成的结转凭证回滚，避免库里留下半套数据。
   */
  private async assertProfitCleared(
    period: number,
    profitAccountIds: string[],
    manager?: EntityManager,
  ): Promise<void> {
    if (!profitAccountIds.length) return
    // 必须把刚生成的结转凭证算进来：结转分录本身就是为了把损益余额冲平，
    // 排除它去断言「余额为零」永远不成立（任何有损益发生额的期间都会被误拒）。
    // 事务内必须复用同一 manager，否则读到的是事务外的旧快照，断言恒成立却无意义
    const entryRepo = manager
      ? new CompanyScopedRepository(manager.getRepository(VoucherEntry), VoucherEntry)
      : this.entryRepo
    const raw = await entryRepo
      .createQueryBuilder('e')
      .select('SUM(e.debit)', 'debit')
      .addSelect('SUM(e.credit)', 'credit')
      .innerJoin(
        Voucher,
        'v',
        'v.id = e.voucherId AND v.company_id = e.company_id AND v.period <= :period AND v.status = :status',
        { period, status: VoucherStatus.POSTED },
      )
      .where('e.accountId IN (:...accountIds)', { accountIds: profitAccountIds })
      .getRawOne<{ debit: number | string | null; credit: number | string | null }>()
    const net = toCents(raw?.debit ?? 0) - toCents(raw?.credit ?? 0)
    if (net !== 0) {
      throw new BadRequestException(
        `结转后损益类科目余额未清零（差额 ${fromCents(net)} 元），已回滚本次结转，请检查损益发生额与辅助核算`,
      )
    }
  }

  /** 当前期间的结转凭证（未作废） */
  private async findClosingVoucher(
    period: number,
    manager?: EntityManager,
  ): Promise<Voucher | null> {
    const list = await this.findClosingVouchers(period, manager)
    if (!list.length) return null
    return list.sort((a, b) => b.voucherNo - a.voucherNo)[0]
  }

  /** 当前期间的所有结转凭证（损益结转 + 年末结转），未作废 */
  private async findClosingVouchers(
    period: number,
    manager?: EntityManager,
  ): Promise<Voucher[]> {
    const voucherRepo = manager
      ? new CompanyScopedRepository(manager.getRepository(Voucher), Voucher)
      : this.voucherRepo
    const list = await voucherRepo.find({ where: { sourceType: VoucherSource.CLOSING } })
    return list
      .filter((v) => v.sourceId === String(period) && v.status !== VoucherStatus.CANCELLED)
      .sort((a, b) => b.voucherNo - a.voucherNo)
  }

  /** 已结转且期间晚于 period 的期间列表 */
  private async findLaterClosingPeriods(period: number): Promise<number[]> {
    const list = await this.voucherRepo.find({ where: { sourceType: VoucherSource.CLOSING } })
    const periods = new Set<number>()
    for (const v of list) {
      if (v.status === VoucherStatus.CANCELLED) continue
      const p = Number(v.sourceId)
      if (Number.isInteger(p) && p > period) periods.add(p)
    }
    return Array.from(periods).sort()
  }

}
