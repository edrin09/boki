import { Injectable } from '@nestjs/common'
import { InjectDataSource } from '@nestjs/typeorm'
import { DataSource } from 'typeorm'
import { Company } from '../../entities/company.entity'
import { BusinessPdfService, PdfColumn } from '../../common/pdf/business-pdf.service'
import { requireCompanyId } from '../../common/company/company-context'
import { BadRequestException, NotFoundException } from '@nestjs/common'
import { Account } from '../../entities/account.entity'
import { Voucher } from '../../entities/voucher.entity'
import { VoucherEntry } from '../../entities/voucher-entry.entity'
import { InitialBalance } from '../../entities/initial-balance.entity'
import { Partner } from '../../entities/partner.entity'
import { Department } from '../../entities/department.entity'
import { Project } from '../../entities/project.entity'
import { Employee } from '../../entities/hr.entity'
import { AccountCategory, BalanceDirection, VoucherSource, VoucherStatus } from '../../common/enums'
import { toCents, fromCents } from '../../common/utils/money.util'
import { currentPeriod, periodToYear, yearStartDate } from '../../common/utils/date.util'
import { CompanyScopedRepository } from '../../common/company/company.repository'
import { InjectCompanyRepo } from '../../common/company/company-repo.decorator'
import { DataScopeService, DataScopeFilter } from '../../common/company/data-scope.service'
import { AuxValueService, CORE_AUX_FIELDS, AuxMap } from '../auxiliary/aux-value.service'
import type { BooksQueryDto, LedgerQueryDto, SummaryQueryDto, AuxBalanceQueryDto } from './dto/books.dto'
import {
  AmountSet,
  BalanceEntryRow,
  aggregateBalances,
  aggregatePeriodAmounts,
  applyEntryToRunning,
  categoryTotalsFromBalances,
  computeRunningBalance,
  describeRunning,
  emptyAmount,
  signedCategoryTotalsFromBalances,
  splitBalanceColumns,
  toPeriodAmounts,
} from './balance-core'

/** 对外暴露的余额字段 */
export interface SerializedAmounts {
  openingDebit: number
  openingCredit: number
  openingBalance: number
  openingDirection: BalanceDirection
  periodDebit: number
  periodCredit: number
  closingDebit: number
  closingCredit: number
  closingBalance: number
  closingDirection: BalanceDirection
}

/** 分录 + 所属凭证的合并行（SQL 层 JOIN 后产出） */
interface EntryWithVoucher {
  id: string
  voucherId: string
  summary: string
  accountId: string
  accountCode: string
  accountName: string
  partnerId: string | null
  departmentId: string | null
  projectId: string | null
  employeeId: string | null
  debit: number | string
  credit: number | string
  sort: number
  period: number
  voucherDate: string
  word: string
  voucherNo: number
  status: string
  aux?: AuxMap
  auxNames?: Record<string, string>
}

/** 年初数比对单行（IB-08） */
export interface YearBeginCompareRow {
  accountId: string
  code: string
  name: string
  beginDebit: number
  beginCredit: number
  prevCloseDebit: number
  prevCloseCredit: number
  diffDebit: number
  diffCredit: number
  matched: boolean
}

/** 年初数比对结果（IB-08） */
export interface YearBeginCompareResult {
  comparable: boolean
  fiscalYear: number
  prevFiscalYear: number
  rows: YearBeginCompareRow[]
  /** 不匹配科目数（仅 comparable=true 时返回） */
  mismatched?: number
  /** 借贷合计（仅 comparable=true 时返回） */
  totals?: {
    beginDebit: number
    beginCredit: number
    prevCloseDebit: number
    prevCloseCredit: number
    diffDebit: number
    diffCredit: number
  }
}

/** 取数范围 */
export interface BalanceRange {
  startPeriod?: number
  endPeriod?: number
  fiscalYear?: number
}

/** 取数选项 */
export interface BalanceOptions {
  includeUnapproved?: boolean
  excludeClosing?: boolean
  accountId?: string
  /** IC-10：显式数据范围（内部调用可传；缺省按当前请求实时解析） */
  dataScope?: DataScopeFilter
}

const TOTAL_KEYS = ['openingDebit', 'openingCredit', 'periodDebit', 'periodCredit', 'closingDebit', 'closingCredit'] as const

/** 辅助核算组合键：按维度 code 排序拼接，仅包含有值的维度 */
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

/** 通用维度过滤：兼容旧四维参数，并支持任意已注册维度（aux=code:valueId） */
const buildAuxFilter = (query: {
  partnerIds?: string[]
  departmentIds?: string[]
  projectIds?: string[]
  employeeIds?: string[]
  aux?: string[]
}): Map<string, Set<string>> => {
  const auxFilter = new Map<string, Set<string>>()
  const addAuxFilter = (code: string, ids: string[] | undefined) => {
    if (!code || !ids?.length) return
    const set = auxFilter.get(code) ?? new Set<string>()
    for (const id of ids) if (id) set.add(String(id))
    if (set.size) auxFilter.set(code, set)
  }
  addAuxFilter('partner', query.partnerIds)
  addAuxFilter('department', query.departmentIds)
  addAuxFilter('project', query.projectIds)
  addAuxFilter('employee', query.employeeIds)
  for (const raw of query.aux ?? []) {
    const text = String(raw ?? '')
    const idx = text.indexOf(':')
    if (idx <= 0) continue
    addAuxFilter(text.slice(0, idx).trim(), [text.slice(idx + 1).trim()])
  }
  return auxFilter
};

const matchesAuxFilter = (
  aux: Record<string, { valueId?: string }> | undefined | null,
  filter: Map<string, Set<string>>,
): boolean => {
  for (const [code, ids] of filter) {
    const valueId = aux?.[code]?.valueId
    if (!valueId || !ids.has(String(valueId))) return false
  }
  return true
}

@Injectable()
export class BooksService {
  constructor(
    @InjectCompanyRepo(Account) private readonly accountRepo: CompanyScopedRepository<Account>,
    @InjectCompanyRepo(Voucher) private readonly voucherRepo: CompanyScopedRepository<Voucher>,
    @InjectCompanyRepo(VoucherEntry) private readonly entryRepo: CompanyScopedRepository<VoucherEntry>,
    @InjectCompanyRepo(InitialBalance)
    private readonly initialBalanceRepo: CompanyScopedRepository<InitialBalance>,
    @InjectCompanyRepo(Partner) private readonly partnerRepo: CompanyScopedRepository<Partner>,
    @InjectCompanyRepo(Department) private readonly deptRepo: CompanyScopedRepository<Department>,
    @InjectCompanyRepo(Project) private readonly projectRepo: CompanyScopedRepository<Project>,
    @InjectCompanyRepo(Employee) private readonly employeeRepo: CompanyScopedRepository<Employee>,
    private readonly dataScope: DataScopeService,
    private readonly pdf: BusinessPdfService,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly auxValue: AuxValueService,
  ) {}

  // ==================== 公共计算内核 ====================

