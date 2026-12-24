import { Injectable, NotFoundException } from '@nestjs/common'
import { InjectDataSource } from '@nestjs/typeorm'
import { DataSource } from 'typeorm'
import * as XLSX from 'xlsx'
import { Company } from '../../entities/company.entity'
import { requireCompanyId } from '../../common/company/company-context'
import { periodEndDate, periodStartDate } from '../../common/utils/date.util'
import { BusinessPdfService, type PdfColumn } from '../../common/pdf/business-pdf.service'
import { ReportsService } from './reports.service'
import { AnalysisService } from './analysis.service'
import type { ReportQueryDto } from './dto/report.dto'

export type ReportType = 'balance-sheet' | 'profit-loss' | 'cash-flow'
export type ExportFormat = 'xlsx' | 'pdf'

interface TabularData {
  title: string
  meta: string[]
  columns: PdfColumn[]
  rows: Array<Array<string | number | null | undefined>>
  signatures: [string, string, string]
}

const money = (n: any): string => Number(Number(n ?? 0).toFixed(2)).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

/** RP-07 法定报表正式导出（XLSX/PDF），抬头、三栏签字、页码；权限复用报表查看权限 */
@Injectable()
export class ReportPrintService {
  constructor(
    private readonly reportsService: ReportsService,
    private readonly analysisService: AnalysisService,
    private readonly pdf: BusinessPdfService,
    @InjectDataSource() private readonly dataSource: DataSource,
  ) {}

  private async companyName(): Promise<string> {
    const companyId = requireCompanyId()
    const company = await this.dataSource.getRepository(Company).findOne({ where: { id: companyId } })
    return company?.name ?? '未知账套'
  }

  private nowText(): string {
    const d = new Date()
    const pad = (v: number) => String(v).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  }

  private async buildData(type: ReportType, query: ReportQueryDto): Promise<TabularData> {
    const include = !!query.includeUnapproved
    const companyName = await this.companyName()
    const includeText = include ? '是（含未审/未记账凭证）' : '否（仅已记账凭证）'
    const generatedAt = this.nowText()
    const signatures: [string, string, string] = ['制表：____________', '复核：____________', '负责人：____________']

    if (type === 'balance-sheet') {
      const data = await this.reportsService.balanceSheet(query)
      const period = Number(query.endPeriod ?? (data.period?.endPeriod ?? data.period))
      const asset = data.sections?.find((s: any) => s.key === 'asset')
      const liability = data.sections?.find((s: any) => s.key === 'liability')
      const equity = data.sections?.find((s: any) => s.key === 'equity')
      const left: Array<[string, string]> = []
      for (const l of asset?.lines ?? []) left.push([`  ${l.name}`, money(l.amount)])
      left.push(['资产总计', money(data.totals?.totalAssets)])
      const right: Array<[string, string]> = []
      right.push(['流动负债：', ''])
      for (const l of liability?.lines ?? []) right.push([`  ${l.name}`, money(l.amount)])
      right.push(['负债合计', money(liability?.total)])
      right.push(['所有者权益：', ''])
      for (const l of equity?.lines ?? []) right.push([`  ${l.name}`, money(l.amount)])
      right.push(['所有者权益合计', money(equity?.total)])
      right.push(['负债和所有者权益总计', money(data.totals?.totalLiabilityEquity)])
      const rows: any[][] = []
      for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
        rows.push([left[i]?.[0] ?? '', left[i]?.[1] ?? '', right[i]?.[0] ?? '', right[i]?.[1] ?? ''])
      }
      return {
        title: '资产负债表',
        meta: [
          `编制单位：${companyName}`,
          `报表期间：${period}（资产负债表日 ${periodEndDate(period)}）    单位：元`,
          `生成时间：${generatedAt}    是否含未审凭证：${includeText}`,
        ],
        columns: [
          { label: '资产', width: 190 },
          { label: '期末余额', width: 75, align: 'right' },
          { label: '负债和所有者权益', width: 170 },
          { label: '期末余额', width: 75, align: 'right' },
        ],
        rows,
        signatures,
      }
    }

