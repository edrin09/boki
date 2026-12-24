import * as fs from 'node:fs'
import * as path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { looksEncrypted, readAttachment } from '../../vault/attachment-cipher'
import type { MigrationScript } from './types'

type Row = Record<string, any>

const RECEIPT_COLUMNS = [
  'id', 'created_at', 'updated_at', 'company_id', 'file_name', 'mime_type', 'receipt_type',
  'receipt_type_name', 'storage_path', 'sha256', 'page_count', 'raw_text', 'structured',
  'confidence', 'status', 'bookable', 'block_reason', 'issue_date', 'amount', 'tax_amount',
  'invoice_code', 'invoice_no', 'seller_name', 'buyer_name', 'seller_tax_no', 'buyer_tax_no',
  'related_id', 'folder_path', 'created_by', 'created_by_name', 'voucher_id', 'claim_ids',
  'reject_reason', 'confirmed_by', 'confirmed_by_name', 'confirmed_at', 'rejected_at', 'remark',
  'direction_override', 'original_structured', 'correction_log', 'reversal_of_receipt_id',
  'reversed_by_receipt_id', 'verify_status', 'verified_at', 'verify_result', 'submitted_by',
  'submitted_by_name', 'submitted_at', 'audited_by', 'audited_by_name', 'audited_at',
  'deleted_at', 'deleted_by', 'deleted_by_name', 'retention_until',
] as const

function camel(column: string): string {
  return column.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase())
}

function uploadRoot(): string {
  return path.resolve(process.env.UPLOAD_DIR || path.join('data', 'uploads'))
}

function relativeUploadPath(storagePath: string): string {
  return String(storagePath).replace(/\\/g, '/').replace(/^\/+/, '').replace(/^uploads\/+/, '')
}

function voiceStoragePath(storagePath: string): string {
  const rel = relativeUploadPath(storagePath)
  return rel ? `uploads/${rel}` : ''
}

function backupCandidates(dbPath: string): string[] {
  const backupDir = path.join(path.dirname(dbPath), 'backup')
  if (!fs.existsSync(backupDir)) return []
  const result: string[] = []
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && entry.name === 'financial.db') result.push(full)
    }
  }
  walk(backupDir)
  return result.sort((a, b) => {
    const at = fs.statSync(a).mtimeMs
    const bt = fs.statSync(b).mtimeMs
    return bt - at || b.localeCompare(a)
  })
}