  /**
   * 统一取数入口（BK-09）：期初余额 + 凭证分录 → 科目六槽金额集合。
   * 纯计算由 balance-core 承担，本方法只负责按账套取数。
   * 期初口径（BK-04）：以「起始期间所在会计年度年初」为基准，
   * 该基准到 startPeriod 之前的发生额并入期初，保证跨年区间 = 分段累加。
   */
  async getBalances(
    range: BalanceRange = {},
    options: BalanceOptions = {},
  ): Promise<{
    balances: Map<string, AmountSet>
    accounts: Account[]
    startPeriod: number
    endPeriod: number
    fiscalYear: number
  }> {
    const endPeriod = range.endPeriod ?? currentPeriod()
    const startPeriod = range.startPeriod ?? endPeriod

    if (startPeriod > endPeriod) {
      throw new BadRequestException('起始期间不能大于结束期间')
    }

    // fiscalYear 与 yearStart 口径一致化：年初不得晚于起始期间
    let fiscalYear = range.fiscalYear ?? periodToYear(startPeriod)
    if (fiscalYear * 100 + 1 > startPeriod) fiscalYear = periodToYear(startPeriod)
    const yearStart = fiscalYear * 100 + 1

    // IC-10：部门数据范围按分录 departmentId 过滤；all 用户 scopedDeptIds=undefined，结果完全不变
    const scope = options.dataScope ?? (await this.dataScope.resolveCurrent())
    const scopedDeptIds = scope.all ? undefined : scope.departmentIds

    const accounts = await this.accountRepo.find({ order: { code: 'ASC' } })

    const initialRows = (await this.initialBalanceRepo.find({ where: { fiscalYear } })).filter(
      (r) =>
        scopedDeptIds === undefined ||
        (!!r.departmentId && scopedDeptIds.includes(r.departmentId)),
    )

    const entries =
      scopedDeptIds !== undefined && scopedDeptIds.length === 0
        ? []
        : await this.loadEntriesWithVoucher({
            accountId: options.accountId,
            fromPeriod: yearStart,
            toPeriod: endPeriod,
            includeUnapproved: options.includeUnapproved,
            excludeClosing: options.excludeClosing,
            departmentIds: scopedDeptIds,
          })

    const balances = aggregateBalances(
      accounts.map((a) => ({ id: a.id, parentId: a.parentId, direction: a.direction })),
      initialRows.map((r) => ({ accountId: r.accountId, direction: r.direction, amount: r.amount })),
      entries as BalanceEntryRow[],
      startPeriod,
    )

    return { balances, accounts, startPeriod, endPeriod, fiscalYear }
  }

  /**
   * 年初数比对（IB-08）：本年「期初余额」vs 上年「年末余额」，逐末级科目核对。
   *
   * 口径：本年年初取 fin_initial_balance 该年度行（按借贷方向分列求和）；
   * 上年年末取 getBalances 在「上年 1 月 → 上年 12 月」区间的期末列 closeDebit/closeCredit。
   * 只比末级科目——父级由 aggregateBalances 自动汇总，参与比对会重复计算。
   *
   * 上年整年没有任何期初、也没有任何已审核凭证时，本接口没有可比对象，
   * 返回 comparable=false 而不是报错：新建账套第一年就是这种情况。
   */
  async compareYearBegin(fiscalYear: number): Promise<YearBeginCompareResult> {
    const year = Number(fiscalYear)
    if (!Number.isInteger(year) || year < 1900 || year > 2999) {
      throw new BadRequestException('会计年度不合法')
    }
    const prevYear = year - 1

    const accounts = await this.accountRepo.find({ order: { code: 'ASC' } })
    const leafAccounts = accounts.filter((a) => a.isLeaf)

    const [beginRows, prevHasData] = await Promise.all([
      this.initialBalanceRepo.find({ where: { fiscalYear: year } }),
      this.yearHasData(prevYear),
    ])

    if (!prevHasData) {
      return { comparable: false, fiscalYear: year, prevFiscalYear: prevYear, rows: [] }
    }

    // 本年年初：期初余额表按方向拆借贷两列
    const beginDebit = new Map<string, number>()
    const beginCredit = new Map<string, number>()
    for (const row of beginRows) {
      const cents = toCents(row.amount)
      const target = row.direction === BalanceDirection.DEBIT ? beginDebit : beginCredit
      target.set(row.accountId, (target.get(row.accountId) ?? 0) + cents)
    }

    // 上年年末：整年区间取期末列（closeDebit/closeCredit 已是净额拆列，不会借贷同挂）
    const prev = await this.getBalances({
      fiscalYear: prevYear,
      startPeriod: prevYear * 100 + 1,
      endPeriod: prevYear * 100 + 12,
    })

    const rows: YearBeginCompareRow[] = []
    const totals = { beginDebit: 0, beginCredit: 0, prevCloseDebit: 0, prevCloseCredit: 0 }
    for (const account of leafAccounts) {
      const set = prev.balances.get(account.id)
      const bd = beginDebit.get(account.id) ?? 0
      const bc = beginCredit.get(account.id) ?? 0
      const pd = set?.closeDebit ?? 0
      const pc = set?.closeCredit ?? 0
      if (bd === 0 && bc === 0 && pd === 0 && pc === 0) continue

      const diffDebit = bd - pd
      const diffCredit = bc - pc
      rows.push({
        accountId: account.id,
        code: account.code,
        name: account.fullName || account.name,
        beginDebit: fromCents(bd),
        beginCredit: fromCents(bc),
        prevCloseDebit: fromCents(pd),
        prevCloseCredit: fromCents(pc),
        diffDebit: fromCents(diffDebit),
        diffCredit: fromCents(diffCredit),
        matched: diffDebit === 0 && diffCredit === 0,
      })
      totals.beginDebit += bd
      totals.beginCredit += bc
      totals.prevCloseDebit += pd
      totals.prevCloseCredit += pc
    }

    return {
      comparable: true,
      fiscalYear: year,
      prevFiscalYear: prevYear,
      rows,
      mismatched: rows.filter((r) => !r.matched).length,
      totals: {
        beginDebit: fromCents(totals.beginDebit),
        beginCredit: fromCents(totals.beginCredit),
        prevCloseDebit: fromCents(totals.prevCloseDebit),
        prevCloseCredit: fromCents(totals.prevCloseCredit),
        diffDebit: fromCents(totals.beginDebit - totals.prevCloseDebit),
        diffCredit: fromCents(totals.beginCredit - totals.prevCloseCredit),
      },
    }
  }

  /** 该会计年度是否有可比数据：存在期初余额行，或存在已审核凭证分录 */
  private async yearHasData(fiscalYear: number): Promise<boolean> {
    const initialCount = await this.initialBalanceRepo.count({ where: { fiscalYear } })
    if (initialCount > 0) return true
    const raw = await this.entryRepo
      .createQueryBuilder('e')
      .innerJoin(
        Voucher,
        'v',
        'v.id = e.voucherId AND v.company_id = e.company_id AND v.deleted_at IS NULL',
      )
      .select('COUNT(1)', 'cnt')
      .where('v.period >= :from AND v.period <= :to', {
        from: fiscalYear * 100 + 1,
        to: fiscalYear * 100 + 12,
      })
      .andWhere('v.status = :status', { status: VoucherStatus.POSTED })
      .getRawOne<{ cnt: number | string }>()
    return Number(raw?.cnt ?? 0) > 0
  }

  /** 兼容旧调用点：余额表/总账/试算平衡共用 */
  async computeBalances(query: BooksQueryDto): Promise<{
    balances: Map<string, AmountSet>
    accounts: Account[]
    startPeriod: number
    endPeriod: number
    fiscalYear: number
  }> {
    return this.getBalances(query, { includeUnapproved: query.includeUnapproved })
  }

