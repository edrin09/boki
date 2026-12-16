import { AccountCategory, BalanceDirection } from '../../common/enums'
import { toCents } from '../../common/utils/money.util'

/** 六个金额槽位，单位：分 */
export interface AmountSet {
  openDebit: number
  openCredit: number
  periodDebit: number
  periodCredit: number
  closeDebit: number
  closeCredit: number
}

export const emptyAmount = (): AmountSet => ({
  openDebit: 0,
  openCredit: 0,
  periodDebit: 0,
  periodCredit: 0,
  closeDebit: 0,
  closeCredit: 0,
})

/** 反方向 */
export function oppositeDirection(direction: BalanceDirection): BalanceDirection {
  return direction === BalanceDirection.DEBIT ? BalanceDirection.CREDIT : BalanceDirection.DEBIT
}

/**
 * 余额列拆分：按「借 − 贷」净额落到借/贷列，与科目方向无关。
 * 贷方科目贷方余额 → credit 列；借方科目红字余额 → credit 列。
 */
export function splitBalanceColumns(openDebit: number, openCredit: number): { debit: number; credit: number } {
  const net = openDebit - openCredit
  return net >= 0 ? { debit: net, credit: 0 } : { debit: 0, credit: -net }
}

/** 科目自身方向口径下的净余额（正数 = 正常方向余额，负数 = 反方向/红字） */
export function normalSideNet(
  direction: BalanceDirection,
  openDebit: number,
  openCredit: number,
): number {
  return direction === BalanceDirection.DEBIT ? openDebit - openCredit : openCredit - openDebit
}

/** 逐笔累加运行余额（科目自身方向口径） */
export function applyEntryToRunning(
  direction: BalanceDirection,
  running: number,
  debitCents: number,
  creditCents: number,
): number {
  return direction === BalanceDirection.DEBIT
    ? running + debitCents - creditCents
    : running + creditCents - debitCents
}

/** 运行余额 → { amount, direction }：正数为科目正常方向，负数为反方向 */
export function describeRunning(
  direction: BalanceDirection,
  running: number,
): { amount: number; direction: BalanceDirection } {
  return running >= 0
    ? { amount: running, direction }
    : { amount: -running, direction: oppositeDirection(direction) }
}

/** 运行余额的入参分录，金额单位：分（与 AmountSet 一致） */
export interface RunningEntry {
  debitCents: number
  creditCents: number
}

/**
 * 公共运行余额计算：期初 + 逐笔发生 → 期初/逐行/期末的方向与金额（单位：分）。
 * 总账与明细账共用，保证同一科目在两处方向口径一致。
 */
export function computeRunningBalance(
  account: { direction: BalanceDirection },
  openDebit: number,
  openCredit: number,
  entries: RunningEntry[] = [],
): {
  opening: { amount: number; direction: BalanceDirection }
  steps: Array<{ amount: number; direction: BalanceDirection; running: number }>
  closing: { amount: number; direction: BalanceDirection }
} {
  const start = normalSideNet(account.direction, openDebit, openCredit)
  let running = start
  const steps = entries.map((e) => {
    running = applyEntryToRunning(account.direction, running, e.debitCents, e.creditCents)
    return { ...describeRunning(account.direction, running), running }
  })
  return {
    opening: describeRunning(account.direction, start),
    steps,
    closing: describeRunning(account.direction, running),
  }
}

export interface BalanceAccount {
  id: string
  parentId: string | null
  direction: BalanceDirection
}

export interface BalanceInitialRow {
  accountId: string
  direction: string
  amount: number | string
}

export interface BalanceEntryRow {
  accountId: string
  debit: number | string
  credit: number | string
  period: number
}

/**
 * 纯函数：把期初余额 + 凭证分录聚合为「科目 + 全部祖先」的六槽金额集合。
 * 期初 = 会计年度期初余额 + [年初, startPeriod) 的发生额；本期 = [startPeriod, endPeriod]。
 */
