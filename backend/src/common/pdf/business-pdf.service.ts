import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { Injectable } from '@nestjs/common'
import PDFDocument from 'pdfkit'

export interface PdfColumn {
  label: string
  width: number
  align?: 'left' | 'right' | 'center'
}

export interface TablePdfOptions {
  title: string
  metaLines: string[]
  columns: PdfColumn[]
  rows: Array<Array<string | number | null | undefined>>
  footerLeft?: string[]
  footerRight?: string[]
  signatures?: [string, string, string]
  keywords?: string[]
  fontSize?: number
}

export interface VoucherPdfOptions {
  title?: string
  companyName: string
  printedAt: string
  operatorName?: string
  vouchers: any[]
}

export interface BookPdfOptions {
  title: string
  companyName: string
  metaLines: string[]
  columns: PdfColumn[]
  rows: Array<Array<string | number | null | undefined>>
  printedBy?: string
  printedAt: string
}

function fmtMoney(n: number | null | undefined): string {
  const v = Number(n ?? 0)
  return v.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

/**
 * 业务单据/账簿/报表共用 PDF 排版引擎（GAP-10 / RP-07）：
 * 统一抬头、期间、单位、页码、签字栏与打印人；中文使用系统单文件 TTF 字体。
 */
@Injectable()
export class BusinessPdfService {
  private readonly fontPath: string

  constructor() {
    this.fontPath = this.pickFont(['simhei.ttf', 'simfang.ttf', 'simkai.ttf', 'Deng.ttf'])
  }

  private pickFont(candidates: string[]): string {
    const windir = process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows'
    for (const name of candidates) {
      const p = join(windir, 'Fonts', name)
      if (existsSync(p)) return p
    }
    return ''
  }

  private setupFont(doc: PDFKit.PDFDocument): void {
    if (this.fontPath) doc.font(this.fontPath)
    else doc.font('Helvetica')
  }

  /** 创建 A4 PDF 文档（页面缓冲开关：便于最后统一写页码页脚） */
  createDoc(title: string, keywords: string[] = []): PDFKit.PDFDocument {
    const doc = new PDFDocument({
      size: 'A4',
      margin: 36,
      bufferPages: true,
      info: {
        Title: title,
        Author: 'BOKI 财务软件',
        Subject: title,
        Keywords: keywords.join(' '),
      },
    })
    this.setupFont(doc)
    return doc
  }

  collect(doc: PDFKit.PDFDocument): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      doc.on('data', (c: Buffer) => chunks.push(c))
      doc.on('end', () => resolve(Buffer.concat(chunks)))
      doc.on('error', reject)
      doc.end()
    })
  }

  private truncate(doc: PDFKit.PDFDocument, text: string, width: number): string {
    if (doc.widthOfString(text) <= width) return text
    let out = text
    while (out.length > 1 && doc.widthOfString(out + '…') > width) out = out.slice(0, -1)
    return out + '…'
  }

  private drawTableHeader(doc: PDFKit.PDFDocument, columns: PdfColumn[], x0: number, y: number, fontSize: number): number {
    const rowH = fontSize + 8
    let x = x0
    doc.save().rect(x0, y, columns.reduce((s, c) => s + c.width, 0), rowH).fill('#EDF2F7').restore()
    doc.fillColor('#1F2937').fontSize(fontSize).lineWidth(0.5).strokeColor('#94A3B8')
    for (const col of columns) {
      doc.rect(x, y, col.width, rowH).stroke()
      doc.text(this.truncate(doc, col.label, col.width - 6), x + 3, y + 4, {
        width: col.width - 6,
        align: col.align ?? 'left',
        lineBreak: false,
      })
      x += col.width
    }
    return y + rowH
  }

  /** 通用表格 PDF（报表/账簿公用），带页眉抬头、分页表头、页码与签字栏 */
  async renderTable(options: TablePdfOptions): Promise<Buffer> {
    const doc = this.createDoc(options.title, options.keywords ?? [])
    const fontSize = options.fontSize ?? 8.5
    const pageWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right
    const x0 = doc.page.margins.left
    const columns = options.columns
    const totalWidth = columns.reduce((s, c) => s + c.width, 0)
    const scale = totalWidth > pageWidth ? pageWidth / totalWidth : 1
    const cols = columns.map((c) => ({ ...c, width: c.width * scale }))
    const bottomLimit = doc.page.height - doc.page.margins.bottom - 90
    let y = doc.page.margins.top

    const drawHeader = () => {
      doc.fillColor('#111827').fontSize(17).text(options.title, x0, y, { width: pageWidth, align: 'center' })
      y += 26
      doc.fillColor('#374151').fontSize(9.5)
      for (const line of options.metaLines) {
        doc.text(line, x0, y, { width: pageWidth })
        y += 14
      }
      y += 4
      doc.moveTo(x0, y).lineTo(x0 + pageWidth, y).lineWidth(1).strokeColor('#1F2937').stroke()
      y += 6
      y = this.drawTableHeader(doc, cols, x0, y, fontSize)
      doc.fillColor('#111827').fontSize(fontSize)
    }

    const newPage = () => {
      doc.addPage()
      y = doc.page.margins.top
      drawHeader()
    }

    drawHeader()
    const lineH = fontSize + 7
    for (const row of options.rows) {
      if (y + lineH > bottomLimit) newPage()
      let x = x0
      doc.fillColor('#111827').fontSize(fontSize).lineWidth(0.4).strokeColor('#CBD5E1')
      for (let i = 0; i < cols.length; i += 1) {
        const col = cols[i]
        const raw = row[i]
        const text = raw === null || raw === undefined ? '' : String(raw)
        doc.rect(x, y, col.width, lineH).stroke()
        doc.text(this.truncate(doc, text, col.width - 6), x + 3, y + 3.5, {
          width: col.width - 6,
          align: col.align ?? 'left',
          lineBreak: false,
        })
        x += col.width
      }
      y += lineH
    }
    if (options.footerLeft?.length || options.footerRight?.length) {
      y += 8
      doc.fillColor('#374151').fontSize(9)
      for (const line of options.footerLeft ?? []) {
        doc.text(line, x0, y, { width: pageWidth })
        y += 13
      }
      let ry = y
      for (const line of options.footerRight ?? []) {
        doc.text(line, x0, ry, { width: pageWidth, align: 'right' })
        ry += 13
      }
    }

    // 页脚：签字栏 + 页码（每页）
    const range = doc.bufferedPageRange()
    const total = range.count
    for (let i = 0; i < total; i += 1) {
      doc.switchToPage(range.start + i)
      const footerY = doc.page.height - doc.page.margins.bottom - 34
      doc.fillColor('#374151').fontSize(9)
      if (options.signatures) {
        const [a, b, c] = options.signatures
        doc.text(a, x0, footerY, { width: pageWidth / 3, align: 'left', lineBreak: false })
        doc.text(b, x0 + pageWidth / 3, footerY, { width: pageWidth / 3, align: 'center', lineBreak: false })
        doc.text(c, x0 + (pageWidth * 2) / 3, footerY, { width: pageWidth / 3, align: 'right', lineBreak: false })
      }
      doc.fillColor('#6B7280').fontSize(8.5)
      doc.text(`第 ${i + 1} 页 / 共 ${total} 页`, x0, doc.page.height - doc.page.margins.bottom - 18, {
        width: pageWidth,
        align: 'center',
        lineBreak: false,
      })
    }
    return this.collect(doc)
  }

  /** 记账凭证 PDF（GAP-10）：每张凭证独立分页，带抬头、借贷合计、三栏签字与打印人 */
  async renderVouchers(options: VoucherPdfOptions): Promise<Buffer> {
    const title = options.title ?? '记账凭证'
    const doc = this.createDoc(title, [title, options.companyName, '制表 复核 负责人', '打印人'])
    const x0 = doc.page.margins.left
    const pageWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right
    const bottomLimit = doc.page.height - doc.page.margins.bottom - 110
    let y = doc.page.margins.top

    if (!options.vouchers.length) {
      doc.fillColor('#111827').fontSize(11).text('无可打印凭证', x0, y, { width: pageWidth, align: 'center' })
    }
    options.vouchers.forEach((v, idx) => {
      if (idx > 0) {
        doc.addPage()
        y = doc.page.margins.top
      }
      doc.fillColor('#111827').fontSize(11).text(options.companyName, x0, y, { width: pageWidth, align: 'center' })
      y += 18
      doc.fontSize(18).text(title, x0, y, { width: pageWidth, align: 'center' })
      y += 28
      const no = `${v.period}-${v.word}-${String(v.voucherNo).padStart(4, '0')}`
      doc.fontSize(9.5).fillColor('#374151')
      doc.text(`凭证号：${no}`, x0, y, { lineBreak: false })
      doc.text(`日期：${String(v.voucherDate ?? '').slice(0, 10)}`, x0 + 210, y, { lineBreak: false })
      doc.text(`状态：${v.statusName ?? v.status ?? ''}`, x0 + 400, y, { lineBreak: false })
      y += 16
      doc.text(`期间：${v.period}    备注：${v.remark || '—'}`, x0, y, { width: pageWidth })
      y += 16
      const cols: PdfColumn[] = [
        { label: '摘要', width: 150 },
        { label: '会计科目', width: 190 },
        { label: '借方金额', width: 80, align: 'right' },
        { label: '贷方金额', width: 80, align: 'right' },
      ]
      const scale = pageWidth / cols.reduce((s, c) => s + c.width, 0)
      const scaled = cols.map((c) => ({ ...c, width: c.width * scale }))
      y = this.drawTableHeader(doc, scaled, x0, y, 9)
      const entries: any[] = v.entries ?? []
      const lineH = 19
      for (const e of entries) {
        if (y + lineH > bottomLimit) {
          doc.addPage()
          y = doc.page.margins.top
          y = this.drawTableHeader(doc, scaled, x0, y, 9)
        }
        const debit = Number(e.debit ?? 0)
        const credit = Number(e.credit ?? 0)
        const cells = [
          String(e.summary ?? ''),
          `${e.accountCode ?? ''} ${e.accountName ?? ''}`.trim(),
          debit ? fmtMoney(debit) : '',
          credit ? fmtMoney(credit) : '',
        ]
        let x = x0
        doc.fillColor('#111827').fontSize(9).lineWidth(0.4).strokeColor('#CBD5E1')
        cells.forEach((text, ci) => {
          const col = scaled[ci]
          doc.rect(x, y, col.width, lineH).stroke()
          doc.text(this.truncate(doc, text, col.width - 6), x + 3, y + 4, {
            width: col.width - 6,
            align: col.align ?? 'left',
            lineBreak: false,
          })
          x += col.width
        })
        y += lineH
      }
      const totalDebit = Number(v.debitTotal ?? 0)
      const totalCredit = Number(v.creditTotal ?? 0)
      let x = x0
      doc.fontSize(9.5).fillColor('#111827')
      const totals = ['合计', '', fmtMoney(totalDebit), fmtMoney(totalCredit)]
      totals.forEach((text, ci) => {
        const col = scaled[ci]
        doc.rect(x, y, col.width, lineH + 2).stroke()
        doc.text(text, x + 3, y + 5, { width: col.width - 6, align: col.align ?? 'left', lineBreak: false })
        x += col.width
      })
      y += lineH + 16
      doc.fontSize(9.5).fillColor('#374151')
      doc.text(`制单：${v.createdByName || '—'}`, x0, y, { lineBreak: false })
      doc.text(`审核：${v.approvedByName || '—'}`, x0 + 150, y, { lineBreak: false })
      doc.text(`记账：${v.postedByName || '—'}`, x0 + 300, y, { lineBreak: false })
      doc.text(`打印：${options.operatorName || '—'}`, x0 + 450, y, { lineBreak: false })
      y += 16
      doc.text(`打印时间：${options.printedAt}`, x0, y, { lineBreak: false })
    })

    const range = doc.bufferedPageRange()
    const total = range.count
    for (let i = 0; i < total; i += 1) {
      doc.switchToPage(range.start + i)
      const footerY = doc.page.height - doc.page.margins.bottom - 32
      doc.fillColor('#374151').fontSize(9)
      doc.text('制表：____________', x0, footerY, { width: pageWidth / 3, align: 'left', lineBreak: false })
      doc.text('复核：____________', x0 + pageWidth / 3, footerY, { width: pageWidth / 3, align: 'center', lineBreak: false })
      doc.text('负责人：____________', x0 + (pageWidth * 2) / 3, footerY, { width: pageWidth / 3, align: 'right', lineBreak: false })
      doc.fillColor('#6B7280').fontSize(8.5)
      doc.text(`第 ${i + 1} 页 / 共 ${total} 页`, x0, doc.page.height - doc.page.margins.bottom - 16, {
        width: pageWidth,
        align: 'center',
        lineBreak: false,
      })
    }
    return this.collect(doc)
  }

  /** 账簿打印（GAP-10），与报表共用表格排版引擎 */
  async renderBook(options: BookPdfOptions): Promise<Buffer> {
    return this.renderTable({
      title: options.title,
      metaLines: [
        `编制单位：${options.companyName}`,
        ...options.metaLines,
        `打印人：${options.printedBy || '—'}    打印时间：${options.printedAt}`,
      ],
      columns: options.columns,
      rows: options.rows,
      signatures: ['制表：____________', '复核：____________', '负责人：____________'],
      keywords: [options.title, options.companyName, '制表', '复核', '负责人', '打印人'],
      fontSize: 8,
    })
  }
}