  /**
   * SQL 层 JOIN 凭证表取分录（BK-06）：期间条件下推到 WHERE，
   * 排序为 voucherDate → word → voucherNo → sort，保证跨凭证时间线正确。
   */
  private async loadEntriesWithVoucher(params: {
    accountId?: string
    fromPeriod: number
    toPeriod: number
    includeUnapproved?: boolean
    excludeClosing?: boolean
    /** IC-10：限定分录 departmentId 在允许集合内（undefined 表示不限） */
    departmentIds?: string[]
  }): Promise<EntryWithVoucher[]> {
    if (params.departmentIds && params.departmentIds.length === 0) return []
    const joinConditions = [
      'v.id = e.voucherId',
      'v.company_id = e.company_id',
      'v.period >= :fromPeriod',
      'v.period <= :toPeriod',
      // 软删除的凭证不再计入账簿（VO-05/AU-02）。TypeORM 会给实体查询自动加
      // deleted_at IS NULL，但这里 join 条件是自己拼的字符串，必须显式写。
      'v.deleted_at IS NULL',
    ]
    if (params.includeUnapproved) {
      joinConditions.push('v.status IN (:...statuses)')
    } else {
      joinConditions.push('v.status = :approvedStatus')
    }
    if (params.excludeClosing) {
      // 列名必须与实体一致：voucher.entity.ts 的 sourceType 未指定 name，落库为 sourceType
      joinConditions.push('v.sourceType != :closingSource')
    }

    const qb = this.entryRepo
      .createQueryBuilder('e')
      .innerJoin(Voucher, 'v', joinConditions.join(' AND '))
      .select([
        'e.companyId AS companyId',
        'e.id AS id',
        'e.voucherId AS voucherId',
        'e.summary AS summary',
        'e.accountId AS accountId',
        'e.accountCode AS accountCode',
        'e.accountName AS accountName',
        'e.partnerId AS partnerId',
        'e.departmentId AS departmentId',
        'e.projectId AS projectId',
        'e.employeeId AS employeeId',
        'e.debit AS debit',
        'e.credit AS credit',
        'e.sort AS sort',
        'v.period AS period',
        'v.voucherDate AS voucherDate',
        'v.word AS word',
        'v.voucherNo AS voucherNo',
        'v.status AS status',
      ])
      .setParameters({
        fromPeriod: params.fromPeriod,
        toPeriod: params.toPeriod,
        approvedStatus: VoucherStatus.POSTED,
        statuses: [VoucherStatus.POSTED, VoucherStatus.APPROVED, VoucherStatus.DRAFT],
        closingSource: VoucherSource.CLOSING,
      })
      .orderBy('v.voucherDate', 'ASC')
      .addOrderBy('v.word', 'ASC')
      .addOrderBy('v.voucherNo', 'ASC')
      .addOrderBy('e.sort', 'ASC')

    if (params.accountId) qb.andWhere('e.accountId = :accountId', { accountId: params.accountId })
    if (params.departmentIds) {
      qb.andWhere('e.departmentId IN (:...departmentIds)', { departmentIds: params.departmentIds })
    }

    const rows = await qb.getRawMany()
    // 统一经辅助核算服务解析（纵表优先、旧四列回退），并镜像旧四列
    const resolved = await this.auxValue.readEntries(rows as Array<Record<string, any>>)
    return resolved as unknown as EntryWithVoucher[]
  }

  /** 将 cents 汇总值转换为元 */
  private toAmount(cents: number): number {
    return fromCents(cents)
  }

  private serialize(set: AmountSet): SerializedAmounts {
    const openColumns = splitBalanceColumns(set.openDebit, set.openCredit)
    const openNormal = describeRunning(
      BalanceDirection.DEBIT,
      set.openDebit - set.openCredit,
    )
    const closeNormal = describeRunning(
      BalanceDirection.DEBIT,
      set.closeDebit - set.closeCredit,
    )
    return {
      openingDebit: this.toAmount(openColumns.debit),
      openingCredit: this.toAmount(openColumns.credit),
      openingBalance: this.toAmount(openNormal.amount),
      openingDirection: openNormal.direction,
      periodDebit: this.toAmount(set.periodDebit),
      periodCredit: this.toAmount(set.periodCredit),
      closingDebit: this.toAmount(set.closeDebit),
      closingCredit: this.toAmount(set.closeCredit),
      closingBalance: this.toAmount(closeNormal.amount),
      closingDirection: closeNormal.direction,
    }
  }

  // ==================== 总账 ====================

  /**
   * 总账：按科目 + 日期区间逐笔列出并计算余额。
   * 方向标签（BK-03）：running 正数为科目正常方向，负数为反方向。
   */
  async ledger(query: LedgerQueryDto & { accountId: string }): Promise<any> {
    const account = await this.accountRepo.findOne({ where: { id: query.accountId } })
    if (!account) throw new NotFoundException('会计科目不存在')

    const scope = await this.dataScope.resolveCurrent()
    const scopedDeptIds = scope.all ? undefined : scope.departmentIds
    const { balances, startPeriod, endPeriod, fiscalYear } = await this.getBalances(query, {
      includeUnapproved: query.includeUnapproved,
      accountId: account.id,
      dataScope: scope,
    })
    const accountSet = balances.get(account.id) ?? emptyAmount()

    const auxFilter = buildAuxFilter(query)
    const allEntries = await this.loadEntriesWithVoucher({
      accountId: account.id,
      fromPeriod: startPeriod,
      toPeriod: endPeriod,
      includeUnapproved: query.includeUnapproved,
      departmentIds: scopedDeptIds,
    })
    const entries =
      auxFilter.size > 0 ? allEntries.filter((e) => matchesAuxFilter(e.aux, auxFilter)) : allEntries

    const computed = computeRunningBalance(
      { direction: account.direction },
      accountSet.openDebit,
      accountSet.openCredit,
      entries.map((e) => ({ debitCents: toCents(e.debit), creditCents: toCents(e.credit) })),
    )

    const rows = entries.map((e, index) => {
      const step = computed.steps[index]
      return {
        voucherId: e.voucherId,
        period: e.period,
        voucherDate: e.voucherDate,
        word: e.word,
        voucherNo: e.voucherNo,
        summary: e.summary,
        debit: this.toAmount(toCents(e.debit)),
        credit: this.toAmount(toCents(e.credit)),
        direction: step.direction,
        balance: this.toAmount(step.amount),
        partnerId: e.partnerId,
        departmentId: e.departmentId,
        projectId: e.projectId,
        employeeId: e.employeeId ?? null,
        aux: auxIdsOf(e.aux),
        auxNames: e.auxNames ?? {},
        status: e.status,
      }
    })

    const periodDebit = entries.reduce<number>((acc, e) => acc + toCents(e.debit), 0)
    const periodCredit = entries.reduce<number>((acc, e) => acc + toCents(e.credit), 0)

    return {
      account: {
        id: account.id,
        code: account.code,
        name: account.name,
        fullName: account.fullName,
        category: account.category,
        direction: account.direction,
      },
      period: { startPeriod, endPeriod, fiscalYear },
      summary: {
        ...this.serialize(accountSet),
        periodDebit: this.toAmount(periodDebit),
        periodCredit: this.toAmount(periodCredit),
      },
      rows,
    }
  }

  // ==================== 明细账 ====================

