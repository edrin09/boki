import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common'
import { InjectDataSource } from '@nestjs/typeorm'
import { DataSource, getMetadataArgsStorage } from 'typeorm'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { pluginsRootDir } from './plugin.paths'
import {
  readState,
  removeEntry,
  setEntry,
} from './plugin.state'
import { readInstalledManifest } from './plugin.loader'
import { findRetiredPluginInfo, listRetiredPluginMap } from './plugin.replacement'
import type {
  InstalledPluginInfo,
  PluginManifest,
} from './plugin.types'

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]*$/
const TABLE_NAME_RE = /^[A-Za-z0-9_]+$/

/**
 * 内核自有表名集合（来源于 backend/src/entities/*.entity.ts 中的 @Entity 表名）。
 * 插件 manifest.tables 或实体元数据即使误声明了这些表，卸载时也必须跳过，严禁 DROP。
 */
const CORE_TABLE_NAMES = new Set<string>([
  'fin_account',
  'fin_ai_action_alias',
  'fin_ai_doc_type',
  'fin_approval_record',
  'fin_approval_rule',
  'fin_aux_dimension',
  'fin_bank_account',
  'fin_bank_outstanding_item',
  'fin_bank_reconcile_match',
  'fin_bank_stmt_row',
  'fin_cash_count',
  'fin_cash_flow',
  'fin_classify_rule',
  'fin_department',
  'fin_employee',
  'fin_employee_settlement',
  'fin_expense_claim',
  'fin_expense_claim_item',
  'fin_fixed_expense',
  'fin_fixed_expense_log',
  'fin_income_expense',
  'fin_initial_balance',
  'fin_initial_balance_aux',
  'fin_input_vat_ledger',
  'fin_loan',
  'fin_partner',
  'fin_payroll',
  'fin_payroll_item',
  'fin_period',
  'fin_project',
  'fin_receipt',
  'fin_report_issue',
  'fin_report_item_map',
  'fin_report_note',
  'fin_social_insurance_config',
  'fin_social_payment',
  'fin_social_payment_item',
  'fin_tax_config',
  'fin_voucher',
  'fin_voucher_attachment',
  'fin_voucher_entry',
  'fin_voucher_entry_aux',
  'fin_voucher_print_log',
  'fin_voucher_receipt',
  'fin_voucher_revision',
  'fin_voucher_seq',
  'fin_voucher_status_log',
  'fin_write_off',
  'fin_write_off_detail',
  'fin_year_archive',
  'sys_auth_session',
  'sys_company',
  'sys_config',
  'sys_log',
  'sys_login_ip_guard',
  'sys_login_log',
  'sys_permission',
  'sys_role',
  'sys_user',
  'sys_user_company',
])

/**
 * 已安装插件的运行时管理（启停 / 卸载 / 清单）。
 *
 * 安装只走远程插件市场（RemoteMarketService）——内核与客户端都不再携带
 * 任何本地插件目录，所以这里没有「市场目录」概念，也没有从本地目录复制安装的路径。
 */
@Injectable()
export class PluginsService {
  private readonly logger = new Logger(PluginsService.name)

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  // ==================== 查询 ====================

  installed(): InstalledPluginInfo[] {
    const state = readState()
    const retiredMap = listRetiredPluginMap()
    const result: InstalledPluginInfo[] = []
    for (const [id, entry] of Object.entries(state.plugins)) {
      if (retiredMap.has(id)) continue
      const manifest = readInstalledManifest(id)
      if (!manifest || retiredMap.has(manifest.id)) continue
      result.push({
        manifest,
        enabled: entry.enabled,
        installedAt: entry.installedAt,
        dir: path.join(pluginsRootDir(), id),
        /** 是否有更新由前端拿远程市场索引比对（catalogVersion 已随本地目录一并移除） */
        hasUpdate: false,
        missingDependencies: Object.keys(manifest.dependencies ?? {}).filter(
          (dep) => !state.plugins[dep]?.enabled,
        ),
      })
    }
    return result
  }

