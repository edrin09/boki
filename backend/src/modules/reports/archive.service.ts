import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { InjectDataSource } from '@nestjs/typeorm'
import { InjectCompanyRepo } from '../../common/company/company-repo.decorator'
import { requireCompanyId } from '../../common/company/company-context'
import { DataSource, In, Repository } from 'typeorm'
import * as XLSX from 'xlsx'
import * as fs from 'fs'
import * as path from 'path'
import * as crypto from 'crypto'
import * as zlib from 'zlib'
import archiver from 'archiver'
import { Company } from '../../entities/company.entity'
import { Voucher } from '../../entities/voucher.entity'
import { VoucherEntry } from '../../entities/voucher-entry.entity'
import { Account } from '../../entities/account.entity'
import { InitialBalance } from '../../entities/initial-balance.entity'
import { Period } from '../../entities/period.entity'
import { ReportArchive } from '../../entities/report-archive.entity'
import { PeriodStatus } from '../../common/enums'
import { ReportPrintService } from './report-print.service'
import { BusinessPdfService } from '../../common/pdf/business-pdf.service'
import { AuxValueService } from '../auxiliary/aux-value.service'

export interface ArchiveFileEntry {
  path: string
  size: number
  sha256: string
}

function sha256(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function csvCell(v: unknown): string {
  const s = v === null || v === undefined ? '' : String(v)
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
}

function csv(rows: unknown[][]): string {
  return '\ufeff' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n'
}

/** 轻量 ZIP 读取（仅支持 stored / deflate，标准 ZIP 即可） */
function readZipEntries(buf: Buffer): Map<string, Buffer> {
  const map = new Map<string, Buffer>()
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new BadRequestException('不是有效的 ZIP 文件')
  const count = buf.readUInt16LE(eocd + 10)
  let off = buf.readUInt32LE(eocd + 16)
  for (let n = 0; n < count; n++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) throw new BadRequestException('ZIP 中央目录损坏')
    const method = buf.readUInt16LE(off + 10)
    const compSize = buf.readUInt32LE(off + 20)
    const nameLen = buf.readUInt16LE(off + 28)
    const extraLen = buf.readUInt16LE(off + 30)
    const commentLen = buf.readUInt16LE(off + 32)
    const localOff = buf.readUInt32LE(off + 42)
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen)
    off += 46 + nameLen + extraLen + commentLen
    if (name.endsWith('/')) continue
    if (buf.readUInt32LE(localOff) !== 0x04034b50) throw new BadRequestException('ZIP 文件头损坏')
    const lNameLen = buf.readUInt16LE(localOff + 26)
    const lExtraLen = buf.readUInt16LE(localOff + 28)
    const start = localOff + 30 + lNameLen + lExtraLen
    const raw = buf.subarray(start, start + compSize)
    try {
      if (method === 0) map.set(name, Buffer.from(raw))
      else if (method === 8) map.set(name, zlib.inflateRawSync(raw))
      else throw new BadRequestException('ZIP 使用了不支持的压缩方式')
    } catch (e) {
      if (e instanceof BadRequestException) throw e
      throw new BadRequestException('ZIP 解压失败')
    }
  }
  return map
}