  /**
   * 明细账：按科目 + 辅助核算组合展开。
   * 贷方科目余额落贷方列（BK-02）；维度筛选时期初按历史累计净发生额推算（BK-07）。
   */
  async subLedger(query: LedgerQueryDto & { accountId: string }): Promise<any> {
    const account = await this.accountRepo.findOne({ where: { id: query.accountId } })
    if (!account) throw new NotFoundException('会计科目不存在')

    const endPeriod = query.endPeriod ?? currentPeriod()
    const startPeriod = query.startPeriod ?? endPeriod
    if (startPeriod > endPeriod) {
      throw new BadRequestException('起始期间不能大于结束期间')
    }
    let fiscalYear = query.fiscalYear ?? periodToYear(startPeriod)
    if (fiscalYear * 100 + 1 > startPeriod) fiscalYear = periodToYear(startPeriod)
    const yearStart = fiscalYear * 100 + 1

    const scope = await this.dataScope.resolveCurrent()
    const scopedDeptIds = scope.all ? undefined : scope.departmentIds

    const auxFilter = buildAuxFilter(query)
    const dimensionFiltered = auxFilter.size > 0

    const groupKey = (e: { aux?: AuxMap }): string => auxKeyOf(e.aux)

    // 1) 期初：年度期初余额 + 期初基准到 startPeriod 之前的发生额
    const initialRaw = (
      await this.initialBalanceRepo.find({
        where: { fiscalYear, accountId: account.id },
      })
    )
    const initialRows = (await this.auxValue.readInitialBalances(initialRaw)).filter(
      (r) =>
        scopedDeptIds === undefined ||
        (!!r.departmentId && scopedDeptIds.includes(r.departmentId)) ||
        (!!r.aux?.department?.valueId && scopedDeptIds.includes(r.aux.department.valueId)),
    )
    const groups = new Map<
      string,
      { aux: AuxMap; openDebit: number; openCredit: number; periodDebit: number; periodCredit: number }
    >()
    const ensure = (row: { aux?: AuxMap }) => {
      const key = groupKey(row)
      if (!groups.has(key)) {
        groups.set(key, { aux: row.aux ?? {}, openDebit: 0, openCredit: 0, periodDebit: 0, periodCredit: 0 })
      }
      const g = groups.get(key)!
      if (!Object.keys(g.aux).length && row.aux) g.aux = row.aux
      return g
    }
    for (const row of initialRows) {
      const g = ensure(row)
      if (row.direction === BalanceDirection.DEBIT) g.openDebit += toCents(row.amount)
      else g.openCredit += toCents(row.amount)
    }

    // 维度筛选时取全部历史，保证「维度期初 + 发生 = 期末」成立
    const fromPeriod = dimensionFiltered ? 0 : yearStart
    const entries = await this.loadEntriesWithVoucher({
      accountId: account.id,
      fromPeriod,
      toPeriod: endPeriod,
      includeUnapproved: query.includeUnapproved,
      departmentIds: scopedDeptIds,
    })

    const entriesInRange: EntryWithVoucher[] = []
    for (const e of entries) {
      const key = groupKey(e)
      const g = ensure(e)
      if (e.period < startPeriod) {
        g.openDebit += toCents(e.debit)
        g.openCredit += toCents(e.credit)
      } else {
        g.periodDebit += toCents(e.debit)
        g.periodCredit += toCents(e.credit)
        entriesInRange.push(e)
      }
    }

    // 2) 生成按辅助组合分组的明细行（借贷列按净额拆分，与科目方向无关）
    const list = Array.from(groups.entries())
      .filter(
        ([key, g]) =>
          key !== '-' ||
          g.openDebit ||
          g.openCredit ||
          g.periodDebit ||
          g.periodCredit,
      )
      .map(([key, g]) => {
        const aux = g.aux ?? {}
        const partnerId = aux.partner?.valueId ?? null
        const departmentId = aux.department?.valueId ?? null
        const projectId = aux.project?.valueId ?? null
        const employeeId = aux.employee?.valueId ?? null
        const auxNames: Record<string, string> = {}
        for (const [code, ref] of Object.entries(aux)) auxNames[code] = ref.valueName ?? ref.valueId
        const openColumns = splitBalanceColumns(g.openDebit, g.openCredit)
        const closeNet = g.openDebit - g.openCredit + g.periodDebit - g.periodCredit
        const closeColumns = splitBalanceColumns(closeNet, 0)
        return {
          key,
          partnerId: partnerId === '-' ? null : partnerId,
          partnerName: aux.partner?.valueName ?? null,
          departmentId: departmentId === '-' ? null : departmentId,
          departmentName: aux.department?.valueName ?? null,
          projectId: projectId === '-' ? null : projectId,
          projectName: aux.project?.valueName ?? null,
          employeeId: employeeId === '-' ? null : employeeId,
          employeeName: aux.employee?.valueName ?? null,
          aux: auxIdsOf(aux),
          auxNames,
          openingDebit: this.toAmount(openColumns.debit),
          openingCredit: this.toAmount(openColumns.credit),
          periodDebit: this.toAmount(g.periodDebit),
          periodCredit: this.toAmount(g.periodCredit),
          closingDebit: this.toAmount(closeColumns.debit),
          closingCredit: this.toAmount(closeColumns.credit),
          entries: [] as any[],
        }
      })
      .filter((g) => {
        for (const [code, ids] of auxFilter) {
          const valueId = g.aux?.[code]
          if (!valueId || !ids.has(valueId)) return false
        }
        return true
      })

    // 3) 明细行归属分组并逐笔累计
    const groupIndex = new Map(list.map((g) => [g.key, g]))
    const runningMap = new Map<string, number>()
    for (const g of list) {
      runningMap.set(
        g.key,
        applyEntryToRunning(account.direction, 0, toCents(g.openingDebit), toCents(g.openingCredit)),
      )
    }

    for (const e of entriesInRange) {
      const key = groupKey(e)
      const group = groupIndex.get(key)
      if (!group) continue
      const running = applyEntryToRunning(
        account.direction,
        runningMap.get(key) ?? 0,
        toCents(e.debit),
        toCents(e.credit),
      )
      runningMap.set(key, running)
      const described = describeRunning(account.direction, running)
      group.entries.push({
        voucherId: e.voucherId,
        period: e.period,
        voucherDate: e.voucherDate,
        word: e.word,
        voucherNo: e.voucherNo,
        summary: e.summary,
        debit: this.toAmount(toCents(e.debit)),
        credit: this.toAmount(toCents(e.credit)),
        direction: described.direction,
        balance: this.toAmount(described.amount),
        status: e.status,
      })
    }

    const totals = list.reduce(
      (acc, g) => ({
        openingDebit: acc.openingDebit + toCents(g.openingDebit),
        openingCredit: acc.openingCredit + toCents(g.openingCredit),
        periodDebit: acc.periodDebit + toCents(g.periodDebit),
        periodCredit: acc.periodCredit + toCents(g.periodCredit),
        closingDebit: acc.closingDebit + toCents(g.closingDebit),
        closingCredit: acc.closingCredit + toCents(g.closingCredit),
      }),
      {
        openingDebit: 0,
        openingCredit: 0,
        periodDebit: 0,
        periodCredit: 0,
        closingDebit: 0,
        closingCredit: 0,
      },
    )

    return {
      account: {
        id: account.id,
        code: account.code,
        name: account.name,
        fullName: account.fullName,
        category: account.category,
        direction: account.direction,
      },
      period: { startPeriod, endPeriod, fiscalYear },
      openingDerived: dimensionFiltered,
      openingNote: dimensionFiltered ? '维度期初为推算值（该维度历史累计净发生额）' : null,
      groups: list,
      totals: {
        openingDebit: this.toAmount(totals.openingDebit),
        openingCredit: this.toAmount(totals.openingCredit),
        periodDebit: this.toAmount(totals.periodDebit),
        periodCredit: this.toAmount(totals.periodCredit),
        closingDebit: this.toAmount(totals.closingDebit),
        closingCredit: this.toAmount(totals.closingCredit),
      },
    }
  }