  /**
   * 前端运行时使用：返回已启用、且硬依赖都满足的 manifest。
   *
   * 依赖缺失的插件只从清单中剔除（前端菜单/路由/插槽随之消失），
   * 不改动它的 enabled 状态；依赖恢复后自动回来。
   */
  enabledManifests(): PluginManifest[] {
    const state = readState()
    const retiredMap = listRetiredPluginMap()
    const enabled = new Map<string, PluginManifest>()
    for (const [id, entry] of Object.entries(state.plugins)) {
      if (!entry.enabled || retiredMap.has(id)) continue
      const manifest = readInstalledManifest(id)
      if (manifest && !retiredMap.has(manifest.id)) enabled.set(id, manifest)
    }

    // 注意：visiting 只跟踪当前递归路径（进出成对），否则菱形依赖
    // （如 voice -> ocr 且 voice -> hr -> ocr）会被误判成环。
    const resolved = new Map<string, boolean>()
    const resolvable = (id: string, visiting: Set<string>): boolean => {
      const cached = resolved.get(id)
      if (cached !== undefined) return cached
      if (visiting.has(id)) return false
      const manifest = enabled.get(id)
      if (!manifest) {
        resolved.set(id, false)
        return false
      }
      visiting.add(id)
      const ok = Object.keys(manifest.dependencies ?? {}).every((dep) => resolvable(dep, visiting))
      visiting.delete(id)
      resolved.set(id, ok)
      return ok
    }

    return [...enabled.entries()]
      .filter(([id]) => resolvable(id, new Set()))
      .map(([, manifest]) => manifest)
  }

  detail(id: string): { manifest: PluginManifest; installed: boolean; enabled: boolean } {
    this.assertId(id)
    const manifest = readInstalledManifest(id)
    if (!manifest) throw new NotFoundException(`插件 ${id} 未安装`)
    const entry = readState().plugins[id]
    if (findRetiredPluginInfo(id)) return { manifest, installed: !!entry, enabled: false }
    return { manifest, installed: !!entry, enabled: !!entry?.enabled }
  }

  // ==================== 启停 / 卸载 ====================

  /**
   * 启用插件。
   *
   * 不因依赖缺失而拦截：缺硬依赖时插件会被 `enabledManifests()` 隐藏，
   * 装好/启用依赖后自动出现在菜单里。
   */
  enable(id: string): { id: string; enabled: true; restartRequired: true; missing: string[] } {
    this.assertId(id)
    const retired = findRetiredPluginInfo(id)
    if (retired) {
      throw new ConflictException(
        id === 'contracts'
          ? '合同管理已并入项目管理插件，无需单独启用，请前往「基础资料 → 项目管理 → 合同明细」'
          : `插件「${id}」已被「${retired.replacedBy}」插件替代，无需单独启用`,
      )
    }
    this.assertInstalled(id)
    const state = readState()
    const manifest = readInstalledManifest(id)!
    const missing = Object.keys(manifest.dependencies ?? {}).filter(
      (dep) => !state.plugins[dep]?.enabled,
    )
    setEntry(id, { ...state.plugins[id], enabled: true, version: manifest.version })
    return { id, enabled: true, restartRequired: true, missing }
  }

  /**
   * 停用插件。
   *
   * 只停用它自己，不拦截、不牵连依赖它的插件：
   * - 依赖它的插件若真需要它的代码，会被 `enabledManifests()` 自动隐藏
   * - 只是共享数据的插件（如报表读票据表）继续正常工作
   */
  disable(id: string): { id: string; enabled: false; restartRequired: true } {
    this.assertInstalled(id)
    const state = readState()
    setEntry(id, { ...state.plugins[id], enabled: false })
    return { id, enabled: false, restartRequired: true }
  }

