import { BadRequestException, Injectable, OnModuleInit } from '@nestjs/common'
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm'
import { DataSource, EntityManager, In, Repository } from 'typeorm'
import { AuxDimension } from '../../entities/aux-dimension.entity'
import { VoucherEntryAux, InitialBalanceAux } from '../../entities/aux-value.entity'
import { Partner } from '../../entities/partner.entity'
import { Department } from '../../entities/department.entity'
import { Project } from '../../entities/project.entity'
import { Employee } from '../../entities/hr.entity'
import { requireCompanyId } from '../../common/company/company-context'
import { toCents } from '../../common/utils/money.util'
import { AuxDimensionRegistry, AuxOptionItem, AuxProvider } from './aux-dimension.registry'

export type AuxInput =
  | Record<string, any>
  | Array<{ dimensionCode?: string; code?: string; valueId?: string | null }>
  | null
  | undefined

export interface AuxRef {
  valueId: string
  valueName: string | null
}
export type AuxMap = Record<string, AuxRef>

/** 四个内核兼容字段：code -> 分录/期初实体旧列属性名 */
export const CORE_AUX_FIELDS: Record<string, string> = {
  partner: 'partnerId',
  department: 'departmentId',
  project: 'projectId',
  employee: 'employeeId',
}
export const CORE_AUX_LABELS: Record<string, string> = {
  partner: '往来单位',
  department: '部门',
  project: '项目',
  employee: '员工',
}
const CORE_EXISTS_MESSAGES: Record<string, string> = {
  partner: '往来单位不存在',
  department: '部门不存在',
  project: '项目不存在',
  employee: '员工不存在',
}
const CORE_ENTITY_TYPES: Record<string, string> = {
  partner: 'partner',
  department: 'department',
  project: 'project',
  employee: 'employee',
}

@Injectable()
export class AuxValueService implements OnModuleInit {
  constructor(
    @InjectRepository(AuxDimension) private readonly dimRepo: Repository<AuxDimension>,
    @InjectRepository(VoucherEntryAux) private readonly entryAuxRepo: Repository<VoucherEntryAux>,
    @InjectRepository(InitialBalanceAux) private readonly initialAuxRepo: Repository<InitialBalanceAux>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly registry: AuxDimensionRegistry,
  ) {}

  onModuleInit(): void {
    const defs: Array<[string, any, string]> = [
      ['partner', Partner, '往来单位'],
      ['department', Department, '部门'],
      ['project', Project, '项目'],
      ['employee', Employee, '员工'],
    ]
    for (const [code, entity, label] of defs) {
      if (this.registry.has(code)) continue
      const provider: AuxProvider = {
        code,
        entityType: CORE_ENTITY_TYPES[code],
        label,
        listOptions: async (companyId: string, keyword?: string): Promise<AuxOptionItem[]> => {
          const qb = this.dataSource
            .getRepository(entity)
            .createQueryBuilder('r')
            .select(['r.id AS id', 'r.code AS code', 'r.name AS name'])
            .where('r.companyId = :companyId', { companyId })
            .andWhere('r.status = :status', { status: 1 })
          if (keyword && keyword.trim()) {
            qb.andWhere('(r.code LIKE :kw OR r.name LIKE :kw)', { kw: `%${keyword.trim()}%` })
          }
          const rows = await qb.orderBy('r.code', 'ASC').getRawMany()
          return rows.map((r: any) => ({ id: r.id, code: r.code, name: r.name }))
        },
        findNames: async (companyId: string, ids: string[]): Promise<Map<string, string>> => {
          if (!ids.length) return new Map()
          const rows = await this.dataSource
            .getRepository(entity)
            .createQueryBuilder('r')
            .select(['r.id AS id', 'r.name AS name'])
            .where('r.companyId = :companyId', { companyId })
            .andWhere('r.id IN (:...ids)', { ids })
            .getRawMany()
          return new Map(rows.map((r: any) => [r.id, r.name]))
        },
      }
      this.registry.register(provider)
    }
  }