  // ==================== 科目余额表 ====================

  /** 科目余额表：合计只累加明细科目（BK-01），避免父子重复累加 */
  async balanceTable(query: BooksQueryDto): Promise<any> {
    const { balances, accounts, startPeriod, endPeriod, fiscalYear } = await this.getBalances(query, {
      includeUnapproved: query.includeUnapproved,
    })

    const filterIds = query.accountIds?.length ? new Set(query.accountIds) : null
    const filterCodes = query.accountCodes?.length ? new Set(query.accountCodes) : null

    const rows = accounts
      .map((a) => {
        const set = balances.get(a.id)!
        const s = this.serialize(set)
        const hasAmount = TOTAL_KEYS.some((key) => s[key] !== 0)
        return {
          id: a.id,
          code: a.code,
          name: a.name,
          fullName: a.fullName,
          level: a.level,
          category: a.category,
          direction: a.direction,
          isLeaf: a.isLeaf,
          status: a.status,
          parentId: a.parentId,
          hasAmount,
          ...s,
        }
      })
      .filter((r) => {
        if (filterIds) return filterIds.has(r.id) || r.hasAmount
        if (filterCodes) return filterCodes.has(r.code) || r.hasAmount
        return r.hasAmount || !r.isLeaf
      })

    const leafRows = rows.filter((r) => r.isLeaf)
    const totals = leafRows.reduce(
      (acc, r) => ({
        openingDebit: acc.openingDebit + toCents(r.openingDebit),
        openingCredit: acc.openingCredit + toCents(r.openingCredit),
        periodDebit: acc.periodDebit + toCents(r.periodDebit),
        periodCredit: acc.periodCredit + toCents(r.periodCredit),
        closingDebit: acc.closingDebit + toCents(r.closingDebit),
        closingCredit: acc.closingCredit + toCents(r.closingCredit),
      }),
      {
        openingDebit: 0,
        openingCredit: 0,
        periodDebit: 0,
        periodCredit: 0,
        closingDebit: 0,
        closingCredit: 0,
      },
    )

    return {
      period: { startPeriod, endPeriod, fiscalYear },
      rows,
      totals: {
        openingDebit: this.toAmount(totals.openingDebit),
        openingCredit: this.toAmount(totals.openingCredit),
        periodDebit: this.toAmount(totals.periodDebit),
        periodCredit: this.toAmount(totals.periodCredit),
        closingDebit: this.toAmount(totals.closingDebit),
        closingCredit: this.toAmount(totals.closingCredit),
      },
    }
  }

  // ==================== 试算平衡表 ====================

  /** GAP-10：账簿 PDF 打印（科目余额表 / 试算平衡表 / 总账），与报表共用排版引擎 */
  async printPdf(
    kind: string,
    query: BooksQueryDto & { accountId?: string; accountIds?: string[]; template?: string },
    operator?: { id?: string; nickname?: string },
  ): Promise<{ buffer: Buffer; filename: string }> {
    const companyId = requireCompanyId()
    const company = await this.dataSource.getRepository(Company).findOne({ where: { id: companyId } })
    const companyName = company?.name ?? ''
    const printedAt = new Date().toLocaleString('zh-CN', { hour12: false })
    const moneyCols: PdfColumn[] = [
      { label: '期初借方', width: 62, align: 'right' },
      { label: '期初贷方', width: 62, align: 'right' },
      { label: '本期借方', width: 62, align: 'right' },
      { label: '本期贷方', width: 62, align: 'right' },
      { label: '期末借方', width: 62, align: 'right' },
      { label: '期末贷方', width: 62, align: 'right' },
    ]
    const fmt = (n: any) => Number(n ?? 0).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    if (kind === 'balance') {
      const data = await this.balanceTable(query)
      const columns: PdfColumn[] = [
        { label: '科目编码', width: 64 },
        { label: '科目名称', width: 100 },
        ...moneyCols,
      ]
      const rows = (data.rows ?? []).map((r: any) => [
        r.code, r.name, fmt(r.openingDebit), fmt(r.openingCredit), fmt(r.periodDebit), fmt(r.periodCredit), fmt(r.closingDebit), fmt(r.closingCredit),
      ])
      const t = data.totals ?? {}
      rows.push(['合计', '', fmt(t.openingDebit), fmt(t.openingCredit), fmt(t.periodDebit), fmt(t.periodCredit), fmt(t.closingDebit), fmt(t.closingCredit)])
      const buffer = await this.pdf.renderBook({
        title: '科目余额表', companyName,
        metaLines: ['期间：' + data.period?.startPeriod + ' 至 ' + data.period?.endPeriod, '单位：元'],
        columns, rows, printedBy: operator?.nickname, printedAt,
      })
      return { buffer, filename: '科目余额表_' + data.period?.endPeriod + '.pdf' }
    }
    if (kind === 'trial-balance') {
      const data = await this.trialBalance(query)
      const columns: PdfColumn[] = [
        { label: '科目编码', width: 64 },
        { label: '科目名称', width: 100 },
        ...moneyCols,
      ]
      const rows = (data.rows ?? []).map((r: any) => [
        r.code, r.name, fmt(r.openingDebit), fmt(r.openingCredit), fmt(r.periodDebit), fmt(r.periodCredit), fmt(r.closingDebit), fmt(r.closingCredit),
      ])
      const t = data.totals ?? {}
      rows.push(['合计', '', fmt(t.openingDebit), fmt(t.openingCredit), fmt(t.periodDebit), fmt(t.periodCredit), fmt(t.closingDebit), fmt(t.closingCredit)])
      rows.push(['试算结果', data.balanced ? '平衡' : '不平衡（差异 ' + fmt(data.difference) + '）', '', '', '', '', '', ''])
      const buffer = await this.pdf.renderBook({
        title: '试算平衡表', companyName,
        metaLines: ['期间：' + data.period?.startPeriod + ' 至 ' + data.period?.endPeriod, '单位：元'],
        columns, rows, printedBy: operator?.nickname, printedAt,
      })
      return { buffer, filename: '试算平衡表_' + data.period?.endPeriod + '.pdf' }
    }
    if (kind === 'ledger') {
      const accountId = query.accountId || query.accountIds?.[0]
      if (!accountId) throw new BadRequestException('请选择会计科目')
      const data = await this.ledger({ ...query, accountId })
      const columns: PdfColumn[] = [
        { label: '日期', width: 66 },
        { label: '凭证号', width: 70 },
        { label: '摘要', width: 150 },
        { label: '借方金额', width: 72, align: 'right' },
        { label: '贷方金额', width: 72, align: 'right' },
        { label: '方向', width: 34, align: 'center' },
        { label: '余额', width: 78, align: 'right' },
      ]
      const rows = (data.rows ?? []).map((r: any) => [
        String(r.voucherDate ?? '').slice(0, 10),
        r.period + '-' + r.word + '-' + String(r.voucherNo).padStart(4, '0'),
        r.summary ?? '', fmt(r.debit), fmt(r.credit), r.direction === 'credit' ? '贷' : '借', fmt(r.balance),
      ])
      const s = data.summary ?? {}
      rows.push(['合计', '', '', fmt(s.periodDebit), fmt(s.periodCredit), s.closingDirection === 'credit' ? '贷' : '借', fmt(s.closingBalance)])
      const buffer = await this.pdf.renderBook({
        title: '总账 - ' + (data.account?.code ?? '') + ' ' + (data.account?.name ?? ''), companyName,
        metaLines: ['期间：' + data.period?.startPeriod + ' 至 ' + data.period?.endPeriod, '单位：元'],
        columns, rows, printedBy: operator?.nickname, printedAt,
      })
      return { buffer, filename: '总账_' + (data.account?.code ?? '') + '_' + data.period?.endPeriod + '.pdf' }
    }
    throw new BadRequestException('账簿类型不合法，仅支持 balance / trial-balance / ledger')
  }