export function aggregateBalances(
  accounts: BalanceAccount[],
  initialRows: BalanceInitialRow[],
  entries: BalanceEntryRow[],
  startPeriod: number,
): Map<string, AmountSet> {
  const balances = new Map<string, AmountSet>()
  const parentMap = new Map<string, string | null>()
  for (const a of accounts) {
    balances.set(a.id, emptyAmount())
    parentMap.set(a.id, a.parentId)
  }

  const addTo = (accountId: string, field: keyof AmountSet, cents: number): void => {
    let cursor: string | null = accountId
    const guard = new Set<string>()
    while (cursor && !guard.has(cursor)) {
      guard.add(cursor)
      const target = balances.get(cursor)
      if (target) target[field] += cents
      cursor = parentMap.get(cursor) ?? null
    }
  }

  for (const row of initialRows) {
    const field: keyof AmountSet =
      row.direction === BalanceDirection.DEBIT ? 'openDebit' : 'openCredit'
    addTo(row.accountId, field, toCents(row.amount))
  }

  for (const e of entries) {
    const d = toCents(e.debit)
    const c = toCents(e.credit)
    if (e.period < startPeriod) {
      if (d > 0) addTo(e.accountId, 'openDebit', d)
      if (c > 0) addTo(e.accountId, 'openCredit', c)
    } else {
      addTo(e.accountId, 'periodDebit', d)
      addTo(e.accountId, 'periodCredit', c)
    }
  }

  for (const a of accounts) {
    const set = balances.get(a.id)!
    const closeNet = set.openDebit - set.openCredit + set.periodDebit - set.periodCredit
    const columns = splitBalanceColumns(closeNet, 0)
    set.closeDebit = columns.debit
    set.closeCredit = columns.credit
  }

  return balances
}

export interface PeriodAmountRow {
  accountId: string
  debit: number | string
  credit: number | string
}

/** 纯函数：把分录聚合为「科目 + 全部祖先」的借/贷发生额（单位：分） */
export function aggregatePeriodAmounts(
  accounts: Array<{ id: string; parentId: string | null }>,
  entries: PeriodAmountRow[],
): Map<string, { debit: number; credit: number }> {
  const parentMap = new Map(accounts.map((a) => [a.id, a.parentId]))
  const known = new Set(accounts.map((a) => a.id))
  const result = new Map<string, { debit: number; credit: number }>()

  for (const e of entries) {
    if (!known.has(e.accountId)) continue
    const d = toCents(e.debit)
    const c = toCents(e.credit)
    let cursor: string | null = e.accountId
    const guard = new Set<string>()
    while (cursor && !guard.has(cursor)) {
      guard.add(cursor)
      if (!result.has(cursor)) result.set(cursor, { debit: 0, credit: 0 })
      const target = result.get(cursor)!
      target.debit += d
      target.credit += c
      cursor = parentMap.get(cursor) ?? null
    }
  }
  return result
}

/**
 * 纯函数：从六槽余额集合中裁出「本期发生额」（单位：分）。
 * 供 getPeriodAmounts 等旧报表入口复用 getBalances 的同一口径，避免二次取数漂移。
 */
export function toPeriodAmounts(
  balances: Map<string, AmountSet>,
): Map<string, { debit: number; credit: number }> {
  const result = new Map<string, { debit: number; credit: number }>()
  for (const [accountId, set] of balances) {
    if (set.periodDebit === 0 && set.periodCredit === 0) continue
    result.set(accountId, { debit: set.periodDebit, credit: set.periodCredit })
  }
  return result
}

/** 纯函数：按类别汇总一级科目期末余额（单位：分，按科目正常方向取正） */
export function categoryTotalsFromBalances(
  balances: Map<string, AmountSet>,
  accounts: Array<{ id: string; level: number; category: AccountCategory; direction: BalanceDirection }>,
): Record<AccountCategory, number> {
  const result: Record<string, number> = {}
  for (const a of accounts) {
    if (a.level !== 1) continue
    const set = balances.get(a.id)
    if (!set) continue
    const amount =
      a.direction === BalanceDirection.DEBIT
        ? set.closeDebit - set.closeCredit
        : set.closeCredit - set.closeDebit
    result[a.category] = (result[a.category] ?? 0) + amount
  }
  return result as Record<AccountCategory, number>
}

/**
 * 纯函数：按类别汇总一级科目期末余额（单位：分，统一会计符号口径）。
 * 资产、成本类按「借 − 贷」取正，负债、权益、损益类按「贷 − 借」取正，
 * 于是「资产 + 成本 − 负债 − 权益 − 损益 = 0」即会计恒等式，可直接用于试算平衡校验。
 * 注意：与 categoryTotalsFromBalances 的差别在损益类——那里按科目自身方向取正（费用为正），
 * 这里按贷方为正（收入为正、费用为负），恒等式必须用后者。
 */
export function signedCategoryTotalsFromBalances(
  balances: Map<string, AmountSet>,
  accounts: Array<{ id: string; level: number; category: AccountCategory; direction: BalanceDirection }>,
): Record<AccountCategory, number> {
  const result: Record<string, number> = {}
  for (const a of accounts) {
    if (a.level !== 1) continue
    const set = balances.get(a.id)
    if (!set) continue
    const debitSide =
      a.category === AccountCategory.ASSET || a.category === AccountCategory.COST
    const amount = debitSide
      ? set.closeDebit - set.closeCredit
      : set.closeCredit - set.closeDebit
    result[a.category] = (result[a.category] ?? 0) + amount
  }
  return result as Record<AccountCategory, number>
}