  private norm(value: unknown): string | null {
    if (value === null || value === undefined) return null
    const v = String(value).trim()
    return v ? v : null
  }

  private async defsMap(): Promise<Map<string, AuxDimension>> {
    const rows = await this.dimRepo.find({ order: { sort: 'ASC', code: 'ASC' } })
    return new Map(rows.map((r) => [r.code, r]))
  }

  private providerFor(def: AuxDimension): AuxProvider | undefined {
    return this.registry.get(def.code) ?? this.registry.get(def.entityType)
  }

  /** 维度定义列表（DB 注册表 + provider 注册状态） */
  async listDefinitions(): Promise<Array<AuxDimension & { registered: boolean }>> {
    const rows = await this.dimRepo.find({ order: { sort: 'ASC', code: 'ASC' } })
    return rows.map((r) => Object.assign(r, { registered: Boolean(this.providerFor(r)) }))
  }

  async getDefinition(code: string): Promise<AuxDimension | null> {
    if (!code) return null
    return this.dimRepo.findOne({ where: { code } })
  }

  /** 维度中文名（内核四维保持旧文案，其余取注册表名称） */
  async labelOf(code: string): Promise<string> {
    if (CORE_AUX_LABELS[code]) return CORE_AUX_LABELS[code]
    const def = await this.getDefinition(code)
    return def?.name ?? code
  }

  /** 科目 auxiliaryTypes 写入校验：未注册拒绝（400）；停用维度仅允许保留已有 code */
  async validateAuxiliaryTypes(codes: string[] | null | undefined, existing?: string[] | null): Promise<string[] | null> {
    if (!codes || !codes.length) return null
    const existingSet = new Set((existing ?? []).filter(Boolean))
    const defs = await this.defsMap()
    const out: string[] = []
    for (const raw of codes) {
      const code = this.norm(raw)
      if (!code) throw new BadRequestException('辅助核算维度编码不能为空')
      const def = defs.get(code)
      if (!def || !this.providerFor(def)) throw new BadRequestException(`辅助核算维度「${code}」未注册`)
      if (!def.enabled && !existingSet.has(code)) {
        throw new BadRequestException(`辅助核算维度「${def.name}」已停用，不能新增使用`)
      }
      if (!out.includes(code)) out.push(code)
    }
    return out.length ? out : null
  }

  /** 注册维度选项（未注册/停用按定义拒绝） */
  async listOptions(code: string, keyword?: string): Promise<AuxOptionItem[]> {
    const def = await this.getDefinition(code)
    if (!def) throw new BadRequestException(`辅助核算维度「${code}」未注册`)
    if (!def.enabled) throw new BadRequestException(`辅助核算维度「${def.name}」已停用`)
    const provider = this.providerFor(def)
    if (!provider) throw new BadRequestException(`辅助核算维度「${def.name}」未注册`)
    return provider.listOptions(requireCompanyId(), keyword)
  }

  /**
   * 归一化兼容旧四字段与通用 aux 结构（对象或数组），返回 code -> valueId。
   * 同一 code 在旧字段与通用结构给出不一致的非空值时拒绝。
   */
  normalizeAux(legacy: Record<string, any> | null | undefined, aux: AuxInput): Record<string, string> {
    const fromLegacy: Record<string, string> = {}
    for (const [code, field] of Object.entries(CORE_AUX_FIELDS)) {
      const v = this.norm(legacy?.[field])
      if (v) fromLegacy[code] = v
    }
    const fromAux: Record<string, string> = {}
    if (Array.isArray(aux)) {
      for (const item of aux) {
        const code = this.norm(item?.dimensionCode ?? item?.code)
        const value = this.norm(item?.valueId)
        if (code && value) fromAux[code] = value
      }
    } else if (aux && typeof aux === 'object') {
      for (const [rawCode, rawValue] of Object.entries(aux)) {
        const code = this.norm(rawCode)
        if (!code) continue
        const value =
          typeof rawValue === 'string'
            ? this.norm(rawValue)
            : this.norm((rawValue as any)?.valueId ?? (rawValue as any)?.id)
        if (value) fromAux[code] = value
      }
    }
    const merged: Record<string, string> = {}
    for (const [code, value] of Object.entries(fromLegacy)) merged[code] = value
    for (const [code, value] of Object.entries(fromAux)) {
      if (fromLegacy[code] && fromLegacy[code] !== value) {
        throw new BadRequestException(`辅助核算维度「${code}」与兼容字段不一致`)
      }
      merged[code] = value
    }
    return merged
  }