  /**
   * 试算平衡表（BK-08）：借贷平衡 + 会计恒等式 + 逐科目方向校验，三项全通过才算平衡。
   */
  async trialBalance(query: BooksQueryDto): Promise<any> {
    const { balances, accounts, startPeriod, endPeriod, fiscalYear } = await this.getBalances(query, {
      includeUnapproved: query.includeUnapproved,
    })

    const rows = accounts
      .filter((a) => a.level === 1)
      .map((a) => {
        const set = balances.get(a.id)!
        const s = this.serialize(set)
        const net = toCents(s.closingDebit) - toCents(s.closingCredit)
        const abnormal =
          a.direction === BalanceDirection.DEBIT ? net < 0 : net > 0
        return {
          id: a.id,
          code: a.code,
          name: a.name,
          category: a.category,
          direction: a.direction,
          abnormal,
          ...s,
        }
      })
      .filter((r) => TOTAL_KEYS.some((key) => r[key] !== 0))

    const sums = rows.reduce(
      (acc, r) => ({
        openingDebit: acc.openingDebit + toCents(r.openingDebit),
        openingCredit: acc.openingCredit + toCents(r.openingCredit),
        periodDebit: acc.periodDebit + toCents(r.periodDebit),
        periodCredit: acc.periodCredit + toCents(r.periodCredit),
        closingDebit: acc.closingDebit + toCents(r.closingDebit),
        closingCredit: acc.closingCredit + toCents(r.closingCredit),
      }),
      {
        openingDebit: 0,
        openingCredit: 0,
        periodDebit: 0,
        periodCredit: 0,
        closingDebit: 0,
        closingCredit: 0,
      },
    )

    const debitCreditDifference = Math.abs(sums.closingDebit - sums.closingCredit)

    // 恒等式必须用统一会计符号口径：资产/成本按借方为正，负债/权益/损益按贷方为正。
    // 用按科目自身方向取正的 categoryTotalsFromBalances 会把费用算成正数，导致恒等式必然不平。
    const byCategory = signedCategoryTotalsFromBalances(balances, accounts)
    const assets = byCategory[AccountCategory.ASSET] ?? 0
    const liabilities = byCategory[AccountCategory.LIABILITY] ?? 0
    const equity = byCategory[AccountCategory.EQUITY] ?? 0
    const cost = byCategory[AccountCategory.COST] ?? 0
    const profit = byCategory[AccountCategory.PROFIT] ?? 0
    // 成本类（4001 生产成本等）在结转到库存商品前仍是存货，属资产方，故计入左侧。
    const equationDifference = assets + cost - liabilities - equity - profit

    const abnormalRows = rows
      .filter((r) => r.abnormal)
      .map((r) => ({
        id: r.id,
        code: r.code,
        name: r.name,
        expectedDirection: r.direction,
        closingDebit: r.closingDebit,
        closingCredit: r.closingCredit,
      }))

    const checks = {
      debitCredit: {
        pass: debitCreditDifference === 0,
        debitTotal: this.toAmount(sums.closingDebit),
        creditTotal: this.toAmount(sums.closingCredit),
        difference: this.toAmount(debitCreditDifference),
      },
      equation: {
        pass: equationDifference === 0,
        assets: this.toAmount(assets),
        cost: this.toAmount(cost),
        liabilities: this.toAmount(liabilities),
        equity: this.toAmount(equity),
        profit: this.toAmount(profit),
        difference: this.toAmount(equationDifference),
      },
      direction: {
        pass: abnormalRows.length === 0,
        abnormalRows,
      },
    }

    return {
      period: { startPeriod, endPeriod, fiscalYear },
      rows,
      totals: {
        openingDebit: this.toAmount(sums.openingDebit),
        openingCredit: this.toAmount(sums.openingCredit),
        periodDebit: this.toAmount(sums.periodDebit),
        periodCredit: this.toAmount(sums.periodCredit),
        closingDebit: this.toAmount(sums.closingDebit),
        closingCredit: this.toAmount(sums.closingCredit),
      },
      checks,
      balanced: checks.debitCredit.pass && checks.equation.pass && checks.direction.pass,
      difference: this.toAmount(debitCreditDifference),
    }
  }

  // ==================== GAP-18 科目汇总表 / 凭证汇总表 ====================

  /** 科目汇总表：期间内有发生额的最末级科目借贷发生额汇总 */
  async accountSummary(query: SummaryQueryDto): Promise<{
    startPeriod: number
    endPeriod: number
    rows: Array<{
      accountId: string
      code: string
      name: string
      direction: BalanceDirection
      debit: number
      credit: number
      entryCount: number
      voucherCount: number
    }>
    totals: { debit: number; credit: number; balanced: boolean }
  }> {
    const endPeriod = query.endPeriod ?? currentPeriod()
    const startPeriod = query.startPeriod ?? endPeriod
    if (startPeriod > endPeriod) throw new BadRequestException('起始期间不能大于结束期间')

    const scope = await this.dataScope.resolveCurrent()
    const scopedDeptIds = scope.all ? undefined : scope.departmentIds
    const { balances, accounts } = await this.getBalances(
      { startPeriod, endPeriod },
      { includeUnapproved: query.includeUnapproved, dataScope: scope },
    )
    // 张数/分录数：同源 loadEntriesWithVoucher（状态、软删、部门范围口径一致）
    const entries = await this.loadEntriesWithVoucher({
      fromPeriod: startPeriod,
      toPeriod: endPeriod,
      includeUnapproved: query.includeUnapproved,
      departmentIds: scopedDeptIds,
    })
    const stats = new Map<string, { entryCount: number; vouchers: Set<string> }>()
    for (const e of entries) {
      const s = stats.get(e.accountId) ?? { entryCount: 0, vouchers: new Set<string>() }
      s.entryCount += 1
      s.vouchers.add(e.voucherId)
      stats.set(e.accountId, s)
    }

    let debitCents = 0
    let creditCents = 0
    const rows: Array<{
      accountId: string
      code: string
      name: string
      direction: BalanceDirection
      debit: number
      credit: number
      entryCount: number
      voucherCount: number
    }> = []
    for (const a of accounts) {
      if (!a.isLeaf) continue
      const set = balances.get(a.id) ?? emptyAmount()
      if (set.periodDebit === 0 && set.periodCredit === 0) continue
      const stat = stats.get(a.id)
      debitCents += set.periodDebit
      creditCents += set.periodCredit
      rows.push({
        accountId: a.id,
        code: a.code,
        name: a.name,
        direction: a.direction,
        debit: this.toAmount(set.periodDebit),
        credit: this.toAmount(set.periodCredit),
        entryCount: stat?.entryCount ?? 0,
        voucherCount: stat?.vouchers.size ?? 0,
      })
    }
    return {
      startPeriod,
      endPeriod,
      rows,
      totals: {
        debit: this.toAmount(debitCents),
        credit: this.toAmount(creditCents),
        balanced: debitCents === creditCents,
      },
    }
  }

