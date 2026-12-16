import type { Account } from '../../entities/account.entity'

/**
 * 会计科目「引用」提供者扩展点。
 *
 * 删除科目时必须确认没有任何业务对象还引用它，否则会留下悬空外键
 * （资金账户的 accountCode、收支单、核销记录、凭证模板……）。
 * 内核只维护注册表，自己注册凭证分录 / 期初余额 / 资金账户三项；
 * 插件（income-expense、cash-bank 等）在模块初始化时注册自己的引用检查。
 *
 * 任一提供者返回 > 0 即视为「被引用」，删除被拒绝并列出引用来源。
 */
export interface AccountReferenceProvider {
  /** 唯一标识（插件用 `pluginId:xxx` 避免冲突） */
  id: string
  /** 展示给用户的引用来源名称，如「凭证分录」 */
  label: string
  /** 返回该科目被引用的条数；0 表示未引用 */
  count(account: Account): Promise<number>
}

const providers = new Map<string, AccountReferenceProvider>()

/** 注册引用提供者（同 id 覆盖，便于热重载时幂等更新） */
export function registerAccountReference(provider: AccountReferenceProvider): void {
  if (provider?.id && typeof provider.count === 'function') {
    providers.set(provider.id, provider)
  }
}

/** 注销引用提供者（插件卸载时清理） */
export function unregisterAccountReference(id: string): void {
  providers.delete(id)
}

/** 当前已注册的提供者（诊断 / 测试用） */
export function listAccountReferences(): AccountReferenceProvider[] {
  return Array.from(providers.values())
}

/**
 * 收集科目的全部引用来源。
 *
 * 单个提供者抛错不应阻断删除流程的判断，但也不能静默放过——
 * 抛错按「引用数未知」处理，交由调用方决定（这里返回 -1 表示未知，调用方按拒绝处理）。
 */
export async function collectAccountReferences(
  account: Account,
): Promise<Array<{ id: string; label: string; count: number }>> {
  const result: Array<{ id: string; label: string; count: number }> = []
  for (const provider of Array.from(providers.values())) {
    let count = 0
    try {
      count = await provider.count(account)
    } catch {
      count = -1
    }
    if (count !== 0) result.push({ id: provider.id, label: provider.label, count })
  }
  return result
}