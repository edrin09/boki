import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common'
import { EntityManager } from 'typeorm'
import { Period } from '../../entities/period.entity'
import { Voucher } from '../../entities/voucher.entity'
import { PeriodStatus, VoucherSource, VoucherStatus } from '../../common/enums'
import { CompanyScopedRepository } from '../../common/company/company.repository'
import { InjectCompanyRepo } from '../../common/company/company-repo.decorator'
import { requireCompanyId } from '../../common/company/company-context'
import { currentPeriod, periodToYear } from '../../common/utils/date.util'
import { InitialBalanceService } from '../initial-balance/initial-balance.service'
import type { CurrentUser } from '../../common/interfaces/jwt-payload.interface'

export interface PeriodVo {
  id: string | null
  year: number
  month: number
  period: number
  status: PeriodStatus
  closedBy: string | null
  closedByName: string | null
  closedAt: Date | null
  reopenedBy: string | null
  reopenedByName: string | null
  reopenedAt: Date | null
  reopenReason: string | null
  closedVoucherId: string | null
  remark: string | null
}

/**
 * 会计期间服务
 *
 * 期间是否可写只由 fin_period.status 决定，与「是否已结转」彻底解耦（CL-01 / CL-02）：
 * 未做结转的历史月份同样可以结账上锁；已结账期间任何写入一律拒绝。
 */
@Injectable()
export class PeriodService {
  private readonly logger = new Logger(PeriodService.name)

  constructor(
    @InjectCompanyRepo(Period) private readonly periodRepo: CompanyScopedRepository<Period>,
    @InjectCompanyRepo(Voucher) private readonly voucherRepo: CompanyScopedRepository<Voucher>,
    private readonly initialBalanceService: InitialBalanceService,
  ) {}

  /** 期间号 YYYYMM → { year, month } */
  private split(period: number): { year: number; month: number } {
    if (!Number.isInteger(period) || period < 190001 || period > 299912) {
      throw new BadRequestException(`会计期间不合法：${period}`)
    }
    const year = periodToYear(period)
    const month = period % 100
    if (month < 1 || month > 12) throw new BadRequestException(`会计期间不合法：${period}`)
    return { year, month }
  }

  private toVo(row: Period | null, period: number): PeriodVo {
    const { year, month } = this.split(period)
    return {
      id: row?.id ?? null,
      year,
      month,
      period,
      status: row?.status ?? PeriodStatus.OPEN,
      closedBy: row?.closedBy ?? null,
      closedByName: row?.closedByName ?? null,
      closedAt: row?.closedAt ?? null,
      reopenedBy: row?.reopenedBy ?? null,
      reopenedByName: row?.reopenedByName ?? null,
      reopenedAt: row?.reopenedAt ?? null,
      reopenReason: row?.reopenReason ?? null,
      closedVoucherId: row?.closedVoucherId ?? null,
      remark: row?.remark ?? null,
    }
  }

  /** 查询某期间的记录（不存在返回 null，视为未结账） */
  async findRow(period: number): Promise<Period | null> {
    const { year, month } = this.split(period)
    return this.periodRepo.findOne({ where: { year, month } })
  }

  async getStatus(period: number): Promise<PeriodStatus> {
    const row = await this.findRow(period)
    return row?.status ?? PeriodStatus.OPEN
  }

  async isOpen(period: number): Promise<boolean> {
    const status = await this.getStatus(period)
    return status === PeriodStatus.OPEN
  }

  /**
   * 写入闸门：已结账 / 已锁定 / 结账中的期间一律拒绝。
   *
   * allowClosing 仅供结转流程自身使用（生成结转凭证、反结账时的清理）。
   */
  async assertPeriodOpen(period: number, options: { allowClosing?: boolean } = {}): Promise<void> {
    const row = await this.findRow(period)
    if (!row || row.status === PeriodStatus.OPEN) return
    if (options.allowClosing) return
    const label = row.status === PeriodStatus.LOCKED ? '已锁定' : '已结账'
    throw new BadRequestException(
      `${period} 期间${label}，不能再新增、修改、删除、作废或反审核该期间凭证；如需调整请先反结账`,
    )
  }

  /** 期间列表（按年度；未建档的月份按 open 返回） */
  async list(fiscalYear?: number): Promise<PeriodVo[]> {
    const year = fiscalYear ?? periodToYear(currentPeriod())
    const rows = await this.periodRepo.find({ where: { year }, order: { month: 'ASC' } })
    const byMonth = new Map(rows.map((r) => [r.month, r]))
    const result: PeriodVo[] = []
    for (let month = 1; month <= 12; month += 1) {
      result.push(this.toVo(byMonth.get(month) ?? null, year * 100 + month))
    }
    return result
  }

  /** 最早有凭证的期间（用于 CL-07 下界） */
  async earliestVoucherPeriod(): Promise<number | null> {
    const qb = this.voucherRepo.createQueryBuilder('v').select('MIN(v.period)', 'min')
    const row = await qb.getRawOne<{ min: number | null }>()
    const min = row?.min
    return min === null || min === undefined ? null : Number(min)
  }

