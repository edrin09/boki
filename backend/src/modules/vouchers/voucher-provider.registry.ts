import type { EntityManager } from 'typeorm'
import type { Voucher } from '../../entities/voucher.entity'

/** 凭证状态变更动作（在凭证状态变更同一事务内通知各 provider） */
export type VoucherStatusChangeAction =
  | 'approved'
  | 'unapproved'
  | 'posted'
  | 'unposted'
  | 'cancelled'
  | 'removed'
  | 'reversed'

export interface VoucherStatusChange {
  action: VoucherStatusChangeAction
  /** 变更后的凭证状态（removed 时为 'deleted'） */
  toStatus: string
  operator?: { id: string; nickname?: string | null } | null
  /**
   * removed 时是否同步删除关联的主票据台账（软删移入回收站）。
   * 用户显式删除凭证时为 true；业务模块内部清理/重建草稿（bypassPermissions）时保持 false，仅释放票据。
   */
  cascadeDeleteReceipts?: boolean
}

/** 凭证删除提交后的清理回调选项 */
export interface VoucherRemovedOptions {
  /** 是否同步删除关联的主票据台账 */
  cascadeDeleteReceipts?: boolean
  operator?: { id: string; nickname?: string | null } | null
}

/**
 * 凭证业务联动扩展点（PL-01）。
 *
 * 内核凭证模块只保留 sourceType + sourceId 弱关联，不再直接 import / 查询
 * 票据、报销、借款、工资等业务实体。数据读取、删除后清理、辅助核算历史、
 * 票据关联查询全部由归属插件在模块初始化时注册 provider 提供：
 * - voice 插件：票据来源摘要、票据关联/解除/列表、删除凭证后释放票据；
 * - hr 插件：员工辅助核算历史（借款/报销/工资）、删除凭证后回滚单据凭证引用。
 *
 * 注册规则与 voucher-guard.registry 一致：按 id 去重（重复注册同一 id 只保留先注册者），
 * 缺失 provider 时内核返回空结果或明确业务错误，不抛 500。
 */

export interface VoucherSourceReceiptSummary {
  id: string
  fileName: string
  mimeType: string
  receiptType: string
  receiptTypeName: string
}

export interface VoucherEvidenceReceipt {
  id: string
  fileName: string
  receiptType: string
  receiptTypeName: string
  mimeType: string
  linked: boolean
  occupied: boolean
}

export interface VoucherReceiptLink {
  receiptId: string
  relationType: string
  createdAt: Date
  fileName: string | null
  receiptType: string | null
  receiptTypeName: string | null
  mimeType: string | null
}

export interface VoucherAuxHistoryFragment {
  loans?: unknown[]
  claims?: unknown[]
  payrolls?: unknown[]
  [key: string]: unknown
}

export interface VoucherProvider {
  readonly id: string
  /** 按凭证 ID 批量取来源票据摘要（每张凭证取一张） */
  sourceReceiptsByVoucher?(voucherIds: string[]): Promise<Map<string, VoucherSourceReceiptSummary>>
  /** 凭证软删除后释放票据 / 回滚业务单据上的凭证引用 */
  afterVoucherRemoved?(voucher: Voucher, options?: VoucherRemovedOptions): Promise<void>
  /** 辅助核算历史片段（kind=employee 时由 hr 提供 loans/claims/payrolls） */
  auxHistory?(kind: string, auxId: string): Promise<VoucherAuxHistoryFragment | null | undefined>
  /** 凭证证据候选：可选关联票据列表（含 linked/occupied 标记） */
  evidenceReceipts?(voucher: Voucher, linkedReceiptIds: Set<string>): Promise<VoucherEvidenceReceipt[]>
  /** 关联已有票据（校验票据存在与重复关联） */
  attachReceipt?(voucher: Voucher, receiptId: string, relationType?: string): Promise<void>
  /** 解除票据关联（校验关联存在） */
  detachReceipt?(voucher: Voucher, receiptId: string): Promise<void>
  /** 查询凭证已关联票据（含票据元数据） */
  listReceiptLinks?(voucher: Voucher): Promise<VoucherReceiptLink[]>
  /**
   * 凭证状态变更事务内联动（如票据状态与确认人同步）。
   * 必须使用传入的 manager 读写数据库；抛错会回滚整个凭证状态变更事务。
   */
  onVoucherStatusChanged?(voucher: Voucher, change: VoucherStatusChange, manager: EntityManager): Promise<void>
}

