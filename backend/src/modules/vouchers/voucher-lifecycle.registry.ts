import type { Voucher } from '../../entities/voucher.entity'

/**
 * 凭证生命周期与录入前扩展点（内核不依赖业务插件）。
 *
 * - 录入前校验钩子（合同 / 项目结束状态等）：在凭证创建、修改、审核、记账前执行，
 *   任一回调抛错即阻断本次操作（不回滚其它无关数据）。
 * - 后置联动钩子（如收款满额自动结束合同）：在审核 / 反审核 / 记账 / 取消记账 / 删除
 *   事务提交后执行，回调失败只记日志，不回滚已经完成的凭证状态变更。
 */
export type VoucherLifecycleAction = 'approved' | 'unapproved' | 'posted' | 'unposted'

export type VoucherLifecycleHook = (voucher: Voucher, action: VoucherLifecycleAction) => void | Promise<void>

export interface VoucherEntryWriteCheckItem {
  projectId?: string | null
  aux?: Record<string, string>
  accountCode?: string
  debit?: number
  credit?: number
}

export interface VoucherWriteCheckContext {
  voucherDate?: string
  contractId?: string | null
  /** 当前正在操作的凭证 ID（修改/审核/记账时传入，用于排除自身已关联票据） */
  voucherId?: string
  entries?: VoucherEntryWriteCheckItem[]
}

export type VoucherWriteCheckHook = (ctx: VoucherWriteCheckContext) => void | Promise<void>

const hooks = new Set<VoucherLifecycleHook>()
const writeCheckHooks = new Set<VoucherWriteCheckHook>()

export function registerVoucherLifecycleHook(hook: VoucherLifecycleHook): void {
  if (typeof hook === 'function') hooks.add(hook)
}

export function unregisterVoucherLifecycleHook(hook: VoucherLifecycleHook): void {
  hooks.delete(hook)
}

export function voucherLifecycleHookCount(): number {
  return hooks.size
}

/** 依次执行回调；任一回调失败记录并继续，不让业务联动错误阻断凭证生命周期 */
export async function runVoucherLifecycleHooks(
  voucher: Voucher,
  action: VoucherLifecycleAction,
  onError?: (hook: VoucherLifecycleHook, err: unknown) => void,
): Promise<void> {
  for (const hook of Array.from(hooks)) {
    try {
      await hook(voucher, action)
    } catch (err) {
      if (onError) onError(hook, err)
    }
  }
}

export function registerVoucherWriteCheck(hook: VoucherWriteCheckHook): void {
  if (typeof hook === 'function') writeCheckHooks.add(hook)
}

export function unregisterVoucherWriteCheck(hook: VoucherWriteCheckHook): void {
  writeCheckHooks.delete(hook)
}

/** 执行录入/过账前校验，任一抛错立即向上抛出阻断 */
export async function runVoucherWriteChecks(ctx: VoucherWriteCheckContext): Promise<void> {
  for (const hook of Array.from(writeCheckHooks)) {
    await hook(ctx)
  }
}