@Injectable()
export class ArchiveService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    @InjectCompanyRepo(ReportArchive) private readonly archiveRepo: Repository<ReportArchive>,
    @InjectCompanyRepo(Period) private readonly periodRepo: Repository<Period>,
    @InjectCompanyRepo(Voucher) private readonly voucherRepo: Repository<Voucher>,
    @InjectCompanyRepo(VoucherEntry) private readonly entryRepo: Repository<VoucherEntry>,
    @InjectCompanyRepo(Account) private readonly accountRepo: Repository<Account>,
    @InjectCompanyRepo(InitialBalance) private readonly initialRepo: Repository<InitialBalance>,
    private readonly reportPrint: ReportPrintService,
    private readonly pdf: BusinessPdfService,
    private readonly auxValue: AuxValueService,
  ) {}

  private archiveRoot(): string {
    const base = process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads')
    return path.join(base, 'archives')
  }

  private serialize(a: ReportArchive) {
    let manifest: any = null
    try { manifest = a.manifestJson ? JSON.parse(a.manifestJson) : null } catch { manifest = null }
    return {
      id: a.id,
      fiscalYear: a.fiscalYear,
      filename: a.filename,
      sha256: a.sha256,
      size: Number(a.size),
      manifest,
      lockedPeriods: a.lockedPeriods,
      archivedBy: a.archivedBy,
      archivedByName: a.archivedByName,
      createdAt: a.createdAt,
      updatedAt: a.updatedAt,
    }
  }

  private auxText(aux: Record<string, { valueId?: string; valueName?: string }> | undefined): string {
    if (!aux) return ''
    return Object.entries(aux)
      .filter(([, ref]) => ref && ref.valueId)
      .map(([code, ref]) => `${code}:${ref.valueName ?? ref.valueId}`)
      .join('; ')
  }

  async list(): Promise<any> {
    const rows = await this.archiveRepo.find({ order: { fiscalYear: 'DESC' } })
    return { list: rows.map((r) => this.serialize(r)) }
  }

  async generate(fiscalYear: number, operator?: { id?: string; nickname?: string }): Promise<any> {
    if (!Number.isInteger(fiscalYear) || fiscalYear < 1990 || fiscalYear > 2999) {
      throw new BadRequestException('会计年度不合法')
    }
    const companyId = requireCompanyId()
    const company = await this.dataSource.getRepository(Company).findOne({ where: { id: companyId } })
    const companyName = company?.name ?? ''
    const startPeriod = fiscalYear * 100 + 1
    const endPeriod = fiscalYear * 100 + 12
    const generatedAt = new Date()
    const vouchers = await this.voucherRepo.find({
      where: { companyId, period: In(Array.from({ length: 12 }, (_, i) => startPeriod + i)) },
      order: { period: 'ASC', word: 'ASC', voucherNo: 'ASC' },
    })
    const voucherIds = vouchers.map((v) => v.id)
    const rawEntries = voucherIds.length
      ? await this.entryRepo.find({ where: { companyId, voucherId: In(voucherIds) }, order: { voucherId: 'ASC', sort: 'ASC' } })
      : []
    const entries = await this.auxValue.readEntries(rawEntries as any[])
    const entriesByVoucher = new Map<string, VoucherEntry[]>()
    for (const e of entries) {
      const arr = entriesByVoucher.get(e.voucherId) ?? []
      arr.push(e)
      entriesByVoucher.set(e.voucherId, arr)
    }
    const accounts = await this.accountRepo.find({ where: { companyId }, order: { code: 'ASC' } })
    const rawInitials = await this.initialRepo.find({ where: { companyId, fiscalYear }, order: { accountCode: 'ASC' } })
    const initials = await this.auxValue.readInitialBalances(rawInitials as any[])

    const files: { name: string; data: Buffer }[] = []

    // 凭证 CSV
    const voucherRows: unknown[][] = [
      ['凭证ID', '期间', '凭证字', '凭证号', '凭证日期', '状态', '分录数', '借方合计', '贷方合计', '制单人', '审核人', '记账人', '备注', '来源类型', '来源单据ID', '是否红冲', '原凭证ID'],
    ]
    for (const v of vouchers) {
      voucherRows.push([v.id, v.period, v.word, v.voucherNo, v.voucherDate, v.status, v.entryCount,
        Number(v.debitTotal ?? 0).toFixed(2), Number(v.creditTotal ?? 0).toFixed(2),
        v.createdByName ?? '', v.approvedByName ?? '', v.postedByName ?? '', v.remark ?? '',
        v.sourceType, v.sourceId, v.isReversal ? '是' : '否', v.reversalOfId ?? ''])
    }
    files.push({ name: 'vouchers.csv', data: Buffer.from(csv(voucherRows), 'utf8') })

    // 分录 CSV
    const entryRows: unknown[][] = [
      ['分录ID', '凭证ID', '期间', '凭证字', '凭证号', '凭证日期', '行号', '摘要', '科目编码', '科目名称', '借方金额', '贷方金额', '往来单位ID', '部门ID', '项目ID', '员工ID', '员工姓名', '辅助核算'],
    ]
    for (const v of vouchers) {
      for (const e of entriesByVoucher.get(v.id) ?? []) {
        entryRows.push([e.id, e.voucherId, v.period, v.word, v.voucherNo, v.voucherDate, e.sort, e.summary,
          e.accountCode, e.accountName, Number(e.debit ?? 0).toFixed(2), Number(e.credit ?? 0).toFixed(2),
          e.partnerId ?? '', e.departmentId ?? '', e.projectId ?? '', e.employeeId ?? '', e.employeeName ?? '',
          this.auxText((e as any).aux)])
      }
    }
    files.push({ name: 'voucher_entries.csv', data: Buffer.from(csv(entryRows), 'utf8') })

    // 科目 CSV
    const accountRows: unknown[][] = [
      ['科目ID', '科目编码', '科目名称', '全名', '类别', '级次', '余额方向', '父级ID', '是否明细', '是否现金', '是否银行', '状态', '启用日期', '备注'],
    ]
    for (const a of accounts) {
      accountRows.push([a.id, a.code, a.name, a.fullName, a.category, a.level, a.direction, a.parentId ?? '',
        a.isLeaf ? '是' : '否', a.isCash ? '是' : '否', a.isBank ? '是' : '否', a.status, a.enabledDate ?? '', a.remark ?? ''])
    }
    files.push({ name: 'accounts.csv', data: Buffer.from(csv(accountRows), 'utf8') })

    // 期初余额 CSV
    const initialRows: unknown[][] = [
      ['期初ID', '会计年度', '科目ID', '科目编码', '科目名称', '余额方向', '期初金额', '年初借方', '年初贷方', '本年累计借方', '本年累计贷方', '来源类型', '往来单位ID', '部门ID', '项目ID', '员工ID', '辅助核算'],
    ]
    for (const b of initials) {
      initialRows.push([b.id, b.fiscalYear, b.accountId, b.accountCode, b.accountName, b.direction, Number(b.amount ?? 0).toFixed(2),
        Number(b.yearBeginDebit ?? 0).toFixed(2), Number(b.yearBeginCredit ?? 0).toFixed(2),
        Number(b.ytdDebit ?? 0).toFixed(2), Number(b.ytdCredit ?? 0).toFixed(2), b.sourceType,
        b.partnerId ?? '', b.departmentId ?? '', b.projectId ?? '', b.employeeId ?? '',
        this.auxText((b as any).aux)])
    }
    files.push({ name: 'initial_balances.csv', data: Buffer.from(csv(initialRows), 'utf8') })

    // 三大报表 XLSX（正式导出）
    const reportQuery = { endPeriod, fiscalYear, includeUnapproved: true }
    const bs = await this.reportPrint.export('balance-sheet', 'xlsx', reportQuery)
    files.push({ name: 'reports/balance-sheet.xlsx', data: bs.buffer })
    const pl = await this.reportPrint.export('profit-loss', 'xlsx', reportQuery)
    files.push({ name: 'reports/profit-loss.xlsx', data: pl.buffer })
    const cf = await this.reportPrint.export('cash-flow', 'xlsx', reportQuery)
    files.push({ name: 'reports/cash-flow.xlsx', data: cf.buffer })

    // PDF 凭证册
    const pdfVouchers: any[] = vouchers.map((v) => ({
      id: v.id,
      word: v.word,
      voucherNo: v.voucherNo,
      period: v.period,
      voucherDate: v.voucherDate,
      status: v.status,
      remark: v.remark ?? '',
      createdByName: v.createdByName ?? '',
      approvedByName: v.approvedByName ?? '',
      postedByName: v.postedByName ?? '',
      debitTotal: Number(v.debitTotal ?? 0),
      creditTotal: Number(v.creditTotal ?? 0),
      entries: (entriesByVoucher.get(v.id) ?? []).map((e) => ({
        summary: e.summary,
        accountCode: e.accountCode,
        accountName: e.accountName,
        debit: Number(e.debit ?? 0),
        credit: Number(e.credit ?? 0),
      })),
    }))
    const voucherBook = await this.pdf.renderVouchers({
      title: fiscalYear + '年度会计凭证册',
      companyName,
      printedAt: generatedAt.toLocaleString('zh-CN', { hour12: false }),
      operatorName: operator?.nickname,
      vouchers: pdfVouchers,
    })
    files.push({ name: 'voucher_book.pdf', data: voucherBook })

    // sha256 清单
    const manifestFiles: ArchiveFileEntry[] = files.map((f) => ({ path: f.name, size: f.data.length, sha256: sha256(f.data) }))
    const manifest = {
      archiveVersion: '1.0',
      kind: 'BOKI-ANNUAL-ARCHIVE',
      company: { id: companyId, name: companyName },
      fiscalYear,
      generatedAt: generatedAt.toISOString(),
      generatedBy: operator?.nickname ?? '',
      counts: { vouchers: vouchers.length, entries: entries.length, accounts: accounts.length, initialBalances: initials.length },
      reports: { balanceSheet: 'reports/balance-sheet.xlsx', profitLoss: 'reports/profit-loss.xlsx', cashFlow: 'reports/cash-flow.xlsx', voucherBook: 'voucher_book.pdf' },
      files: manifestFiles,
    }
    const manifestJson = JSON.stringify(manifest, null, 2)
    const zipBuffer = await this.buildZip([...files.map((f) => ({ name: f.name, data: f.data })), { name: 'manifest.json', data: Buffer.from(manifestJson, 'utf8') }])
    const archiveHash = sha256(zipBuffer)

    const dir = path.join(this.archiveRoot(), companyId)
    fs.mkdirSync(dir, { recursive: true })
    const stamp = generatedAt.toISOString().replace(/[:.]/g, '-')
    const filename = 'BOKI_Archive_' + companyId + '_' + fiscalYear + '_' + stamp + '.zip'
    const filePath = path.join(dir, filename)
    fs.writeFileSync(filePath, zipBuffer)

    // 年度只读：将本年 12 个期间置为 LOCKED（联动期间锁）
    const existingPeriods = await this.periodRepo.find({ where: { companyId, year: fiscalYear } })
    const byMonth = new Map<number, Period>()
    for (const p of existingPeriods) byMonth.set(p.month, p)
    const lockedPeriods: number[] = []
    for (let m = 1; m <= 12; m++) {
      let p = byMonth.get(m)
      if (!p) {
        p = this.periodRepo.create({ companyId, year: fiscalYear, month: m })
      }
      p.status = PeriodStatus.LOCKED
      p.closedBy = p.closedBy ?? operator?.id ?? null
      p.closedByName = p.closedByName ?? operator?.nickname ?? null
      p.closedAt = p.closedAt ?? generatedAt
      p.remark = '年度归档锁定'
      await this.periodRepo.save(p)
      lockedPeriods.push(fiscalYear * 100 + m)
    }

    const old = await this.archiveRepo.findOne({ where: { companyId, fiscalYear } })
    if (old?.filePath && old.filePath !== filePath) {
      try { fs.unlinkSync(old.filePath) } catch { /* 旧归档文件不存在忽略 */ }
    }
    let saved: ReportArchive
    if (old) {
      old.filename = filename
      old.filePath = filePath
      old.sha256 = archiveHash
      old.size = zipBuffer.length
      old.manifestJson = manifestJson
      old.lockedPeriods = lockedPeriods.join(',')
      old.archivedBy = operator?.id ?? null
      old.archivedByName = operator?.nickname ?? null
      saved = await this.archiveRepo.save(old)
    } else {
      saved = await this.archiveRepo.save(this.archiveRepo.create({
        companyId,
        fiscalYear,
        filename,
        filePath,
        sha256: archiveHash,
        size: zipBuffer.length,
        manifestJson,
        lockedPeriods: lockedPeriods.join(','),
        archivedBy: operator?.id ?? null,
        archivedByName: operator?.nickname ?? null,
      }))
    }
    return { ...this.serialize(saved), manifest, lockedPeriods, lockedCount: lockedPeriods.length }
  }

  private buildZip(files: { name: string; data: Buffer }[]): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const archive = archiver('zip', { zlib: { level: 9 } })
      const chunks: Buffer[] = []
      archive.on('data', (c: Buffer) => chunks.push(c))
      archive.on('warning', (err: any) => { if (err?.code !== 'ENOENT') reject(err) })
      archive.on('error', reject)
      archive.on('end', () => resolve(Buffer.concat(chunks)))
      for (const f of files) archive.append(f.data, { name: f.name })
      void archive.finalize()
    })
  }

  async download(id: string): Promise<{ buffer: Buffer; filename: string }> {
    const row = await this.archiveRepo.findOne({ where: { id } })
    if (!row) throw new NotFoundException('归档记录不存在')
    if (!row.filePath || !fs.existsSync(row.filePath)) throw new NotFoundException('归档文件不存在')
    const buffer = fs.readFileSync(row.filePath)
    const actual = sha256(buffer)
    if (row.sha256 && actual !== row.sha256) throw new BadRequestException('归档文件哈希校验失败，文件可能已被篡改')
    return { buffer, filename: row.filename }
  }

  /** 导入查阅：解析 ZIP 内 manifest.json 并逐个校验文件 sha256 */
  importPreview(file?: Express.Multer.File): any {
    if (!file?.buffer?.length) throw new BadRequestException('请选择归档 ZIP 文件')
    let entries: Map<string, Buffer>
    try {
      entries = readZipEntries(file.buffer)
    } catch (e) {
      if (e instanceof BadRequestException) throw e
      throw new BadRequestException('无法读取归档文件')
    }
    const manifestBuf = entries.get('manifest.json')
    if (!manifestBuf) throw new BadRequestException('归档包缺少 manifest.json')
    let manifest: any
    try {
      manifest = JSON.parse(manifestBuf.toString('utf8'))
    } catch {
      throw new BadRequestException('manifest.json 不是有效的 JSON')
    }
    const listed: ArchiveFileEntry[] = Array.isArray(manifest?.files) ? manifest.files : []
    const files = listed.map((f) => {
      const data = entries.get(f.path)
      const actualHash = data ? sha256(data) : null
      const actualSize = data ? data.length : null
      const ok = !!data && actualHash === f.sha256 && actualSize === f.size
      return { path: f.path, size: f.size, sha256: f.sha256, exists: !!data, sha256Match: actualHash === f.sha256, ok }
    })
    const mismatches = files.filter((f) => !f.ok).map((f) => f.path)
    const missingFromManifest = Array.from(entries.keys()).filter((k) => k !== 'manifest.json' && !listed.some((f) => f.path === k))
    const valid = files.length > 0 && mismatches.length === 0 && missingFromManifest.length === 0
    return {
      valid,
      manifest: {
        archiveVersion: manifest.archiveVersion ?? '',
        kind: manifest.kind ?? '',
        company: manifest.company ?? null,
        fiscalYear: manifest.fiscalYear ?? null,
        generatedAt: manifest.generatedAt ?? null,
        generatedBy: manifest.generatedBy ?? '',
        counts: manifest.counts ?? null,
      },
      fileCount: files.length,
      verifiedCount: files.filter((f) => f.ok).length,
      mismatches,
      extraFiles: missingFromManifest,
      files,
    }
  }
}
