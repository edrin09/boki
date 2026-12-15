import type { Voucher } from '../../entities/voucher.entity'

/**
 * 凭证失效前置保护扩展点。
 *
 * 内核只维护回调注册表，不依赖任何业务插件；业务插件（如 hr 工资发放占用台账）
 * 在模块初始化时注册回调，在凭证被反审核 / 作废 / 删除 / 红冲前做业务侧锁定校验。
 * 任一回调抛出异常即终止本次操作（状态校验之后、写库之前调用）。
 */
export type VoucherGuardAction = 'unapprove' | 'cancel' | 'remove' | 'reverse'

export type VoucherGuardHook = (voucher: Voucher, action: VoucherGuardAction) => void | Promise<void>

const hooks = new Set<VoucherGuardHook>()

/** 注册凭证保护回调（幂等：同一函数引用重复注册只保留一次） */
export function registerVoucherGuard(hook: VoucherGuardHook): void {
  if (typeof hook === 'function') hooks.add(hook)
}

/** 注销回调（插件卸载 / 应用销毁时清理） */
export function unregisterVoucherGuard(hook: VoucherGuardHook): void {
  hooks.delete(hook)
}

/** 当前已注册回调数量（诊断 / 测试用） */
export function voucherGuardCount(): number {
  return hooks.size
}

/** 依次执行全部回调，任一抛错立即向上抛出 */
export async function runVoucherGuards(voucher: Voucher, action: VoucherGuardAction): Promise<void> {
  for (const hook of Array.from(hooks)) {
    await hook(voucher, action)
  }
}