  /** 校验并解析写入值：维度必须已注册且启用，值必须存在于对应档案/提供者 */
  async resolveValues(
    values: Record<string, string>,
    opts?: { companyId?: string; allowDisabledCodes?: string[] },
  ): Promise<{ values: Record<string, string>; names: Record<string, string> }> {
    const companyId = opts?.companyId ?? requireCompanyId()
    const allowDisabled = new Set(opts?.allowDisabledCodes ?? [])
    const defs = await this.defsMap()
    const outValues: Record<string, string> = {}
    const names: Record<string, string> = {}
    for (const [rawCode, rawValue] of Object.entries(values ?? {})) {
      const code = this.norm(rawCode)
      if (!code) continue
      const value = this.norm(rawValue)
      if (!value) continue
      const def = defs.get(code)
      if (!def) throw new BadRequestException(`辅助核算维度「${code}」未注册`)
      const provider = this.providerFor(def)
      if (!provider) throw new BadRequestException(`辅助核算维度「${code}」未注册`)
      if (!def.enabled && !allowDisabled.has(code)) {
        throw new BadRequestException(`辅助核算维度「${def.name}」已停用，不能录入`)
      }
      const map = await provider.findNames(companyId, [value])
      const name = map.get(value)
      if (!name) {
        const msg = CORE_EXISTS_MESSAGES[code] ?? `${def.name}不存在`
        throw new BadRequestException(msg)
      }
      outValues[code] = value
      names[code] = name
    }
    return { values: outValues, names }
  }

  /** 兼容入口：旧四字段 + 通用 aux → 校验后的值与名称 */
  async resolveForWrite(
    legacy: Record<string, any> | null | undefined,
    aux: AuxInput,
    opts?: { companyId?: string; allowDisabledCodes?: string[] },
  ): Promise<{ values: Record<string, string>; names: Record<string, string> }> {
    const merged = this.normalizeAux(legacy, aux)
    return this.resolveValues(merged, opts)
  }

  /** 批量名称解析（供报表/归档/账簿取辅助名称） */
  async batchResolveNames(code: string, ids: string[], companyId?: string): Promise<Map<string, string>> {
    const uniq = Array.from(new Set(ids.filter(Boolean)))
    if (!uniq.length) return new Map()
    const def = await this.getDefinition(code)
    const provider = def ? this.providerFor(def) : this.registry.get(code)
    if (!provider) {
      if (def) throw new BadRequestException(`辅助核算维度「${def.name}」未注册`)
      return new Map()
    }
    return provider.findNames(companyId ?? requireCompanyId(), uniq)
  }

  private async readVertical(ids: string[], kind: 'entry' | 'initial', manager?: EntityManager): Promise<Map<string, Array<{ dimensionCode: string; valueId: string; valueName: string | null }>>> {
    const result = new Map<string, Array<{ dimensionCode: string; valueId: string; valueName: string | null }>>()
    if (!ids.length) return result
    const chunkSize = 400
    for (let i = 0; i < ids.length; i += chunkSize) {
      const chunk = ids.slice(i, i + chunkSize)
      const entryRepo = manager ? manager.getRepository(VoucherEntryAux) : this.entryAuxRepo
      const initialRepo = manager ? manager.getRepository(InitialBalanceAux) : this.initialAuxRepo
      const rows = kind === 'entry'
        ? await entryRepo.find({ where: { entryId: In(chunk) } })
        : await initialRepo.find({ where: { initialBalanceId: In(chunk) } })
      for (const r of rows) {
        const key = kind === 'entry' ? (r as VoucherEntryAux).entryId : (r as InitialBalanceAux).initialBalanceId
        const arr = result.get(key) ?? []
        arr.push({ dimensionCode: r.dimensionCode, valueId: r.valueId, valueName: r.valueName ?? null })
        result.set(key, arr)
      }
    }
    return result
  }

