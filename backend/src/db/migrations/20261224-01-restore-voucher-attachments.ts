import * as fs from 'node:fs'
import * as path from 'node:path'
import { createHash } from 'node:crypto'
import { looksEncrypted, readAttachment } from '../../vault/attachment-cipher'
import type { MigrationScript } from './types'

/** 旧版上传的附件只记录在 fin_receipt，需要按文件哈希核对后回填。 */
interface LegacyReceiptLink {
  id: string
  companyId: string
  voucherId: string
  fileName: string
  mimeType: string
  storagePath: string
  sha256: string
}

const LINK_COLUMNS = [
  'id', 'company_id', 'voucher_id', 'file_name', 'mime_type', 'storage_path', 'sha256',
] as const

function camel(column: string): string {
  return column.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase())
}

function selectLinks(db: any, hasDeletedAt: boolean): LegacyReceiptLink[] {
  const cols = LINK_COLUMNS.map((c) => `${c} AS ${camel(c)}`).join(', ')
  const softDeleteFilter = hasDeletedAt ? ' AND deleted_at IS NULL' : ''
  return db.prepare(
    `SELECT ${cols}
     FROM fin_receipt
     WHERE voucher_id IS NOT NULL AND voucher_id <> ''
       AND storage_path IS NOT NULL AND storage_path <> ''
       AND sha256 IS NOT NULL AND sha256 <> ''${softDeleteFilter}`,
  ).all() as LegacyReceiptLink[]
}

function uploadRoot(): string {
  return path.resolve(process.env.UPLOAD_DIR || path.join('data', 'uploads'))
}

/** 旧 fin_receipt.storage_path 带 uploads/ 前缀，新附件明细存 uploads 根下相对路径。 */
function relativeUploadPath(storagePath: string): string {
  return String(storagePath).replace(/\\/g, '/').replace(/^\/+/, '').replace(/^uploads\/+/, '')
}

function existsInUploadRoot(storagePath: string): boolean {
  const rel = relativeUploadPath(storagePath)
  return !!rel && fs.existsSync(path.resolve(uploadRoot(), rel))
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

/**
 * VO-07 数据修复。
 *
 * 第一版核心账套迁移曾被安装包执行过；按迁移约定版本发布后不再修改，
 * 发票台账与单据关联的补偿由 20261224-02 完成。
 */
export const migration20261224RestoreVoucherAttachments: MigrationScript = {
  version: '20261224-01-restore-voucher-attachments',
  description: 'VO-07 数据修复：将旧票据中的凭证附件回填到 fin_voucher_attachment',
  async up(ctx) {
    if (!(await ctx.hasTable('fin_voucher_attachment')) || !(await ctx.hasTable('fin_voucher'))) return
    const current = await ctx.hasTable('fin_receipt')
      ? await ctx.queryRunner.query(
        `SELECT ${LINK_COLUMNS.map((c) => `${c} AS ${camel(c)}`).join(', ')}
         FROM fin_receipt
         WHERE voucher_id IS NOT NULL AND voucher_id <> ''
           AND storage_path IS NOT NULL AND storage_path <> ''
           AND sha256 IS NOT NULL AND sha256 <> ''` +
          ((await ctx.hasColumn('fin_receipt', 'deleted_at')) ? ' AND deleted_at IS NULL' : ''),
      ) as LegacyReceiptLink[]
      : []
    const links = new Map<string, LegacyReceiptLink>()
    for (const row of current) {
      if (existsInUploadRoot(row.storagePath)) links.set(String(row.id), row)
    }

    // 当前库已把旧 fin_receipt 清空时，用户本机备份仍可能是唯一准确的映射来源。
    if (links.size === 0) {
      const dbPath = ctx.queryRunner.connection.options.database
      if (typeof dbPath === 'string') {
        for (const backup of backupCandidates(dbPath)) {
          try {
            const { openDatabase } = await import('../../vault/db-open')
            const { getBootKeyHex } = await import('../../vault/keystore')
            const oldDb = openDatabase(backup, { readonly: true, keyHex: getBootKeyHex(), fileMustExist: true })
            try {
              const hasLinks = oldDb
                .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fin_receipt'")
                .get()
              if (!hasLinks) continue
              const hasDeletedAt = (oldDb.prepare('PRAGMA table_info("fin_receipt")').all() as Array<{ name: string }>)
                .some((column) => column.name === 'deleted_at')
              for (const row of selectLinks(oldDb, hasDeletedAt)) {
                if (!links.has(String(row.id)) && existsInUploadRoot(row.storagePath)) {
                  links.set(String(row.id), row)
                }
              }
              if (links.size) break
            } finally {
              oldDb.close()
            }
          } catch (err: any) {
            ctx.logger.warn(`读取备份 ${backup} 中的旧附件关联失败，已跳过：${err?.message || err}`)
          }
        }
      }
    }

    if (!links.size) return

    const [vouchers, companies] = await Promise.all([
      ctx.queryRunner.query('SELECT id, company_id AS companyId FROM fin_voucher') as Promise<Array<{ id: string; companyId: string }>>,
      ctx.hasTable('sys_company')
        ? ctx.queryRunner.query('SELECT id FROM sys_company') as Promise<Array<{ id: string }>>
        : Promise.resolve([]),
    ])
    const voucherCompany = new Map(vouchers.map((v) => [v.id, v.companyId]))
    const companyIds = new Set(companies.map((c) => c.id))
    let restored = 0

    for (const row of links.values()) {
      if (!voucherCompany.has(row.voucherId)) continue
      const companyId = row.companyId || voucherCompany.get(row.voucherId) || ''
      if (companyIds.size && companyId && !companyIds.has(companyId)) continue

      const rel = relativeUploadPath(row.storagePath)
      const filePath = path.resolve(uploadRoot(), rel)
      let fileSize: number
      let actualHash: string
      try {
        const raw = fs.readFileSync(filePath)
        const data = looksEncrypted(raw) ? await readAttachment(filePath) : raw
        fileSize = data.length
        actualHash = createHash('sha256').update(data).digest('hex')
      } catch (err: any) {
        ctx.logger.warn(`旧附件「${row.fileName}」无法读取，已跳过恢复：${err?.message || err}`)
        continue
      }
      const fileHash = String(row.sha256).toLowerCase()
      if (actualHash !== fileHash) {
        ctx.logger.warn(`旧附件「${row.fileName}」文件哈希与登记值不一致，已跳过恢复`)
        continue
      }

      const exists = await ctx.queryRunner.query(
        `SELECT id FROM fin_voucher_attachment
         WHERE company_id = ? AND voucher_id = ? AND storage_path = ? AND file_hash = ? LIMIT 1`,
        [companyId, row.voucherId, rel, fileHash],
      ) as Array<{ id: string }>
      if (!exists.length) {
        await ctx.execute(
          `INSERT INTO fin_voucher_attachment
            (id, created_at, updated_at, company_id, voucher_id, file_name, mime_type, file_hash, file_size, storage_path, uploaded_by, uploaded_at)
           VALUES (?, datetime('now'), datetime('now'), ?, ?, ?, ?, ?, ?, ?, NULL, datetime('now'))`,
          [row.id, companyId, row.voucherId, path.basename(row.fileName || rel).slice(0, 200), row.mimeType || 'application/octet-stream', fileHash, fileSize, rel],
        )
        restored++
      }
    }
    ctx.logger.log(`已恢复旧版凭证附件关联 ${restored} 条`)
  },
}
