import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { ReportNote } from '../../entities/report-note.entity'
import { CompanyScopedRepository } from '../../common/company/company.repository'
import { InjectCompanyRepo } from '../../common/company/company-repo.decorator'
import { getCompanyContext } from '../../common/company/company-context'
import { ReportOperator, ReportsService } from './reports.service'
import { AnalysisService } from './analysis.service'
import type { CreateReportNoteDto, ReportNoteQueryDto, UpdateReportNoteDto } from './dto/report-note.dto'

interface MainItem {
  itemCode: string
  title: string
  amount: number
}

/** GAP-16 报表附注维护与「报表→附注」勾稽 */
@Injectable()
export class ReportNotesService {
  constructor(
    @InjectCompanyRepo(ReportNote) private readonly noteRepo: CompanyScopedRepository<ReportNote>,
    private readonly reportsService: ReportsService,
    private readonly analysisService: AnalysisService,
  ) {}

  async list(query: ReportNoteQueryDto): Promise<any> {
    const rows = await this.noteRepo.find({
      where: { reportCode: query.reportCode, period: query.period },
      order: { sort: 'ASC', noteCode: 'ASC' },
    })
    return rows.map((r) => this.toVo(r))
  }

  private toVo(r: ReportNote): any {
    return {
      id: r.id,
      reportCode: r.reportCode,
      period: r.period,
      noteCode: r.noteCode,
      title: r.title,
      content: r.content ?? '',
      refItemCode: r.refItemCode ?? null,
      refAmount: r.refAmount === null || r.refAmount === undefined ? null : Number(r.refAmount),
      sort: r.sort ?? 0,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    }
  }

  async create(dto: CreateReportNoteDto): Promise<any> {
    const companyId = getCompanyContext()?.companyId ?? ''
    if (!companyId) throw new BadRequestException('缺少账套上下文')
    const exists = await this.noteRepo.findOne({
      where: { reportCode: dto.reportCode, period: dto.period, noteCode: dto.noteCode },
    })
    if (exists) throw new BadRequestException(`附注编码 ${dto.noteCode} 已存在`)
    const entity = this.noteRepo.create({
      companyId,
      reportCode: dto.reportCode,
      period: dto.period,
      noteCode: dto.noteCode,
      title: dto.title,
      content: dto.content ?? '',
      refItemCode: dto.refItemCode || null,
      refAmount: dto.refAmount === null || dto.refAmount === undefined ? null : String(dto.refAmount),
      sort: dto.sort ?? 0,
    })
    const saved = await this.noteRepo.save(entity)
    return this.toVo(saved)
  }

  async update(id: string, dto: UpdateReportNoteDto): Promise<any> {
    const row = await this.noteRepo.findOne({ where: { id } })
    if (!row) throw new NotFoundException('报表附注不存在')
    if (dto.title !== undefined) row.title = dto.title
    if (dto.content !== undefined) row.content = dto.content
    if (dto.refItemCode !== undefined) row.refItemCode = dto.refItemCode || null
    if (dto.refAmount !== undefined) row.refAmount = dto.refAmount === null ? null : String(dto.refAmount)
    if (dto.sort !== undefined) row.sort = dto.sort
    const saved = await this.noteRepo.save(row)
    return this.toVo(saved)
  }

  async remove(id: string): Promise<{ success: boolean }> {
    const row = await this.noteRepo.findOne({ where: { id } })
    if (!row) throw new NotFoundException('报表附注不存在')
    await this.noteRepo.remove(row)
    return { success: true }
  }