  /** 凭证汇总表：按凭证字汇总期间凭证 */
  async voucherSummary(query: SummaryQueryDto): Promise<{
    startPeriod: number
    endPeriod: number
    rows: Array<{
      word: string
      voucherCount: number
      voucherNoFrom: number
      voucherNoTo: number
      entryCount: number
      debitTotal: number
      creditTotal: number
    }>
    totals: {
      voucherCount: number
      entryCount: number
      debitTotal: number
      creditTotal: number
      balanced: boolean
    }
  }> {
    const endPeriod = query.endPeriod ?? currentPeriod()
    const startPeriod = query.startPeriod ?? endPeriod
    if (startPeriod > endPeriod) throw new BadRequestException('起始期间不能大于结束期间')

    const scope = await this.dataScope.resolveCurrent()
    const entries = await this.loadEntriesWithVoucher({
      fromPeriod: startPeriod,
      toPeriod: endPeriod,
      includeUnapproved: query.includeUnapproved,
      departmentIds: scope.all ? undefined : scope.departmentIds,
    })
    const groups = new Map<
      string,
      { word: string; vouchers: Map<string, number>; entryCount: number; debit: number; credit: number }
    >()
    let totalEntries = 0
    let totalDebit = 0
    let totalCredit = 0
    const allVouchers = new Set<string>()
    for (const e of entries) {
      const g = groups.get(e.word) ?? {
        word: e.word,
        vouchers: new Map<string, number>(),
        entryCount: 0,
        debit: 0,
        credit: 0,
      }
      g.vouchers.set(e.voucherId, Number(e.voucherNo))
      g.entryCount += 1
      g.debit += toCents(e.debit)
      g.credit += toCents(e.credit)
      groups.set(e.word, g)
      allVouchers.add(e.voucherId)
      totalEntries += 1
      totalDebit += toCents(e.debit)
      totalCredit += toCents(e.credit)
    }
    const wordOrder = ['记', '收', '付', '转']
    const wordRank = (word: string) => {
      const idx = wordOrder.indexOf(word)
      return idx < 0 ? wordOrder.length : idx
    }
    const rows = [...groups.values()]
      .sort((a, b) => wordRank(a.word) - wordRank(b.word) || a.word.localeCompare(b.word, 'zh-CN'))
      .map((g) => {
        const nos = [...g.vouchers.values()]
        return {
          word: g.word,
          voucherCount: g.vouchers.size,
          voucherNoFrom: nos.length ? Math.min(...nos) : 0,
          voucherNoTo: nos.length ? Math.max(...nos) : 0,
          entryCount: g.entryCount,
          debitTotal: this.toAmount(g.debit),
          creditTotal: this.toAmount(g.credit),
        }
      })
    return {
      startPeriod,
      endPeriod,
      rows,
      totals: {
        voucherCount: allVouchers.size,
        entryCount: totalEntries,
        debitTotal: this.toAmount(totalDebit),
        creditTotal: this.toAmount(totalCredit),
        balanced: totalDebit === totalCredit,
      },
    }
  }

  // ==================== GAP-17 辅助核算余额表 ====================