const providers = new Map<string, VoucherProvider>()

type ProviderMethod =
  | 'sourceReceiptsByVoucher'
  | 'afterVoucherRemoved'
  | 'auxHistory'
  | 'evidenceReceipts'
  | 'attachReceipt'
  | 'detachReceipt'
  | 'listReceiptLinks'
  | 'onVoucherStatusChanged'

/** 注册 provider（同一 id 重复注册只保留先注册的实例） */
export function registerVoucherProvider(provider: VoucherProvider): void {
  if (!provider || typeof provider.id !== 'string' || !provider.id.trim()) return
  if (providers.has(provider.id)) return
  providers.set(provider.id, provider)
}

/** 注销 provider（仅当注册的仍是同一实例时才移除，避免误删重新注册的实例） */
export function unregisterVoucherProvider(provider: VoucherProvider | string): void {
  if (typeof provider === 'string') {
    providers.delete(provider)
    return
  }
  if (!provider) return
  if (providers.get(provider.id) === provider) providers.delete(provider.id)
}

/** 当前已注册 provider 数量（诊断 / 测试用） */
export function voucherProviderCount(): number {
  return providers.size
}

/** 取首个实现指定动作的 provider（票据等单向能力由归属插件独占提供） */
export function findVoucherProvider(method: ProviderMethod): VoucherProvider | undefined {
  for (const provider of Array.from(providers.values())) {
    if (typeof provider[method] === 'function') return provider
  }
  return undefined
}

/** 批量聚合来源票据摘要（先注册者优先，缺失 provider 时返回空 Map） */
export async function collectSourceReceipts(voucherIds: string[]): Promise<Map<string, VoucherSourceReceiptSummary>> {
  const result = new Map<string, VoucherSourceReceiptSummary>()
  if (!voucherIds.length) return result
  const wanted = new Set(voucherIds)
  for (const provider of Array.from(providers.values())) {
    if (!provider.sourceReceiptsByVoucher) continue
    const part = await provider.sourceReceiptsByVoucher(voucherIds)
    if (!part) continue
    for (const [voucherId, summary] of part) {
      if (!wanted.has(voucherId) || !summary || result.has(voucherId)) continue
      result.set(voucherId, summary)
    }
  }
  return result
}

/** 凭证删除后依次执行各 provider 的清理回调（顺序与注册顺序一致） */
export async function runAfterVoucherRemoved(voucher: Voucher, options?: VoucherRemovedOptions): Promise<void> {
  for (const provider of Array.from(providers.values())) {
    if (provider.afterVoucherRemoved) await provider.afterVoucherRemoved(voucher, options)
  }
}

/**
 * 凭证状态变更事务内依次执行各 provider 的联动回调。
 * 不捕获异常：联动失败必须回滚凭证状态变更，避免出现「凭证已入账但票据未确认」等不一致。
 */
export async function runVoucherStatusChangedInTx(
  voucher: Voucher,
  change: VoucherStatusChange,
  manager: EntityManager,
): Promise<void> {
  for (const provider of Array.from(providers.values())) {
    if (typeof provider.onVoucherStatusChanged === 'function') {
      await provider.onVoucherStatusChanged(voucher, change, manager)
    }
  }
}

/** 聚合辅助核算历史片段：数组字段按注册顺序拼接，其他字段先到先得 */
export async function collectAuxHistory(kind: string, auxId: string): Promise<VoucherAuxHistoryFragment> {
  const merged: VoucherAuxHistoryFragment = {}
  for (const provider of Array.from(providers.values())) {
    if (!provider.auxHistory) continue
    const part = await provider.auxHistory(kind, auxId)
    if (!part) continue
    for (const [key, value] of Object.entries(part)) {
      if (value === undefined || value === null) continue
      const current = merged[key]
      if (Array.isArray(value) && Array.isArray(current)) current.push(...value)
      else if (!(key in merged)) merged[key] = value
    }
  }
  return merged
}

/** 聚合证据候选票据（缺失 provider 时返回空数组） */
export async function collectEvidenceReceipts(voucher: Voucher, linkedReceiptIds: Set<string>): Promise<VoucherEvidenceReceipt[]> {
  const result: VoucherEvidenceReceipt[] = []
  for (const provider of Array.from(providers.values())) {
    if (!provider.evidenceReceipts) continue
    const part = await provider.evidenceReceipts(voucher, linkedReceiptIds)
    if (Array.isArray(part)) result.push(...part)
  }
  return result
}
