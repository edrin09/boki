/**
 * 合同联动扩展点（内核，不依赖合同插件）。
 *
 * 语音记账 / 现金收款需要「项目/金额 → 合同」的查询与结束能力，但合同表与合同业务
 * 属于 contracts 插件。这里只提供注册表，由 contracts 插件在模块初始化时注册；
 * 未安装/未启用合同插件时返回 undefined，调用方降级提示而不阻断记账。
 */

export interface ContractLinkInfo {
  id: string
  code: string
  name: string
  contractAmount: number
  status: number
}

export interface ContractLinkEndOptions {
  auto?: boolean
  reason?: string
}

export interface ContractLinker {
  readonly id: string
  /** 按合同 ID 查合同摘要 */
  findById(id: string): Promise<ContractLinkInfo | null>
  /** 按项目查在履约合同：仅当项目下只有一份在履约合同时返回；多份合同时返回 null（须显式指定） */
  findByProject(projectId: string): Promise<ContractLinkInfo | null>
  /** 按项目列出全部在履约合同（按编码排序），供多合同场景显式选择 */
  listByProject?(projectId: string): Promise<ContractLinkInfo[]>
  /** 把指定合同标记为已结束（只改合同，不联动项目） */
  endContract?(
    contractId: string,
    operator?: { id: string; nickname: string },
    opts?: ContractLinkEndOptions,
  ): Promise<ContractLinkInfo | null>
  /** 恢复指定合同为在履约（不联动项目） */
  reopenContract?(contractId: string): Promise<ContractLinkInfo | null>
  /** 标记某项目下合同为已结束，返回合同摘要（只改合同，不联动项目） */
  endByProject(
    projectId: string,
    operator?: { id: string; nickname: string },
    opts?: ContractLinkEndOptions,
  ): Promise<ContractLinkInfo | null>
  /** 收款累计达到合同总额时自动结束该合同（幂等，不联动项目） */
  checkAndAutoEndByProject(projectId: string): Promise<ContractLinkInfo | null>
  /** 全量重算所有未结束合同（按合同累计收款口径，幂等） */
  refreshAutoEndAll?(): Promise<void>
  /** 校验合同是否允许继续收款（已结束则抛中文错误） */
  assertCanReceive?(contractId: string): Promise<void>
}

const linkers = new Map<string, ContractLinker>()

export function registerContractLinker(linker: ContractLinker): void {
  if (!linker || typeof linker.id !== 'string' || !linker.id.trim()) return
  if (linkers.has(linker.id)) return
  linkers.set(linker.id, linker)
}

export function unregisterContractLinker(linker: ContractLinker | string): void {
  if (typeof linker === 'string') {
    linkers.delete(linker)
    return
  }
  if (linker && linkers.get(linker.id) === linker) linkers.delete(linker.id)
}

export function findContractLinker(): ContractLinker | undefined {
  return Array.from(linkers.values())[0]
}