  /** 是否存在更晚的已结账期间 */
  async findLaterClosedPeriods(period: number): Promise<number[]> {
    const year = periodToYear(period)
    const rows = await this.periodRepo.find({
      where: [
        { year, status: PeriodStatus.CLOSED },
        { year, status: PeriodStatus.LOCKED },
        { year: year + 1, status: PeriodStatus.CLOSED },
        { year: year + 1, status: PeriodStatus.LOCKED },
      ],
    })
    return rows
      .map((r) => r.year * 100 + r.month)
      .filter((p) => p > period)
      .sort((a, b) => a - b)
  }

  /** 结账前置校验：期间必须 ≤ 当前期间且 ≥ 最早凭证期间（CL-07） */
  async assertCloseable(period: number): Promise<void> {
    this.split(period)
    const now = currentPeriod()
    if (period > now) {
      throw new BadRequestException(`不能结账未来期间（${period}），当前期间为 ${now}`)
    }
    const earliest = await this.earliestVoucherPeriod()
    if (earliest !== null && period < earliest) {
      throw new BadRequestException(`结转期间不能早于最早凭证期间（${earliest}）`)
    }
  }

  /**
   * 标记期间为已结账。必须与结转凭证生成处于同一事务，调用方传入 manager。
   */
  async markClosed(
    period: number,
    operator: { id: string; nickname?: string | null },
    options: { closedVoucherId?: string | null; manager?: EntityManager } = {},
  ): Promise<Period> {
    const { year, month } = this.split(period)
    const repo = options.manager ? options.manager.getRepository(Period) : this.periodRepo.raw
    const companyId = requireCompanyId()
    let row = await repo.findOne({ where: { companyId, year, month } })
    if (!row) {
      row = repo.create({ companyId, year, month, status: PeriodStatus.OPEN })
    }
    row.status = PeriodStatus.CLOSED
    row.closedBy = operator.id
    row.closedByName = operator.nickname ?? null
    row.closedAt = new Date()
    row.closedVoucherId = options.closedVoucherId ?? null
    row.reopenedBy = null
    row.reopenedByName = null
    row.reopenedAt = null
    row.reopenReason = null
    const saved = await repo.save(row)

    // IB-02：首次结账即锁死该年度期初余额。
    // 期初是整年所有报表的基准，一旦开始结账就不允许再被悄悄改动；
    // 确需修改走「解锁期初余额」（带原因 + 审计）。重复结账同一年度是幂等的：
    // 全部行已是 locked=1，update 影响行数不变，不会覆盖首次锁定的时间。
    await this.initialBalanceService.lockYear(year, operator)
    return saved
  }

  /** 反结账：清空结账信息并记录反结账人/原因（CL-11 要求原因） */
  async markReopened(
    period: number,
    operator: { id: string; nickname?: string | null },
    reason: string,
    options: { manager?: EntityManager } = {},
  ): Promise<Period> {
    const { year, month } = this.split(period)
    const repo = options.manager ? options.manager.getRepository(Period) : this.periodRepo.raw
    const companyId = requireCompanyId()
    const row = await repo.findOne({ where: { companyId, year, month } })
    if (!row || row.status === PeriodStatus.OPEN) {
      throw new NotFoundException(`${period} 期间尚未结账`)
    }
    if (row.status === PeriodStatus.LOCKED) {
      throw new BadRequestException(`${period} 期间已锁定，不允许反结账`)
    }
    row.status = PeriodStatus.OPEN
    row.reopenedBy = operator.id
    row.reopenedByName = operator.nickname ?? null
    row.reopenedAt = new Date()
    row.reopenReason = reason.slice(0, 200)
    row.closedBy = null
    row.closedByName = null
    row.closedAt = null
    row.closedVoucherId = null
    return repo.save(row)
  }

  /** 是否存在结转凭证（历史数据兜底：老账套没有 fin_period 记录） */
  async hasClosingVoucher(period: number): Promise<boolean> {
    const row = await this.voucherRepo.findOne({
      where: { sourceType: VoucherSource.CLOSING, sourceId: String(period) },
    })
    return !!row && row.status !== VoucherStatus.CANCELLED
  }

  /** 首次结账/首次出表后自动锁定期初（IB-02 由 InitialBalanceService 调用） */
  async isFirstCloseDone(): Promise<boolean> {
    const count = await this.periodRepo.count({ where: { status: PeriodStatus.CLOSED } })
    return count > 0
  }

  /** 反结账原因必填（CL-11） */
  assertReopenReason(reason: string | undefined | null): string {
    const text = (reason ?? '').trim()
    if (text.length < 2) {
      throw new BadRequestException('反结账必须填写原因（至少 2 个字）')
    }
    return text.slice(0, 200)
  }

  /** 供审计日志记录用：操作人描述 */
  describeOperator(operator: CurrentUser | { id: string; nickname?: string | null }): string {
    return operator.nickname || operator.id
  }
}