  private async buildReadResult<T extends Record<string, any>>(rows: T[], kind: 'entry' | 'initial', manager?: EntityManager): Promise<Array<T & { aux: AuxMap; auxNames: Record<string, string> }>> {
    const ids = rows.map((r) => String(r.id)).filter(Boolean)
    const vertical = await this.readVertical(ids, kind, manager)
    let fallbackCompanyId = ''
    try {
      fallbackCompanyId = requireCompanyId()
    } catch {
      fallbackCompanyId = ''
    }
    const rowCompany = (row: any) => this.norm(row.companyId) ?? fallbackCompanyId
    const enriched: Array<{ row: any; aux: AuxMap }> = rows.map((row: any) => {
      const aux: AuxMap = {}
      for (const [code, field] of Object.entries(CORE_AUX_FIELDS)) {
        const v = this.norm(row[field])
        if (v) {
          aux[code] = {
            valueId: v,
            valueName: code === 'employee' ? (this.norm(row.employeeName) ?? null) : null,
          }
        }
      }
      for (const v of vertical.get(String(row.id)) ?? []) {
        if (!v.valueId) continue
        aux[v.dimensionCode] = {
          valueId: v.valueId,
          valueName: v.valueName ?? aux[v.dimensionCode]?.valueName ?? null,
        }
      }
      return { row, aux }
    })

    // 批量解析名称（按公司 + 维度分组）
    const needed = new Map<string, { code: string; companyId: string; ids: Set<string> }>()
    for (const { row, aux } of enriched) {
      const companyId = rowCompany(row)
      for (const [code, ref] of Object.entries(aux)) {
        const key = `${companyId}|${code}`
        const item = needed.get(key) ?? { code, companyId, ids: new Set<string>() }
        item.ids.add(ref.valueId)
        needed.set(key, item)
      }
    }
    const resolved = new Map<string, Map<string, string>>()
    for (const [key, item] of needed) {
      const def = await this.getDefinition(item.code)
      const provider = def ? this.providerFor(def) : this.registry.get(item.code)
      if (!provider || !item.companyId) continue
      try {
        resolved.set(key, await provider.findNames(item.companyId, Array.from(item.ids)))
      } catch {
        // 档案提供者暂不可用时保留纵表/旧列快照名称，历史仍可读
      }
    }
    const out: Array<T & { aux: AuxMap; auxNames: Record<string, string> }> = []
    for (const { row, aux } of enriched) {
      const companyId = rowCompany(row)
      const names: Record<string, string> = {}
      for (const [code, ref] of Object.entries(aux)) {
        const name = resolved.get(`${companyId}|${code}`)?.get(ref.valueId)
        if (name) ref.valueName = name
        if (!ref.valueName) ref.valueName = null
        names[code] = ref.valueName ?? ref.valueId
      }
      // 镜像旧四列，保持旧调用方字段可用
      for (const [code, field] of Object.entries(CORE_AUX_FIELDS)) {
        row[field] = aux[code]?.valueId ?? null
      }
      if ('employeeName' in row || aux.employee) {
        row.employeeName = aux.employee?.valueName ?? null
      }
      row.aux = aux
      row.auxNames = names
      out.push(row as any)
    }
    return out
  }