  async uninstall(
    id: string,
    keepData: boolean,
  ): Promise<{ id: string; keepData: boolean; restartRequired: true }> {
    // 退役插件必须在最开头拦截：严禁 DROP 业务表（如 fin_contract）、删目录或改 state.json
    const retired = findRetiredPluginInfo(id)
    if (retired) {
      throw new ConflictException(
        id === 'contracts'
          ? '合同管理已并入项目管理，旧插件包已被系统自动忽略且不影响使用，合同数据由项目管理统一维护；请勿单独卸载旧包'
          : `插件「${id}」已被「${retired.replacedBy}」替代，请通过「${retired.replacedBy}」管理相关数据`,
      )
    }
    this.assertInstalled(id)

    if (!keepData) {
      await this.dropPluginTables(id)
    }

    const dir = path.join(pluginsRootDir(), id)
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
    removeEntry(id)
    this.logger.log(`已卸载插件 ${id}（${keepData ? '保留数据' : '删除数据'}）`)
    return { id, keepData, restartRequired: true }
  }

  // ==================== 内部 ====================

  private assertId(id: string): void {
    if (!PLUGIN_ID_RE.test(id)) throw new BadRequestException('非法插件 ID')
  }

  private assertInstalled(id: string): void {
    this.assertId(id)
    if (!readState().plugins[id]) throw new NotFoundException(`插件 ${id} 未安装`)
  }

  /**
   * 卸载且删除数据：按实体元数据找到表名并 DROP。
   *
   * 防误删防线：
   * 1. 内核自有表（CORE_TABLE_NAMES）一律禁止 DROP；
   * 2. 插件入口导出非空 entities 时，只删「实体元数据表名」以及「manifest.tables ∩ 实体表名」，
   *    manifest.tables 中多声明的非本插件实体表记 warn 跳过；
   * 3. 仅当插件确实没有导出非空 entities（纯声明表迁移插件）时，才允许按 manifest.tables 删除；
   * 4. 入口读取失败时不按 manifest.tables 盲删，避免误删其它模块/内核数据表。
   */
  private async dropPluginTables(id: string): Promise<void> {
    const dir = path.join(pluginsRootDir(), id)
    const manifest = readInstalledManifest(id)
    const entityTables = new Set<string>()
    let hasExportedEntities = false
    let entryLoadFailed = false
    try {
      const relative = manifest?.contributes?.server || 'server/index.js'
      const entryPath = path.join(dir, relative)
      if (fs.existsSync(entryPath)) {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const entry = require(entryPath)
        if (Array.isArray(entry?.entities) && entry.entities.length > 0) {
          hasExportedEntities = true
          const storage = getMetadataArgsStorage()
          for (const entity of entry.entities) {
            const table = storage.tables.find((t) => t.target === entity)
            if (table?.name) entityTables.add(table.name)
          }
        }
      }
    } catch (err) {
      entryLoadFailed = true
      this.logger.warn(`读取插件 ${id} 实体失败：${(err as Error).message}`)
    }

    const tables = new Set<string>()
    if (hasExportedEntities) {
      for (const table of entityTables) tables.add(table)
      for (const declared of manifest?.tables ?? []) {
        if (entityTables.has(declared)) {
          tables.add(declared)
        } else {
          this.logger.warn(`插件 ${id} 的 manifest.tables 声明了非本插件实体的表 ${declared}，跳过删除`)
        }
      }
    } else if (entryLoadFailed) {
      this.logger.warn(`插件 ${id} 入口实体读取失败且无法确认 entities 导出，跳过 DROP 表以防误删`)
      return
    } else {
      for (const declared of manifest?.tables ?? []) tables.add(declared)
    }

    for (const table of tables) {
      if (typeof table !== 'string' || !TABLE_NAME_RE.test(table)) {
        this.logger.warn(`跳过非法表名 ${String(table)}`)
        continue
      }
      if (CORE_TABLE_NAMES.has(table)) {
        this.logger.warn(`表 ${table} 属于内核核心表，卸载插件 ${id} 时禁止删除，已跳过`)
        continue
      }
      try {
        await this.dataSource.query(`DROP TABLE IF EXISTS "${table}"`)
        this.logger.log(`已删除插件表 ${table}`)
      } catch (err) {
        this.logger.warn(`删除插件表 ${table} 失败：${(err as Error).message}`)
      }
    }
  }
}