  private async mainItems(reportCode: string, period: number, fiscalYear?: number, includeUnapproved = false): Promise<Map<string, MainItem>> {
    const map = new Map<string, MainItem>()
    const put = (itemCode: string, title: string, amount: any) => {
      map.set(itemCode, { itemCode, title, amount: Number(Number(amount ?? 0).toFixed(2)) })
    }
    if (reportCode === 'balance-sheet') {
      const data = await this.reportsService.balanceSheet({ endPeriod: period, fiscalYear, includeUnapproved } as any)
      for (const sec of data.sections ?? []) {
        for (const line of sec.lines ?? []) put(line.code, line.name, line.amount)
      }
      const totals = data.totals ?? {}
      put('totalAssets', '资产总计', totals.totalAssets)
      put('totalLiabilities', '负债合计', totals.totalLiabilities)
      put('totalEquity', '所有者权益合计', totals.totalEquity)
      put('totalLiabilityEquity', '负债和所有者权益总计', totals.totalLiabilityEquity)
      put('currentNetProfit', '本期净利润', totals.currentNetProfit)
    } else if (reportCode === 'profit-loss') {
      const data = await this.reportsService.profitLoss({ endPeriod: period, startPeriod: period, fiscalYear, includeUnapproved } as any)
      const totals = data.currentPeriod?.totals ?? {}
      for (const [k, v] of Object.entries(totals)) {
        const layer = (data.layerRows ?? []).find((l: any) => l.key === k)
        put(k, layer?.title ?? k, v)
      }
      for (const l of data.layerRows ?? []) {
        if (!map.has(l.key)) put(l.key, l.title, l.current)
      }
    } else if (reportCode === 'cash-flow') {
      const data = await this.analysisService.cashFlow({ endPeriod: period, startPeriod: period, fiscalYear, includeUnapproved } as any)
      for (const it of data.directItems ?? []) {
        put(it.itemCode, it.title, it.direction === 'outflow' ? -Math.abs(Number(it.amount) || 0) : Number(it.amount ?? 0))
      }
      put('openingBalance', '期初现金及现金等价物余额', data.openingBalance)
      put('closingBalance', '期末现金及现金等价物余额', data.closingBalance)
      put('netIncrease', '现金净增加额', data.netIncrease)
      put('netProfit', '净利润', data.indirect?.netProfit)
      put('indirectTotal', '经营活动产生的现金流量净额（间接法）', data.indirect?.total)
      for (const a of data.indirect?.adjustments ?? []) put(`adj_${a.key}`, a.title, a.amount)
    } else {
      throw new BadRequestException('报表编码不合法')
    }
    return map
  }

  /** 勾稽：附注引用项目/金额与主表自动比对，返回差异与告警 */
  async reconcile(query: ReportNoteQueryDto & { fiscalYear?: number; includeUnapproved?: boolean }): Promise<any> {
    const notes = await this.list(query)
    const main = await this.mainItems(query.reportCode, query.period, query.fiscalYear, !!query.includeUnapproved)
    const items: any[] = []
    const alerts: any[] = []
    let refCount = 0
    let totalRef = 0
    let totalMain = 0
    for (const n of notes) {
      if (!n.refItemCode) {
        items.push({ noteId: n.id, noteCode: n.noteCode, title: n.title, refItemCode: null, refAmount: n.refAmount, mainAmount: null, difference: null, status: 'unreferenced' })
        continue
      }
      refCount += 1
      const target = main.get(n.refItemCode)
      if (!target) {
        items.push({ noteId: n.id, noteCode: n.noteCode, title: n.title, refItemCode: n.refItemCode, refAmount: n.refAmount, mainAmount: null, difference: null, status: 'missing_item' })
        alerts.push({ level: 'warning', type: 'item_not_found', noteCode: n.noteCode, refItemCode: n.refItemCode, message: `附注 ${n.noteCode} 引用的项目 ${n.refItemCode} 在主表中不存在` })
        continue
      }
      if (n.refAmount === null) {
        items.push({ noteId: n.id, noteCode: n.noteCode, title: n.title, refItemCode: n.refItemCode, refAmount: null, mainAmount: target.amount, difference: null, status: 'amount_missing' })
        alerts.push({ level: 'warning', type: 'amount_missing', noteCode: n.noteCode, refItemCode: n.refItemCode, message: `附注 ${n.noteCode} 引用了项目「${target.title}」但未填列引用金额` })
        continue
      }
      totalRef += Number(n.refAmount)
      totalMain += target.amount
      const difference = Number((Number(n.refAmount) - target.amount).toFixed(2))
      const matched = difference === 0
      items.push({ noteId: n.id, noteCode: n.noteCode, title: n.title, refItemCode: n.refItemCode, refItemTitle: target.title, refAmount: n.refAmount, mainAmount: target.amount, difference, status: matched ? 'matched' : 'mismatch' })
      if (!matched) {
        alerts.push({ level: 'error', type: 'amount_mismatch', noteCode: n.noteCode, refItemCode: n.refItemCode, message: `附注 ${n.noteCode} 引用「${target.title}」金额 ${Number(n.refAmount).toFixed(2)} 与主表 ${target.amount.toFixed(2)} 不一致，差异 ${difference.toFixed(2)}` })
      }
    }
    return {
      reportCode: query.reportCode,
      period: query.period,
      noteCount: notes.length,
      refCount,
      totalRefAmount: Number(totalRef.toFixed(2)),
      totalMainAmount: Number(totalMain.toFixed(2)),
      consistent: alerts.length === 0,
      alertCount: alerts.length,
      alerts,
      items,
      mainItems: Array.from(main.values()),
    }
  }
}