  /** 读取凭证分录辅助核算（纵表优先，缺失回退旧四列），并镜像旧字段/解析名称 */
  async readEntries<T extends Record<string, any>>(rows: T[], opts?: { manager?: EntityManager }): Promise<Array<T & { aux: AuxMap; auxNames: Record<string, string> }>> {
    return this.buildReadResult(rows, 'entry', opts?.manager)
  }

  /** 读取期初余额辅助核算（纵表优先，缺失回退旧四列），并镜像旧字段/解析名称 */
  async readInitialBalances<T extends Record<string, any>>(rows: T[], opts?: { manager?: EntityManager }): Promise<Array<T & { aux: AuxMap; auxNames: Record<string, string> }>> {
    return this.buildReadResult(rows, 'initial', opts?.manager)
  }

  /** 全量替换凭证分录纵表（删除旧行后写入每条分录的辅助值） */
  async writeEntryAux(
    manager: EntityManager,
    companyId: string,
    voucherId: string,
    entries: Array<{ id: string; aux: Record<string, string>; auxNames?: Record<string, string> }>,
  ): Promise<void> {
    await manager.delete(VoucherEntryAux, { voucherId, companyId })
    const rows: VoucherEntryAux[] = []
    for (const entry of entries) {
      for (const [code, raw] of Object.entries(entry.aux ?? {})) {
        const valueId = this.norm(raw)
        if (!valueId) continue
        rows.push(
          manager.create(VoucherEntryAux, {
            companyId,
            entryId: entry.id,
            voucherId,
            dimensionCode: code,
            valueId,
            valueName: this.norm(entry.auxNames?.[code]) ?? null,
          }),
        )
      }
    }
    if (rows.length) await manager.save(VoucherEntryAux, rows)
  }

 async deleteEntryAux(manager: EntityManager, companyId: string, voucherId: string): Promise<void> {
   await manager.delete(VoucherEntryAux, { voucherId, companyId })
 }

  /** 按维度值查参与的分录 ID（纵表优先；旧列 union 由调用方处理） */
  async findEntryIdsByAux(dimensionCode: string, valueId: string, companyId?: string): Promise<string[]> {
    const where: any = { dimensionCode, valueId }
    if (companyId) where.companyId = companyId
    const rows = await this.entryAuxRepo.find({ where })
    return Array.from(new Set(rows.map((r) => r.entryId)))
  }

  /** 全量替换期初行纵表 */
  async writeInitialAux(
    manager: EntityManager,
    companyId: string,
    balances: Array<{ id: string; fiscalYear: number; accountId: string; aux: Record<string, string>; auxNames?: Record<string, string> }>,
  ): Promise<void> {
    const ids = balances.map((b) => b.id).filter(Boolean)
    if (ids.length) await manager.delete(InitialBalanceAux, { initialBalanceId: In(ids) })
    const rows: InitialBalanceAux[] = []
    for (const b of balances) {
      for (const [code, raw] of Object.entries(b.aux ?? {})) {
        const valueId = this.norm(raw)
        if (!valueId) continue
        rows.push(
          manager.create(InitialBalanceAux, {
            companyId,
            initialBalanceId: b.id,
            fiscalYear: b.fiscalYear,
            accountId: b.accountId,
            dimensionCode: code,
            valueId,
            valueName: this.norm(b.auxNames?.[code]) ?? null,
          }),
        )
      }
    }
    if (rows.length) await manager.save(InitialBalanceAux, rows)
  }

  async deleteInitialAux(manager: EntityManager, ids: string[]): Promise<void> {
    if (!ids.length) return
    await manager.delete(InitialBalanceAux, { initialBalanceId: In(ids) })
  }

  async deleteInitialAuxForYear(manager: EntityManager, companyId: string, fiscalYear: number): Promise<void> {
    await manager.delete(InitialBalanceAux, { companyId, fiscalYear })
  }

  private async ensureResolved<T extends Record<string, any>>(rows: T[], kind: 'entry' | 'initial'): Promise<Array<T & { aux?: AuxMap }>> {
    if (!rows.length) return rows
    if (rows.every((r: any) => r.aux && typeof r.aux === 'object')) return rows
    return kind === 'entry' ? this.readEntries(rows) : this.readInitialBalances(rows)
  }