  /** 辅助核算余额表：单一实现覆盖往来/部门/项目/员工四维度 */
  async auxBalance(query: AuxBalanceQueryDto): Promise<{
    dimension: string
    period: { startPeriod: number; endPeriod: number; fiscalYear: number }
    rows: Array<{
      auxId: string | null
      auxName: string
      openingDebit: number
      openingCredit: number
      periodDebit: number
      periodCredit: number
      closingDebit: number
      closingCredit: number
    }>
    totals: {
      openingDebit: number
      openingCredit: number
      periodDebit: number
      periodCredit: number
      closingDebit: number
      closingCredit: number
    }
  }> {
    const dimension = query.dimension
    const def = dimension ? await this.auxValue.getDefinition(dimension) : null
    if (!def) throw new BadRequestException('辅助核算维度未注册')
    const endPeriod = query.endPeriod ?? currentPeriod()
    const startPeriod = query.startPeriod ?? endPeriod
    if (startPeriod > endPeriod) throw new BadRequestException('起始期间不能大于结束期间')
    let fiscalYear = query.fiscalYear ?? periodToYear(startPeriod)
    if (fiscalYear * 100 + 1 > startPeriod) fiscalYear = periodToYear(startPeriod)
    const yearStart = fiscalYear * 100 + 1

    const scope = await this.dataScope.resolveCurrent()
    const scopedDeptIds = scope.all ? undefined : scope.departmentIds

    const accounts = await this.accountRepo.find({ order: { code: 'ASC' } })
    let allowedAccountIds: Set<string> | null = null
    if (query.accountIds?.length) {
      // 与科目余额表口径一致：选中科目时包含其全部下级科目
      const children = new Map<string, string[]>()
      for (const a of accounts) {
        if (!a.parentId) continue
        const list = children.get(a.parentId) ?? []
        list.push(a.id)
        children.set(a.parentId, list)
      }
      allowedAccountIds = new Set<string>()
      const stack = [...query.accountIds]
      while (stack.length) {
        const id = stack.pop()!
        if (allowedAccountIds.has(id)) continue
        allowedAccountIds.add(id)
        for (const child of children.get(id) ?? []) stack.push(child)
      }
    }
    const inAccounts = (accountId: string) => !allowedAccountIds || allowedAccountIds.has(accountId)

    const initialRaw = await this.initialBalanceRepo.find({ where: { fiscalYear } })
    const initialRows = (await this.auxValue.readInitialBalances(initialRaw)).filter(
      (r) =>
        inAccounts(r.accountId) &&
        (scopedDeptIds === undefined ||
          (!!r.departmentId && scopedDeptIds.includes(r.departmentId))),
    )

    const entries = (
      await this.loadEntriesWithVoucher({
        fromPeriod: yearStart,
        toPeriod: endPeriod,
        includeUnapproved: query.includeUnapproved,
        departmentIds: scopedDeptIds,
      })
    ).filter((e) => inAccounts(e.accountId))

    const normalizeAux = (value: string | null | undefined): string | null => {
      const v = value?.trim()
      return v ? v : null
    }

    type Bucket = {
      auxId: string | null
      auxName: string | null
      openDebit: number
      openCredit: number
      periodDebit: number
      periodCredit: number
    }
    const buckets = new Map<string, Bucket>()
    const ensure = (rawId: string | null | undefined, rawName?: string | null): Bucket => {
      const auxId = normalizeAux(rawId)
      const key = auxId ?? '__none__'
      let b = buckets.get(key)
      if (!b) {
        b = {
          auxId,
          auxName: normalizeAux(rawName) ?? auxId,
          openDebit: 0,
          openCredit: 0,
          periodDebit: 0,
          periodCredit: 0,
        }
        buckets.set(key, b)
      } else if (!b.auxName && rawName) {
        b.auxName = normalizeAux(rawName)
      }
      return b
    }
    for (const r of initialRows) {
      const ref = r.aux?.[dimension]
      const b = ensure(ref?.valueId ?? null, ref?.valueName ?? null)
      const cents = toCents(r.amount)
      if (r.direction === BalanceDirection.DEBIT) b.openDebit += cents
      else b.openCredit += cents
    }
    for (const e of entries) {
      const ref = e.aux?.[dimension]
      const b = ensure(ref?.valueId ?? null, ref?.valueName ?? null)
      const debit = toCents(e.debit)
      const credit = toCents(e.credit)
      if (e.period < startPeriod) {
        b.openDebit += debit
        b.openCredit += credit
      } else {
        b.periodDebit += debit
        b.periodCredit += credit
      }
    }

    const auxIdFilter = new Set((query.auxIds ?? []).map((v) => String(v ?? '').trim()).filter(Boolean))
    const rows = [...buckets.values()]
      .map((b) => {
        const openCols = splitBalanceColumns(b.openDebit, b.openCredit)
        const closeNet = b.openDebit - b.openCredit + b.periodDebit - b.periodCredit
        const closeCols = splitBalanceColumns(closeNet, 0)
        return {
          auxId: b.auxId,
          auxName: b.auxId ? (b.auxName ?? b.auxId) : '未指定',
          openingDebit: this.toAmount(openCols.debit),
          openingCredit: this.toAmount(openCols.credit),
          periodDebit: this.toAmount(b.periodDebit),
          periodCredit: this.toAmount(b.periodCredit),
          closingDebit: this.toAmount(closeCols.debit),
          closingCredit: this.toAmount(closeCols.credit),
        }
      })
      .filter(
        (r) =>
          (auxIdFilter.size === 0 || (!!r.auxId && auxIdFilter.has(r.auxId))) &&
          (r.openingDebit !== 0 ||
            r.openingCredit !== 0 ||
            r.periodDebit !== 0 ||
            r.periodCredit !== 0 ||
            r.closingDebit !== 0 ||
            r.closingCredit !== 0),
      )
      .sort((a, b) => {
        if (a.auxId === null) return b.auxId === null ? 0 : 1
        if (b.auxId === null) return -1
        return a.auxName.localeCompare(b.auxName, 'zh-CN') || a.auxId.localeCompare(b.auxId)
      })
    const totals = rows.reduce(
      (acc, r) => ({
        openingDebit: acc.openingDebit + toCents(r.openingDebit),
        openingCredit: acc.openingCredit + toCents(r.openingCredit),
        periodDebit: acc.periodDebit + toCents(r.periodDebit),
        periodCredit: acc.periodCredit + toCents(r.periodCredit),
        closingDebit: acc.closingDebit + toCents(r.closingDebit),
        closingCredit: acc.closingCredit + toCents(r.closingCredit),
      }),
      { openingDebit: 0, openingCredit: 0, periodDebit: 0, periodCredit: 0, closingDebit: 0, closingCredit: 0 },
    )
    return {
      dimension,
      period: { startPeriod, endPeriod, fiscalYear },
      rows,
      totals: {
        openingDebit: this.toAmount(totals.openingDebit),
        openingCredit: this.toAmount(totals.openingCredit),
        periodDebit: this.toAmount(totals.periodDebit),
        periodCredit: this.toAmount(totals.periodCredit),
        closingDebit: this.toAmount(totals.closingDebit),
        closingCredit: this.toAmount(totals.closingCredit),
      },
    }
  }

  // ==================== 报表兼容入口（BK-09：全部收敛到 getBalances） ====================
  //
  // 下面四个方法过去各自取数（getPeriodAmounts 甚至重复实现了一遍分录聚合），
  // 口径容易与余额表/试算平衡表漂移。现在它们只做「调用 getBalances + 裁剪字段」，
  // 保留旧签名是为了不打断 report-pack / cash-bank / voice 插件已有的调用点。

  /** 按期间取所有科目期末余额（供报表使用） */
  async getClosingBalancesByCategory(
    endPeriod: number,
    fiscalYear: number,
    includeUnapproved = false,
  ): Promise<{ balances: Map<string, AmountSet>; accounts: Account[] }> {
    const result = await this.getBalances(
      { startPeriod: endPeriod, endPeriod, fiscalYear },
      { includeUnapproved },
    )
    return { balances: result.balances, accounts: result.accounts }
  }

  /**
   * 取指定期间区间的发生额（含父级汇总）。
   * excludeClosing=true 时排除期末结转凭证，避免损益类科目被结转分录冲平。
   * 口径与余额表完全一致：就是 getBalances 在 [startPeriod, endPeriod] 上的本期发生额。
   */
  async getPeriodAmounts(
    startPeriod: number,
    endPeriod: number,
    includeUnapproved = false,
    excludeClosing = false,
  ): Promise<Map<string, { debit: number; credit: number }>> {
    const { balances } = await this.getBalances(
      { startPeriod, endPeriod },
      { includeUnapproved, excludeClosing },
    )
    const cents = toPeriodAmounts(balances)
    const result = new Map<string, { debit: number; credit: number }>()
    for (const [accountId, value] of cents) {
      result.set(accountId, {
        debit: this.toAmount(value.debit),
        credit: this.toAmount(value.credit),
      })
    }
    return result
  }

  /** 取某科目在本年内的累计发生额（用于利润表本年累计，排除期末结转） */
  async getYearToDateAmounts(
    endPeriod: number,
    fiscalYear: number,
    includeUnapproved = false,
  ): Promise<Map<string, { debit: number; credit: number }>> {
    return this.getPeriodAmounts(fiscalYear * 100 + 1, endPeriod, includeUnapproved, true)
  }

  /** 按类别汇总期末余额（一级科目） */
  categoryTotals(
    balances: Map<string, AmountSet>,
    accounts: Account[],
  ): Record<AccountCategory, number> {
    const cents = categoryTotalsFromBalances(
      balances,
      accounts.map((a) => ({
        id: a.id,
        level: a.level,
        category: a.category,
        direction: a.direction,
      })),
    )
    const result: Record<string, number> = {}
    for (const [key, value] of Object.entries(cents)) {
      result[key] = this.toAmount(value)
    }
    return result as Record<AccountCategory, number>
  }

  /** 载入辅助核算名称 */
  private async loadAuxNames(): Promise<{
    partner: Map<string, string>
    department: Map<string, string>
    project: Map<string, string>
    employee: Map<string, string>
  }> {
    const [partners, depts, projects, employees] = await Promise.all([
      this.partnerRepo.find(),
      this.deptRepo.find(),
      this.projectRepo.find(),
      this.employeeRepo.find(),
    ])
    return {
      partner: new Map(partners.map((p) => [p.id, p.name])),
      department: new Map(depts.map((d) => [d.id, d.name])),
      project: new Map(projects.map((p) => [p.id, p.name])),
      employee: new Map(employees.map((e) => [e.id, e.name])),
    }
  }

  /** 当前年度起始日期（供报表使用） */
  fiscalYearStart(fiscalYear: number): string {
    return yearStartDate(fiscalYear * 100 + 1)
  }
}
