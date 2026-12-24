import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common'
import { InjectRepository } from '@nestjs/typeorm'
import { Repository } from 'typeorm'
import { createReadStream, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import * as fs from 'node:fs/promises'
import { createHash, randomBytes } from 'node:crypto'
import { SysLog } from '../../entities/sys-log.entity'
import { SysLoginLog } from '../../entities/sys-login-log.entity'
import { computeLogHash, SYS_LOG_RAW_SELECT } from '../../common/utils/log-hash.util'
import { User } from '../../entities/user.entity'
import { Company } from '../../entities/company.entity'
import { Account } from '../../entities/account.entity'
import { Partner } from '../../entities/partner.entity'
import { Voucher } from '../../entities/voucher.entity'
import { VoucherEntry } from '../../entities/voucher-entry.entity'
import { resolveDatabasePath } from '../../config/database.config'
import { openDatabase } from '../../vault/db-open'
import { getBootKeyHex } from '../../vault/keystore'
import {
  checkBackupCompatibility,
  createBackupSnapshot,
  exportPlainDatabase,
  isPlaintextDatabase,
} from '../../vault/vault-backup'
import { readPendingRestore, stagePendingRestore } from '../../vault/pending-restore'
import { isRestartScheduled, scheduleSelfRestart, processStartedAt } from '../../vault/self-restart'
import { requireCompanyId } from '../../common/company/company-context'
import {
  DEFAULT_ALLOW_SELF_APPROVAL,
  DEFAULT_AUTO_POST_THRESHOLD,
} from '../../common/company/company.constants'
import { invalidateCompanyCache } from '../../common/company/company-scope.interceptor'
import { CompanyScopedRepository } from '../../common/company/company.repository'
import { InjectCompanyRepo } from '../../common/company/company-repo.decorator'
import type { PageResult, PaginationQueryDto } from '../../common/dto/pagination.dto'

@Injectable()
export class SystemService {
  private readonly logger = new Logger(SystemService.name)

  constructor(
    @InjectRepository(SysLog) private readonly logRepo: Repository<SysLog>,
    @InjectRepository(SysLoginLog) private readonly loginLogRepo: Repository<SysLoginLog>,
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    @InjectRepository(Company) private readonly companyRepo: Repository<Company>,
    @InjectCompanyRepo(Partner) private readonly partnerRepo: CompanyScopedRepository<Partner>,
    @InjectCompanyRepo(Account) private readonly accountRepo: CompanyScopedRepository<Account>,
    @InjectCompanyRepo(Voucher) private readonly voucherRepo: CompanyScopedRepository<Voucher>,
    @InjectCompanyRepo(VoucherEntry) private readonly entryRepo: CompanyScopedRepository<VoucherEntry>,
  ) {}

  // ==================== 公司信息（当前记账公司） ====================

  /**
   * 读取当前记账公司的信息。
   * 多公司记账后，公司主体信息由 sys_company 承载（每个公司一份），
   * 不再是全局配置，因此票据方向判定天然按公司隔离。
   */
  async getCompanyInfo(): Promise<{
    companyId: string
    companyName: string
    taxNo: string
    code: string
    status: number
    taxpayerType: string
    vatRate: number | null
    taxDeclareCycle: string
    autoPostEnabled: number
    autoPostThreshold: number
    allowSelfApproval: number
  }> {
    const companyId = requireCompanyId()
    const company = await this.companyRepo.findOne({ where: { id: companyId } })
    return {
      companyId,
      companyName: company?.name ?? '',
      taxNo: company?.taxNo ?? '',
      code: company?.code ?? '',
      status: company?.status ?? 0,
      taxpayerType: company?.taxpayerType ?? 'small_scale',
      vatRate: company?.vatRate ?? null,
      taxDeclareCycle: company?.taxDeclareCycle ?? 'month',
      autoPostEnabled: company?.autoPostEnabled ?? 0,
      autoPostThreshold: company?.autoPostThreshold ?? DEFAULT_AUTO_POST_THRESHOLD,
      allowSelfApproval: company?.allowSelfApproval ?? DEFAULT_ALLOW_SELF_APPROVAL,
    }
  }

  /** 保存当前记账公司信息 */
  async saveCompanyInfo(dto: {
    companyName?: string
    taxNo?: string
    taxpayerType?: string
    vatRate?: number
    taxDeclareCycle?: string
    autoPostEnabled?: number
    autoPostThreshold?: number
    allowSelfApproval?: number
  }): Promise<{ message: string }> {
    const companyId = requireCompanyId()
    const company = await this.companyRepo.findOne({ where: { id: companyId } })
    if (!company) throw new NotFoundException('当前记账公司不存在')
    if (dto.companyName !== undefined) company.name = dto.companyName
    if (dto.taxNo !== undefined) company.taxNo = (dto.taxNo || '').trim().toUpperCase() || null
    if (dto.taxpayerType !== undefined) company.taxpayerType = dto.taxpayerType
    if (dto.vatRate !== undefined) company.vatRate = dto.vatRate
    if (dto.taxDeclareCycle !== undefined) company.taxDeclareCycle = dto.taxDeclareCycle
    if (dto.autoPostEnabled !== undefined) company.autoPostEnabled = dto.autoPostEnabled
    if (dto.autoPostThreshold !== undefined) company.autoPostThreshold = dto.autoPostThreshold
    if (dto.allowSelfApproval !== undefined) company.allowSelfApproval = dto.allowSelfApproval ? 1 : 0
    await this.companyRepo.save(company)
    invalidateCompanyCache(companyId)
    return { message: '公司信息已保存' }
  }

  // ==================== 概览 ====================

  /** 工作台统计 */
  async getDashboard(): Promise<any> {
    const today = new Date().toISOString().slice(0, 10)
    const month = today.slice(0, 7)

    const [
      accountCount,
      partnerCount,
      voucherCount,
      draftCount,
      postedCount,
      todayVoucherCount,
      monthVoucherCount,
      companyCount,
    ] = await Promise.all([
      this.accountRepo.count(),
      this.partnerRepo.count(),
      this.voucherRepo.count(),
      this.voucherRepo.count({ where: { status: 'draft' } }),
      this.voucherRepo.count({ where: { status: 'posted' } }),
      this.voucherRepo
        .createQueryBuilder('v')
        .where('v.voucherDate = :today', { today })
        .getCount(),
      this.voucherRepo
        .createQueryBuilder('v')
        .where('v.voucherDate LIKE :month', { month: `${month}%` })
        .getCount(),
      this.companyRepo.count({ where: { status: 1 } }),
    ])

    return {
      accountCount,
      partnerCount,
      voucherCount,
      draftCount,
      postedCount,
      todayVoucherCount,
      monthVoucherCount,
      companyCount,
    }
  }

  // ==================== 操作日志 ====================

  async findLogs(
    query: PaginationQueryDto & { module?: string; username?: string; success?: string; recordId?: string; entityType?: string },
  ): Promise<PageResult<any>> {
    const page = query.page ?? 1
    const pageSize = query.pageSize ?? 20
    const qb = this.logRepo.createQueryBuilder('l')

    if (query.keyword) {
      qb.andWhere('(l.action LIKE :kw OR l.path LIKE :kw OR l.username LIKE :kw)', {
        kw: `%${query.keyword}%`,
      })
    }
    if (query.module) qb.andWhere('l.module = :module', { module: query.module })
    if (query.recordId) qb.andWhere('l.recordId = :recordId', { recordId: query.recordId })
    if (query.entityType) qb.andWhere('l.entityType = :entityType', { entityType: query.entityType })
    if (query.username) qb.andWhere('l.username = :username', { username: query.username })
    if (query.success !== undefined && query.success !== '') {
      qb.andWhere('l.success = :success', { success: query.success === 'true' || query.success === '1' })
    }
    // created_at 由 SQLite datetime('now') 以 UTC 存储，筛选/排序统一按本地时间比较，否则错 8 小时
    if (query.startDate) {
      qb.andWhere(`datetime(l.createdAt, 'localtime') >= :startDate`, { startDate: query.startDate })
    }
    if (query.endDate) {
      qb.andWhere(`datetime(l.createdAt, 'localtime') <= :endDate`, { endDate: `${query.endDate} 23:59:59` })
    }

    const total = await qb.getCount()
    const { entities, raw } = await qb
      .addSelect(`datetime(l.createdAt, 'localtime')`, 'localCreatedAt')
      .orderBy(`datetime(l.createdAt, 'localtime')`, 'DESC')
      .skip((page - 1) * pageSize)
      .take(pageSize)
      .getRawAndEntities()

    // 返回本地时间字符串：否则页面显示的时间比实际早 8 小时，刚产生的日志看起来像清理前的旧日志
    const list = entities.map((e, i) => ({ ...e, createdAt: raw[i]?.localCreatedAt ?? e.createdAt }))

    return { list, total, page, pageSize }
  }

  /** AU-05：串行化日志写入/清理/校验，保证哈希链顺序（SQLite 单写者） */
  private logChain: Promise<unknown> = Promise.resolve()

  private serializeLog<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.logChain.then(fn, fn)
    this.logChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  /** AU-05：归档目录（<DB目录>/log-archive），不参与 cleanLogs 清理 */
  private get logArchiveDir(): string {
    const dir = path.join(path.dirname(resolveDatabasePath()), 'log-archive')
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    return dir
  }

  /** AU-05：清理动作独立文件日志（<DB目录>/logs/audit-clean.log） */
  private get auditCleanLogFile(): string {
    const dir = path.join(path.dirname(resolveDatabasePath()), 'logs')
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    return path.join(dir, 'audit-clean.log')
  }

  /** AU-06：登录/认证事件日志分页查询（本地时间口径与操作日志一致） */
  async findLoginLogs(
    query: PaginationQueryDto & { username?: string; success?: string; event?: string },
  ): Promise<PageResult<any>> {
    const page = query.page ?? 1
    const pageSize = query.pageSize ?? 20
    const qb = this.loginLogRepo.createQueryBuilder('l')
    if (query.username) qb.andWhere('l.username LIKE :un', { un: `%${query.username}%` })
    if (query.event) qb.andWhere('l.event = :event', { event: query.event })
    if (query.success !== undefined && query.success !== '') {
      qb.andWhere('l.success = :success', { success: query.success === 'true' || query.success === '1' })
    }
    if (query.keyword) {
      qb.andWhere('(l.username LIKE :kw OR l.ip LIKE :kw OR l.failReason LIKE :kw)', { kw: `%${query.keyword}%` })
    }
    const total = await qb.getCount()
    const { entities, raw } = await qb
      .addSelect(`datetime(l.createdAt, 'localtime')`, 'localCreatedAt')
      .orderBy(`datetime(l.createdAt, 'localtime')`, 'DESC')
      .skip((page - 1) * pageSize)
      .take(pageSize)
      .getRawAndEntities()
    const list = entities.map((e, i) => ({ ...e, createdAt: raw[i]?.localCreatedAt ?? e.createdAt }))
    return { list, total, page, pageSize }
  }

  /**
   * AU-05：清理历史日志（先归档后删除，至少保留 7 天）。
   * 归档文件写入 <DB目录>/log-archive/sys-log-<时间戳>.jsonl 及 .sha256 清单，
   * 同时写独立文件日志 audit-clean.log 与一条 sys_log。
   */
  async cleanLogs(
    keepDays = 30,
    operator?: { id?: string | null; username?: string | null },
  ): Promise<{
    message: string
    archivedCount: number
    archiveFile: string | null
    archiveHash: string | null
    deletedCount: number
  }> {
    if (!Number.isInteger(keepDays) || keepDays < 7) {
      throw new BadRequestException('至少保留 7 天的日志，不能清理更近的日志')
    }
    const outcome = await this.serializeLog(async () => {
      // created_at 为 UTC 字符串，cutoff 同样转成 UTC 再比较（原先用 Date 等值匹配，永远删不掉）
      const cutoff = new Date(Date.now() - keepDays * 86400000)
        .toISOString()
        .slice(0, 19)
        .replace('T', ' ')
      const rows: Record<string, any>[] = await this.logRepo.query(
        `SELECT ${SYS_LOG_RAW_SELECT} FROM sys_log WHERE created_at < ? ORDER BY seq ASC`,
        [cutoff],
      )
      let archiveFile: string | null = null
      let archiveHash: string | null = null
      if (rows.length > 0) {
        const dir = this.logArchiveDir
        const fileName = `sys-log-${this.backupStamp()}.jsonl`
        const filePath = path.join(dir, fileName)
        const content = rows.map((r) => JSON.stringify(r)).join('\n') + '\n'
        archiveHash = createHash('sha256').update(content, 'utf8').digest('hex')
        await fs.writeFile(filePath, content, 'utf8')
        await fs.writeFile(`${filePath}.sha256`, `${archiveHash}  ${fileName}\ncount=${rows.length}\n`, 'utf8')
        archiveFile = filePath
      }
      let deletedCount = 0
      if (rows.length > 0) {
        await this.logRepo.query('DELETE FROM sys_log WHERE created_at < ?', [cutoff])
        deletedCount = rows.length
      }
      const cleanRecord = {
        time: new Date().toISOString(),
        operatorId: operator?.id ?? null,
        operatorName: operator?.username ?? null,
        keepDays,
        archivedCount: rows.length,
        archiveFile,
        archiveHash,
        deletedCount,
      }
      await fs.appendFile(this.auditCleanLogFile, JSON.stringify(cleanRecord) + '\n', 'utf8')
      return { archivedCount: rows.length, archiveFile, archiveHash, deletedCount }
    })
    await this.record({
      userId: operator?.id ?? null,
      username: operator?.username ?? null,
      module: 'system',
      action: '清理历史日志',
      method: 'POST',
      path: '/system/logs/clean',
      params: JSON.stringify({
        keepDays,
        archivedCount: outcome.archivedCount,
        archiveFile: outcome.archiveFile,
        archiveHash: outcome.archiveHash,
        deletedCount: outcome.deletedCount,
      }),
      success: true,
      duration: 0,
    })
    return {
      message: `已归档 ${outcome.archivedCount} 条并清理 ${outcome.deletedCount} 条 ${keepDays} 天前的历史日志`,
      ...outcome,
    }
  }

  /** AU-05：按 seq 顺序重算哈希链，检出被篡改的日志 */
  async verifyLogChain(): Promise<{
    valid: boolean
    total: number
    firstBrokenId: string | null
    brokenReason?: string
  }> {
    return this.serializeLog(async () => {
      const rows: Record<string, any>[] = await this.logRepo.query(
        `SELECT ${SYS_LOG_RAW_SELECT} FROM sys_log ORDER BY seq ASC`,
      )
      let prevHash: string | null = null
      let prevSeq = 0
      for (const row of rows) {
        if (row.seq === null || row.seq === undefined || Number(row.seq) <= prevSeq) {
          return { valid: false, total: rows.length, firstBrokenId: row.id, brokenReason: '序号不连续或乱序' }
        }
        if ((row.prevHash ?? null) !== prevHash) {
          return { valid: false, total: rows.length, firstBrokenId: row.id, brokenReason: 'prev_hash 与前一条不衔接' }
        }
        if (!row.hash) {
          return { valid: false, total: rows.length, firstBrokenId: row.id, brokenReason: '缺少哈希' }
        }
        const expected = computeLogHash(prevHash, row)
        if (row.hash !== expected) {
          return {
            valid: false,
            total: rows.length,
            firstBrokenId: row.id,
            brokenReason: '内容与哈希不一致（疑似被篡改）',
          }
        }
        prevHash = row.hash
        prevSeq = Number(row.seq)
      }
      return { valid: true, total: rows.length, firstBrokenId: null }
    })
  }

  /** 脱敏并限制深层对象（密码/令牌类字段统一打码，避免把敏感信息写入审计日志） */
  private redactValue(value: any, depth = 0, seen = new WeakSet<object>()): any {
    if (value === null || value === undefined) return value ?? null
    if (value instanceof Date) return value.toISOString()
    if (typeof value !== 'object') {
      if (typeof value === 'string' && value.length > 4000) return value.slice(0, 4000) + '…'
      return value
    }
    if (seen.has(value)) return '[Circular]'
    if (depth > 5) return '[Object]'
    seen.add(value)
    try {
      if (Array.isArray(value)) {
        return value.slice(0, 200).map((v) => this.redactValue(v, depth + 1, seen))
      }
      const out: Record<string, any> = {}
      for (const [k, v] of Object.entries(value)) {
        if (/password|passwd|secret|token/i.test(k)) out[k] = '***'
        else out[k] = this.redactValue(v, depth + 1, seen)
      }
      return out
    } finally {
      seen.delete(value)
    }
  }

  /** AU-03：结构化变更日志（实体类型/记录 ID/前后值，before/after 自动脱敏序列化） */
  async recordChange(input: {
    entityType: string
    recordId: string
    action: string
    module?: string
    before?: any
    after?: any
    params?: any
    userId?: string | null
    username?: string | null
    method?: string | null
    path?: string | null
    ip?: string | null
    userAgent?: string | null
    success?: boolean
    errorMsg?: string | null
    duration?: number
  }): Promise<void> {
    const serialize = (v: any) => (v === undefined || v === null ? null : JSON.stringify(this.redactValue(v)))
    await this.record({
      userId: input.userId ?? null,
      username: input.username ?? null,
      module: input.module ?? input.entityType,
      action: input.action,
      method: input.method ?? null,
      path: input.path ?? null,
      params:
        input.params === undefined
          ? null
          : typeof input.params === 'string'
            ? input.params
            : JSON.stringify(this.redactValue(input.params)),
      entityType: input.entityType,
      recordId: input.recordId,
      beforeValue: serialize(input.before),
      afterValue: serialize(input.after),
      ip: input.ip ?? null,
      userAgent: input.userAgent ?? null,
      success: input.success ?? true,
      errorMsg: input.errorMsg ?? null,
      duration: input.duration ?? 0,
    })
  }

  /** 写入一条日志并接到哈希链尾部（调用方需持有 serializeLog 串行锁） */
  private async writeLogWithHash(entry: Partial<SysLog>): Promise<void> {
    // 取上一条、插入、回写 hash 必须在同一事务内，避免进程异常中止留下「无哈希」断链
    await this.logRepo.manager.transaction(async (manager) => {
      const prevRows: Array<{ seq: number | null; hash: string | null }> = await manager.query(
        'SELECT seq, hash FROM sys_log ORDER BY seq DESC LIMIT 1',
      )
      const prev = prevRows[0]
      const seq = prev?.seq ? Number(prev.seq) + 1 : 1
      const prevHash: string | null = prev?.hash ?? null
      const saved = await manager.save(
        SysLog,
        manager.create(SysLog, { ...entry, seq, prevHash, hash: null } as Partial<SysLog>),
      )
      const rows: Record<string, any>[] = await manager.query(
        `SELECT ${SYS_LOG_RAW_SELECT} FROM sys_log WHERE id = ?`,
        [saved.id],
      )
      if (!rows[0]) return
      const hash = computeLogHash(prevHash, rows[0])
      await manager.update(SysLog, saved.id, { hash })
    })
  }

  /** 记录日志（由日志拦截器与业务显式审计调用；串行写入并维护哈希链） */
  async record(entry: Partial<SysLog>): Promise<void> {
    try {
      await this.serializeLog(() => this.writeLogWithHash(entry))
    } catch (err) {
      this.logger.warn(`写入操作日志失败: ${(err as Error).message}`)
    }
  }

  // ==================== 备份与恢复 ====================

  private get backupDir(): string {
    const dir = path.join(path.dirname(resolveDatabasePath()), 'backup')
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    return dir
  }

  /**
   * 备份文件名时间戳（本地时间）：`YYYY-MM-DD-HH-mm-ss`
   *
   * 不用 `toISOString()`：那是 UTC，东八区会比实际时间少 8 小时，
   * 文件名与界面「备份时间」列对不上；同时把 `T` 也换成 `-`，
   * 便于按文件名直接排序（如 financial-2026-11-14-18-40-03.db）。
   */
  private backupStamp(date = new Date()): string {
    const p = (n: number) => String(n).padStart(2, '0')
    return [
      date.getFullYear(),
      p(date.getMonth() + 1),
      p(date.getDate()),
      p(date.getHours()),
      p(date.getMinutes()),
      p(date.getSeconds()),
    ].join('-')
  }

  /** 列出可用备份 */
  async listBackups(): Promise<any[]> {
    const dir = this.backupDir
    const files = readdirSync(dir).filter((f) => f.endsWith('.db'))
    const result: any[] = []
    for (const file of files) {
      const full = path.join(dir, file)
      const stat = statSync(full)
      result.push({
        filename: file,
        size: stat.size,
        sizeText: this.formatSize(stat.size),
        createdAt: stat.mtime.toISOString(),
      })
    }
    return result.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }

  /**
   * 生成备份文件，返回备份文件名
   *
   * ⚠️ 加密库下 `db.backup()` 不可用（实测报 "backup is not supported with
   * incompatible source and target databases"），统一走 `VACUUM INTO`；
   * 产物与源库同密钥，密文库备份出来也就是密文（G6）。
   */
  async createBackup(): Promise<{ filename: string; size: number }> {
    const dbPath = resolveDatabasePath()
    if (!existsSync(dbPath)) throw new NotFoundException('数据库文件不存在')

    const filename = `financial-${this.backupStamp()}.db`
    const target = path.join(this.backupDir, filename)

    // VACUUM INTO 要求目标文件不存在
    for (const p of [target, `${target}-wal`, `${target}-shm`]) {
      if (existsSync(p)) await fs.rm(p, { force: true })
    }

    await createBackupSnapshot(dbPath, target)

    const size = statSync(target).size
    return { filename, size }
  }

  /**
   * 备份文件下载流
   *
   * @param filename 备份文件名
   * @param format   `cipher`（默认，密文）/ `plain`（明文，前端须二次确认）
   */
  openBackupStream(filename: string, format: 'cipher' | 'plain' = 'cipher') {
    const safe = path.basename(filename)
    const full = path.join(this.backupDir, safe)
    if (!existsSync(full)) throw new NotFoundException('备份文件不存在')
    if (!safe.endsWith('.db')) throw new BadRequestException('非法的备份文件')

    if (format !== 'plain') {
      return { stream: createReadStream(full), filename: safe }
    }

    // 已经是明文备份，直接给
    if (isPlaintextDatabase(full)) {
      return { stream: createReadStream(full), filename: safe.replace(/\.db$/, '-plain.db') }
    }

    // 密文备份 → 临时转成明文再给（流结束后删除临时文件）
    const tmpDir = path.join(os.tmpdir(), 'boki-vault-export')
    const tmp = path.join(tmpDir, `${randomBytes(8).toString('hex')}.db`)
    return {
      stream: this.plainExportStream(full, tmp),
      filename: safe.replace(/\.db$/, '-plain.db'),
    }
  }

  /**
   * 生成明文导出流（临时文件在流关闭后自动删除）。
   */
  private plainExportStream(source: string, tmp: string) {
    const { PassThrough } = require('node:stream')
    const out = new PassThrough()

    void (async () => {
      try {
        await exportPlainDatabase(source, tmp)
        const rs = createReadStream(tmp)
        rs.on('error', (err: Error) => out.destroy(err))
        rs.on('close', () => {
          void fs.rm(tmp, { force: true }).catch(() => undefined)
        })
        rs.pipe(out)
      } catch (err) {
        void fs.rm(tmp, { force: true }).catch(() => undefined)
        out.destroy(err as Error)
      }
    })()

    return out
  }

  /** 同一实例内恢复互斥：并发/重复触发只允许一个进入安全备份、暂存与调度 */
  private restoreInProgress = false

  /**
   * 生成不冲突的安全备份文件名（同秒多次触发时追加 -1、-2…），
   * 避免 VACUUM INTO 因目标已存在抛 500。
   */
  private uniqueSafetyBackupName(prefix: string): string {
    const stamp = this.backupStamp()
    let name = `${prefix}-${stamp}.db`
    let seq = 1
    while (existsSync(path.join(this.backupDir, name))) {
      name = `${prefix}-${stamp}-${seq}.db`
      seq += 1
    }
    return name
  }

  /**
   * 恢复入口幂等判定（在参数/兼容性校验通过之后、任何异步操作之前同步调用）。
   *
   * - 已有恢复在执行中或已安排重启：同目标返回幂等 200，不同目标返回明确中文 409；
   * - 通过时置位进程内互斥标记，调用方必须在 finally 中释放。
   */
  private checkRestoreGuard(
    targetName: string,
  ):
    | { kind: 'proceed' }
    | { kind: 'idempotent' }
    | { kind: 'conflict'; message: string } {
    if (this.restoreInProgress) return { kind: 'idempotent' }
    const pending = readPendingRestore()
    if (isRestartScheduled() || pending) {
      if (pending && pending.sourceName !== targetName) {
        return {
          kind: 'conflict',
          message: `已有待生效的恢复（${pending.sourceName}），请等待服务重启完成后再操作`,
        }
      }
      return { kind: 'idempotent' }
    }
    this.restoreInProgress = true
    return { kind: 'proceed' }
  }

  /**
   * 从备份恢复（**重启后生效**，运行期只做暂存）
   *
   * ⚠️ 两条硬约束：
   * - 加密库必须先校验「备份与当前密钥是否一致」——把明文备份恢复到密文库
   *   （或反过来）都会导致恢复后永久打不开；
   * - **绝不能在运行期覆盖主库文件**：WAL 模式下旧 `-wal`/`-shm` 换不掉，
   *   新文件配旧日志会被 SQLite 判成 `file is not a database` / `malformed`，
   *   整个应用当场报废。因此这里只把备份暂存到主库同目录，
   *   由 `main.ts` 启动早期（无连接时）原子替换。
   */
  async restoreBackup(filename: string): Promise<{ message: string; filename: string; restarting: boolean }> {
    const safe = path.basename(filename)
    const source = path.join(this.backupDir, safe)
    if (!existsSync(source)) throw new NotFoundException('备份文件不存在')

    const compatible = checkBackupCompatibility(source)
    if (!compatible.ok) {
      throw new BadRequestException({ code: 50011, message: compatible.message })
    }

    const guard = this.checkRestoreGuard(safe)
    if (guard.kind !== 'proceed') {
      if (guard.kind === 'conflict') throw new ConflictException(guard.message)
      return {
        restarting: true,
        message: '恢复已安排或正在重启，请勿重复操作',
        filename: '',
      }
    }

    try {
      // 当前库先做一份一致性快照（VACUUM INTO：把 WAL 里未落盘的提交也带上，
      // 裸 copyFile 会丢这部分数据）
      const safety = path.join(this.backupDir, this.uniqueSafetyBackupName('pre-restore'))
      await createBackupSnapshot(resolveDatabasePath(), safety)

      stagePendingRestore(source, safe)

      // 响应写完后自动重启：新进程启动时在「无连接」状态下原子换库
      scheduleSelfRestart({ log: (message) => this.logger.warn(message) })

      const safetyName = path.basename(safety)
      this.logger.warn(`已暂存备份 ${safe}，安全备份: ${safetyName}；服务即将自动重启换库`)
      return {
        restarting: true,
        message:
          `已从备份「${safe}」恢复，恢复前的安全备份已保存为 ${safetyName}。` +
          '服务正在自动重启以切换到新库，请稍候（约 10 秒），重启后需要重新登录。',
        filename: safetyName,
      }
    } finally {
      this.restoreInProgress = false
    }
  }

  /**
   * 上传明文数据库 → 用当前 vault.key 加密 → 覆盖主库（恢复后需重启）。
   *
   * 对应《数据备份与恢复手册》§4 的明文恢复：手工会话里要「挪走 vault.json 让系统
   * 启动时重新加密」，这里直接在内存/临时文件里完成 rekey，界面一键完成且无需停机。
   *
   * 安全约束：
   * - 只接受明文 SQLite（密文备份走列表里的「恢复」，否则会得到 file is not a database）；
   * - 先校验是本系统库（关键表齐全），再校验加密后可读且凭证条数一致；
   * - 覆盖前必须生成 pre-restore 安全备份。
   */
  async restorePlainDatabase(
    file: { buffer: Buffer; originalname: string; size: number } | undefined,
    confirm?: string | boolean,
  ): Promise<{ message: string; filename: string; vouchers: number; restarting: boolean }> {
    if (!file?.buffer?.length) throw new BadRequestException('请选择要恢复的数据库文件')
    if (confirm !== true && confirm !== 'true') {
      throw new BadRequestException('恢复会覆盖当前全部数据，请确认后重试')
    }

    const tmpDir = path.join(os.tmpdir(), 'boki-vault-restore')
    if (!existsSync(tmpDir)) mkdirSync(tmpDir, { recursive: true })
    const plainFile = path.join(tmpDir, `upload-${randomBytes(6).toString('hex')}.db`)
    const encFile = path.join(tmpDir, `encrypted-${randomBytes(6).toString('hex')}.db`)

    await fs.writeFile(plainFile, file.buffer)
    try {
      if (!isPlaintextDatabase(plainFile)) {
        throw new BadRequestException(
          '该文件不是明文 SQLite 数据库；如果是系统导出的加密备份，请用备份列表里的「恢复」',
        )
      }

      const keyHex = getBootKeyHex()
      if (!keyHex) {
        throw new BadRequestException('当前数据库未处于加密状态或未加载密钥，无法执行加密恢复')
      }

      // 1) 校验是本系统的库，并记录凭证条数用于加密后比对
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const Database = require('better-sqlite3')
      const plain = new Database(plainFile)
      let before = 0
      try {
        plain.pragma('wal_checkpoint(TRUNCATE)')
        plain.pragma('journal_mode = DELETE')
        const tables = new Set(
          (plain.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(
            (r) => r.name,
          ),
        )
        const missing = ['sys_company', 'fin_voucher', 'fin_voucher_entry'].filter((t) => !tables.has(t))
        if (missing.length) {
          throw new BadRequestException(`该文件不是本系统的数据库（缺少表：${missing.join('、')}）`)
        }
        before = (plain.prepare('SELECT count(*) AS c FROM fin_voucher').get() as { c: number }).c
      } finally {
        plain.close()
      }

      // 2) 明文 → 与当前 vault.key 一致的密文（原地 rekey）
      await fs.copyFile(plainFile, encFile)
      const enc = new Database(encFile)
      try {
        enc.pragma("cipher = 'sqlcipher'")
        enc.pragma('legacy = 4')
        enc.pragma(`rekey = "x'${keyHex}'"`)
      } finally {
        enc.close()
      }

      // 3) 用当前密钥重开校验，确保恢复后一定打得开
      const check = openDatabase(encFile, { readonly: true, keyHex, legacy: 4, fileMustExist: true })
      let after = 0
      try {
        after = (check.prepare('SELECT count(*) AS c FROM fin_voucher').get() as { c: number }).c
      } finally {
        check.close()
      }
      if (after !== before) {
        throw new BadRequestException(`加密校验失败（凭证 ${before} → ${after}），已中止恢复，当前数据未改动`)
      }

      const guard = this.checkRestoreGuard(file.originalname)
      if (guard.kind !== 'proceed') {
        if (guard.kind === 'conflict') throw new ConflictException(guard.message)
        return {
          restarting: true,
          message: '恢复已安排或正在重启，请勿重复操作',
          filename: '',
          vouchers: after,
        }
      }

      try {
        // 4) 当前库先做一致性快照（含 WAL 中未落盘的提交）
        const safety = path.join(this.backupDir, this.uniqueSafetyBackupName('pre-restore-plain'))
        await createBackupSnapshot(resolveDatabasePath(), safety)

        // 5) 只暂存，不覆盖运行中的主库（重启时由 main.ts 替换）
        stagePendingRestore(encFile, file.originalname)

        // 响应写完后自动重启：新进程启动时在「无连接」状态下原子换库
        scheduleSelfRestart({ log: (message) => this.logger.warn(message) })

        const safetyName = path.basename(safety)
        this.logger.warn(
          `已暂存上传的明文库「${file.originalname}」（凭证 ${after} 条），安全备份: ${safetyName}；服务即将自动重启换库`,
        )
        return {
          restarting: true,
          message:
            `已恢复「${file.originalname}」并用当前密钥重新加密（凭证 ${after} 条）。` +
            `恢复前的安全备份已保存为 ${safetyName}。` +
            '服务正在自动重启以切换到新库，请稍候（约 10 秒），重启后需要重新登录。',
          filename: safetyName,
          vouchers: after,
        }
      } finally {
        this.restoreInProgress = false
      }
    } finally {
      for (const p of [
        plainFile,
        `${plainFile}-wal`,
        `${plainFile}-shm`,
        encFile,
        `${encFile}-wal`,
        `${encFile}-shm`,
      ]) {
        await fs.rm(p, { force: true }).catch(() => undefined)
      }
    }
  }

  /** 删除备份文件 */
  async removeBackup(filename: string): Promise<{ message: string }> {
    const safe = path.basename(filename)
    const full = path.join(this.backupDir, safe)
    if (!existsSync(full)) throw new NotFoundException('备份文件不存在')
    await fs.rm(full, { force: true })
    return { message: '备份已删除' }
  }

  // ==================== 工具 ====================

  /** 数据统计（系统信息） */
  async getSystemInfo(): Promise<any> {
    const dbPath = resolveDatabasePath()
    const dbSize = existsSync(dbPath) ? statSync(dbPath).size : 0

    const [accounts, vouchers, entries, users, logs, companies] = await Promise.all([
      this.accountRepo.count(),
      this.voucherRepo.count(),
      this.entryRepo.count(),
      this.userRepo.count(),
      this.logRepo.count(),
      this.companyRepo.count(),
    ])

    return {
      database: {
        driver: 'better-sqlite3',
        path: dbPath,
        size: dbSize,
        sizeText: this.formatSize(dbSize),
      },
      counts: { accounts, vouchers, entries, users, logs, companies },
      nodeVersion: process.version,
      platform: `${process.platform} ${process.arch}`,
      uptime: Math.floor(process.uptime()),
      // 进程启动时间与 pid：恢复后自重启，前端据此确认「已经是新进程」
      startedAt: processStartedAt(),
      pid: process.pid,
    }
  }

  private formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} KB`
    return `${(bytes / 1024 / 1024).toFixed(2)} MB`
  }
}