  /** 按维度聚合借贷发生额（返回分录；单位：分）。未指定维度归入 null */
  async aggregateByDimension(
    dimensionCode: string,
    rows: Array<Record<string, any>>,
  ): Promise<Map<string | null, { auxId: string | null; auxName: string; debitCents: number; creditCents: number; netCents: number }>> {
    const list = await this.ensureResolved(rows, 'entry')
    const buckets = new Map<string | null, { auxId: string | null; auxName: string; debitCents: number; creditCents: number; netCents: number }>()
    for (const row of list) {
      const ref = (row as any).aux?.[dimensionCode] as AuxRef | undefined
      const auxId = ref?.valueId ?? null
      const b = buckets.get(auxId) ?? {
        auxId,
        auxName: ref?.valueName ?? auxId ?? '未指定',
        debitCents: 0,
        creditCents: 0,
        netCents: 0,
      }
      const debit = toCents(row.debit ?? 0)
      const credit = toCents(row.credit ?? 0)
      b.debitCents += debit
      b.creditCents += credit
      b.netCents = b.debitCents - b.creditCents
      buckets.set(auxId, b)
    }
    return buckets
  }

  /** 按期间 + 维度聚合借贷发生额（单位：分） */
  async aggregateByPeriod(
    dimensionCode: string,
    rows: Array<Record<string, any>>,
  ): Promise<Array<{ period: number; auxId: string | null; auxName: string; debitCents: number; creditCents: number; netCents: number }>> {
    const list = await this.ensureResolved(rows, 'entry')
    const buckets = new Map<string, { period: number; auxId: string | null; auxName: string; debitCents: number; creditCents: number; netCents: number }>()
    for (const row of list) {
      const period = Number(row.period ?? 0)
      const ref = (row as any).aux?.[dimensionCode] as AuxRef | undefined
      const auxId = ref?.valueId ?? null
      const key = `${period}|${auxId ?? ''}`
      const b = buckets.get(key) ?? {
        period,
        auxId,
        auxName: ref?.valueName ?? auxId ?? '未指定',
        debitCents: 0,
        creditCents: 0,
        netCents: 0,
      }
      b.debitCents += toCents(row.debit ?? 0)
      b.creditCents += toCents(row.credit ?? 0)
      b.netCents = b.debitCents - b.creditCents
      buckets.set(key, b)
    }
    return Array.from(buckets.values()).sort((a, b) => a.period - b.period || a.auxName.localeCompare(b.auxName, 'zh-CN'))
  }

  /** 按凭证 + 维度聚合借贷发生额（单位：分） */
  async aggregateByVoucher(
    dimensionCode: string,
    rows: Array<Record<string, any>>,
  ): Promise<Map<string, Map<string | null, { auxId: string | null; auxName: string; debitCents: number; creditCents: number; netCents: number }>>> {
    const list = await this.ensureResolved(rows, 'entry')
    const result = new Map<string, Map<string | null, { auxId: string | null; auxName: string; debitCents: number; creditCents: number; netCents: number }>>()
    for (const row of list) {
      const voucherId = String(row.voucherId ?? '')
      const byAux = result.get(voucherId) ?? new Map()
      const ref = (row as any).aux?.[dimensionCode] as AuxRef | undefined
      const auxId = ref?.valueId ?? null
      const b = byAux.get(auxId) ?? {
        auxId,
        auxName: ref?.valueName ?? auxId ?? '未指定',
        debitCents: 0,
        creditCents: 0,
        netCents: 0,
      }
      b.debitCents += toCents(row.debit ?? 0)
      b.creditCents += toCents(row.credit ?? 0)
      b.netCents = b.debitCents - b.creditCents
      byAux.set(auxId, b)
      result.set(voucherId, byAux)
    }
    return result
  }
}