function tableColumns(db: any, table: string): string[] {
  return (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map((x) => x.name)
}

function readBackupReceipts(db: any): Row[] {
  const columns = tableColumns(db, 'fin_receipt')
  if (!columns.includes('voucher_id') || !columns.includes('sha256')) return []
  const selected = RECEIPT_COLUMNS.filter((c) => columns.includes(c))
  const filters = ["voucher_id IS NOT NULL", "voucher_id <> ''", "sha256 IS NOT NULL", "sha256 <> ''"]
  if (columns.includes('deleted_at')) filters.push('deleted_at IS NULL')
  const cols = selected.map((c) => `${c} AS ${camel(c)}`).join(', ')
  return db.prepare(`SELECT ${cols} FROM fin_receipt WHERE ${filters.join(' AND ')}`).all() as Row[]
}

function attachmentKey(companyId: string, fileHash: string): string {
  return `${companyId}:${String(fileHash).toLowerCase()}`
}

function isLegacyUploadPath(storagePath: string): boolean {
  const rel = String(storagePath || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/^uploads\/+/, '')
  return !!rel && !rel.startsWith('vouchers/') && /\.pdf$/i.test(rel)
}

/**
 * VO-07 补偿迁移：安装包内置的第一版迁移只恢复凭证附件行，未恢复发票台账和
 * 凭证-发票关联。本迁移按公司 + 文件哈希精确匹配旧备份中的发票元数据，
 * 对没有旧备份的安装环境，则将旧上传目录中的 PDF 建为最小发票台账记录。
 * 不猜测金额、发票号码等不存在的信息。
 */
export const migration20261224RestoreInvoiceLinks: MigrationScript = {
  version: '20261224-02-restore-invoice-links',
  description: 'VO-07 补偿恢复：将旧上传 PDF 归入发票分类，并恢复凭证-发票关联',
  async up(ctx) {
    if (!(await ctx.hasTable('fin_voucher')) || !(await ctx.hasTable('fin_voucher_attachment'))) return
    if (!(await ctx.hasTable('fin_receipt'))) return

    const query = ctx.queryRunner
    const attachments = await query.query(
      `SELECT id, company_id AS companyId, voucher_id AS voucherId, file_name AS fileName,
              mime_type AS mimeType, file_hash AS fileHash, file_size AS fileSize,
              storage_path AS storagePath, uploaded_at AS uploadedAt
       FROM fin_voucher_attachment
       ORDER BY created_at ASC`,
    ) as Row[]
    const candidates = attachments.filter((row) => isLegacyUploadPath(String(row.storagePath || '')))
    if (!candidates.length) return

    const vouchers = await query.query('SELECT id, company_id AS companyId FROM fin_voucher') as Row[]
    const voucherCompanies = new Map(vouchers.map((v) => [String(v.id), String(v.companyId)]))
    const usable = candidates.filter((row) => voucherCompanies.has(String(row.voucherId)))
    if (!usable.length) return

    const existingRows = await query.query(
      `SELECT ${RECEIPT_COLUMNS.map((c) => `${c} AS ${camel(c)}`).join(', ')} FROM fin_receipt`,
    ) as Row[]
    const existingByHash = new Map<string, Row>()
    const existingById = new Map<string, Row>()
    for (const row of existingRows) {
      existingById.set(String(row.id), row)
      if (row.sha256) existingByHash.set(attachmentKey(String(row.companyId || ''), String(row.sha256)), row)
    }

    // 旧备份仅在文件、公司、凭证都仍存在时作为恢复来源；按哈希关联，不按文件名猜测。
    const legacyByHash = new Map<string, Row>()
    const dbPath = query.connection.options.database
    if (typeof dbPath === 'string') {
      for (const backup of backupCandidates(dbPath)) {
        try {
          const { openDatabase } = await import('../../vault/db-open')
          const { getBootKeyHex } = await import('../../vault/keystore')
          const oldDb = openDatabase(backup, { readonly: true, keyHex: getBootKeyHex(), fileMustExist: true })
          try {
            const hasTable = oldDb
              .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fin_receipt'")
              .get()
            if (!hasTable) continue
            for (const row of readBackupReceipts(oldDb)) {
              const hash = String(row.sha256 || '').toLowerCase()
              const companyId = String(row.companyId || '')
              if (!hash || !companyId) continue
              const key = attachmentKey(companyId, hash)
              if (!legacyByHash.has(key) && usable.some((a) => attachmentKey(String(a.companyId || ''), String(a.fileHash || '')) === key)) {
                legacyByHash.set(key, row)
              }
            }
          } finally {
            oldDb.close()
          }
        } catch (err: any) {
          ctx.logger.warn(`读取备份 ${backup} 中的发票台账失败，已跳过：${err?.message || err}`)
        }
      }
    }

    const currentColumns = new Set(
      (await query.query('PRAGMA table_info("fin_receipt")') as Array<{ name: string }>).map((x) => x.name),
    )
    let restoredReceipts = 0
    let restoredLinks = 0
    let skipped = 0

    for (const attachment of usable) {
      const companyId = String(attachment.companyId || voucherCompanies.get(String(attachment.voucherId)) || '')
      const voucherId = String(attachment.voucherId)
      const fileHash = String(attachment.fileHash || '').toLowerCase()
      const key = attachmentKey(companyId, fileHash)
      if (!companyId || !fileHash) {
        skipped++
        continue
      }

      const rel = relativeUploadPath(String(attachment.storagePath || ''))
      const filePath = path.resolve(uploadRoot(), rel)
      try {
        const raw = fs.readFileSync(filePath)
        const data = looksEncrypted(raw) ? await readAttachment(filePath) : raw
        const actualHash = createHash('sha256').update(data).digest('hex')
        if (actualHash !== fileHash) {
          ctx.logger.warn(`旧发票「${attachment.fileName}」文件哈希不一致，已跳过关联`)
          skipped++
          continue
        }
      } catch (err: any) {
        ctx.logger.warn(`旧发票「${attachment.fileName}」无法读取，已跳过关联：${err?.message || err}`)
        skipped++
        continue
      }

      let receipt = existingByHash.get(key)
      if (receipt && receipt.deletedAt) {
        // 已由用户移入回收站的票据不自动复活。
        skipped++
        continue
      }

      if (!receipt) {
        const legacy = legacyByHash.get(key)
        const candidateId = String(legacy?.id || randomUUID())
        // 复用旧 ID 时避免主键冲突，但始终以公司 + 哈希的已有记录为准。
        const id = existingById.has(candidateId) ? randomUUID() : candidateId
        const receiptType = String(legacy?.receiptType || 'invoice')
        const receiptTypeName = receiptType === 'invoice' ? '增值税发票' : String(legacy?.receiptTypeName || '增值税发票')
        const status = String(legacy?.status || 'confirmed')
        const fields = new Map<string, any>()
        if (legacy) {
          for (const col of RECEIPT_COLUMNS) {
            if (currentColumns.has(col) && legacy[camel(col)] !== undefined) fields.set(col, legacy[camel(col)])
          }
          if (currentColumns.has('id')) fields.set('id', id)
          if (currentColumns.has('company_id')) fields.set('company_id', companyId)
          if (currentColumns.has('voucher_id')) fields.set('voucher_id', voucherId)
          if (currentColumns.has('receipt_type')) fields.set('receipt_type', receiptType)
          if (currentColumns.has('receipt_type_name')) fields.set('receipt_type_name', receiptTypeName)
        } else {
          fields.set('id', id)
          fields.set('company_id', companyId)
          fields.set('file_name', String(attachment.fileName || path.basename(rel)).slice(0, 255))
          fields.set('mime_type', String(attachment.mimeType || 'application/pdf'))
          fields.set('receipt_type', 'invoice')
          fields.set('receipt_type_name', '增值税发票')
          fields.set('storage_path', voiceStoragePath(rel))
          fields.set('sha256', fileHash)
          fields.set('page_count', 1)
          fields.set('confidence', 0)
          fields.set('voucher_id', voucherId)
        }
        // 新版表字段若备份中不存在，交给实体定义的默认值，避免写入 NULL。
        if (currentColumns.has('storage_path')) fields.set('storage_path', voiceStoragePath(String(legacy?.storagePath || rel)))
        if (currentColumns.has('file_name') && !fields.has('file_name')) fields.set('file_name', String(attachment.fileName || path.basename(rel)).slice(0, 255))
        if (currentColumns.has('mime_type') && !fields.has('mime_type')) fields.set('mime_type', String(attachment.mimeType || 'application/pdf'))
        if (currentColumns.has('sha256')) fields.set('sha256', fileHash)
        if (currentColumns.has('status') && !fields.has('status')) fields.set('status', status)
        const insertCols = [...fields.keys()].filter((c) => currentColumns.has(c))
        await query.query(
          `INSERT INTO fin_receipt (${insertCols.map((c) => `"${c}"`).join(', ')}) VALUES (${insertCols.map(() => '?').join(', ')})`,
          insertCols.map((c) => fields.get(c)),
        )
        receipt = { id, companyId, sha256: fileHash, voucherId }
        existingByHash.set(key, receipt)
        existingById.set(id, receipt)
        restoredReceipts++
      } else {
        const updates: string[] = []
        const values: any[] = []
        if (currentColumns.has('receipt_type') && String(receipt.receiptType || '') !== 'invoice') {
          updates.push('receipt_type = ?')
          values.push('invoice')
        }
        if (currentColumns.has('receipt_type_name') && String(receipt.receiptTypeName || '') !== '增值税发票') {
          updates.push('receipt_type_name = ?')
          values.push('增值税发票')
        }
        if (currentColumns.has('storage_path') && String(receipt.storagePath || '') !== voiceStoragePath(String(attachment.storagePath || rel))) {
          updates.push('storage_path = ?')
          values.push(voiceStoragePath(String(attachment.storagePath || rel)))
        }
        if (currentColumns.has('voucher_id') && !receipt.voucherId) {
          updates.push('voucher_id = ?')
          values.push(voucherId)
        }
        if (updates.length) {
          values.push(String(receipt.id))
          await query.query(`UPDATE fin_receipt SET ${updates.join(', ')} WHERE id = ?`, values)
        }
      }

      if (await ctx.hasTable('fin_voucher_receipt')) {
        const existingLegacyLink = await query.query(
          `SELECT id FROM fin_voucher_receipt
           WHERE company_id = ? AND voucher_id = ? AND receipt_id = ? LIMIT 1`,
          [companyId, voucherId, String(receipt.id)],
        ) as Row[]
        if (existingLegacyLink.length) continue

        const occupied = await query.query(
          `SELECT id FROM fin_voucher_receipt
           WHERE company_id = ? AND receipt_id = ? AND voucher_id <> ? LIMIT 1`,
          [companyId, String(receipt.id), voucherId],
        ) as Row[]
        if (occupied.length) {
          ctx.logger.warn(`发票「${attachment.fileName}」已关联到其他凭证，已跳过重复关联`)
          skipped++
          continue
        }
        await ctx.execute(
          `INSERT INTO fin_voucher_receipt
            (id, created_at, updated_at, company_id, voucher_id, receipt_id, relation_type)
           VALUES (?, datetime('now'), datetime('now'), ?, ?, ?, 'legacy')`,
          [randomUUID(), companyId, voucherId, String(receipt.id)],
        )
        restoredLinks++
      }
    }

    ctx.logger.log(`已补偿恢复旧上传 PDF：发票 ${restoredReceipts} 条，凭证关联 ${restoredLinks} 条，跳过 ${skipped} 条`)
  },
}