    if (type === 'profit-loss') {
      const data = await this.reportsService.profitLoss(query)
      const startPeriod = Number(query.startPeriod ?? query.endPeriod ?? data.period?.endPeriod ?? 0)
      const endPeriod = Number(query.endPeriod ?? data.period?.endPeriod ?? 0)
      const rows: any[][] = []
      const layers = Array.isArray(data.layerRows) ? data.layerRows : []
      for (const l of layers) {
        rows.push([
          l.title,
          money(l.current),
          money(l.priorSamePeriod),
          money(l.yearToDate),
          money(l.priorYearToDate),
        ])
      }
      if (data.hasUnmapped && data.unmappedAccounts?.length) {
        rows.push(['【未映射损益类一级科目】', '', '', '', ''])
        for (const u of data.unmappedAccounts) {
          rows.push([`  ${u.code} ${u.name}`, money(u.current), '', money(u.yearToDate), ''])
        }
      }
      return {
        title: '利润表',
        meta: [
          `编制单位：${companyName}`,
          `报表期间：${startPeriod} 至 ${endPeriod}（${periodStartDate(startPeriod)} ~ ${periodEndDate(endPeriod)}）    单位：元`,
          `生成时间：${generatedAt}    是否含未审凭证：${includeText}`,
        ],
        columns: [
          { label: '项目', width: 180 },
          { label: '本期金额', width: 85, align: 'right' },
          { label: '上年同期', width: 85, align: 'right' },
          { label: '本年累计', width: 85, align: 'right' },
          { label: '上年累计', width: 85, align: 'right' },
        ],
        rows,
        signatures,
      }
    }

    const data = await this.analysisService.cashFlow(query)
    const startPeriod = Number(query.startPeriod ?? query.endPeriod ?? data.period?.endPeriod ?? 0)
    const endPeriod = Number(query.endPeriod ?? data.period?.endPeriod ?? 0)
    const rows: any[][] = []
    rows.push(['一、直接法', '', '', ''])
    for (const sec of data.directSections ?? []) {
      rows.push([`${sec.title}（小计）`, money(sec.inflow), money(sec.outflow), money(sec.net)])
      for (const it of sec.items ?? []) {
        if (!Number(it.amount)) continue
        rows.push([
          `  ${it.title}（${it.direction === 'inflow' ? '流入' : '流出'}）`,
          it.direction === 'inflow' ? money(it.amount) : '',
          it.direction === 'outflow' ? money(it.amount) : '',
          it.direction === 'inflow' ? money(it.amount) : money(-Math.abs(Number(it.amount) || 0)),
        ])
      }
    }
    rows.push(['二、间接法调节表', '', '', ''])
    rows.push(['  净利润', '', '', money(data.indirect?.netProfit)])
    for (const a of data.indirect?.adjustments ?? []) {
      rows.push([`  ${a.title}`, '', '', money(a.amount)])
    }
    rows.push(['  经营活动产生的现金流量净额（间接法）', '', '', money(data.indirect?.total)])
    rows.push(['  直接法与间接法差额', '', '', money(data.indirect?.difference)])
    rows.push(['三、现金及现金等价物', '', '', ''])
    rows.push(['  期初现金及现金等价物余额', '', '', money(data.openingBalance)])
    rows.push(['  现金净增加额', '', '', money(data.netIncrease)])
    rows.push(['  期末现金及现金等价物余额', '', '', money(data.closingBalance)])
    return {
      title: '现金流量表',
      meta: [
        `编制单位：${companyName}`,
        `报表期间：${startPeriod} 至 ${endPeriod}（${periodStartDate(startPeriod)} ~ ${periodEndDate(endPeriod)}）    单位：元`,
        `生成时间：${generatedAt}    是否含未审凭证：${includeText}`,
      ],
      columns: [
        { label: '项目', width: 220 },
        { label: '流入', width: 95, align: 'right' },
        { label: '流出', width: 95, align: 'right' },
        { label: '净额', width: 95, align: 'right' },
      ],
      rows,
      signatures,
    }
  }

  async export(type: ReportType, format: ExportFormat, query: ReportQueryDto): Promise<{ buffer: Buffer; filename: string; contentType: string }> {
    if (!['balance-sheet', 'profit-loss', 'cash-flow'].includes(type)) throw new NotFoundException('不支持的报表')
    const data = await this.buildData(type, query)
    const period = Number(query.endPeriod ?? 0)
    const base = `${data.title}_${period || 'report'}`
    if (format === 'pdf') {
      const buffer = await this.pdf.renderTable({
        title: data.title,
        metaLines: data.meta,
        columns: data.columns,
        rows: data.rows,
        signatures: data.signatures,
        keywords: [data.title, ...data.meta, '制表', '复核', '负责人'],
        fontSize: 8,
      })
      return { buffer, filename: `${base}.pdf`, contentType: 'application/pdf' }
    }
    const aoa: any[][] = []
    aoa.push([data.title])
    for (const m of data.meta) aoa.push([m])
    aoa.push([])
    aoa.push(data.columns.map((c) => c.label))
    for (const r of data.rows) aoa.push(r)
    aoa.push([])
    aoa.push(data.signatures)
    const ws = XLSX.utils.aoa_to_sheet(aoa)
    ws['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: data.columns.length - 1 } }]
    ws['!cols'] = data.columns.map((c) => ({ wch: Math.max(12, Math.round(c.width / 7)) }))
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, data.title)
    const buffer: Buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })
    return {
      buffer,
      filename: `${base}.xlsx`,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    }
  }
}
