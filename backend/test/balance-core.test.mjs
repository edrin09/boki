import assert from 'node:assert/strict'
import test from 'node:test'

import {
  aggregateBalances,
  aggregatePeriodAmounts,
  computeRunningBalance,
  describeRunning,
  signedCategoryTotalsFromBalances,
  splitBalanceColumns,
  toPeriodAmounts,
} from '../dist/modules/books/balance-core.js'

const DEBIT = 'debit'
const CREDIT = 'credit'

test('BK-02 借方科目：期初 + 逐笔累加，余额落借方', () => {
  const r = computeRunningBalance(
    { direction: DEBIT },
    10000,
    0,
    [
      { debitCents: 5000, creditCents: 0 },
      { debitCents: 0, creditCents: 3000 },
    ],
  )
  assert.deepEqual(r.opening, { amount: 10000, direction: DEBIT })
  assert.deepEqual(r.steps.map((s) => s.amount), [15000, 12000])
  assert.deepEqual(r.steps.map((s) => s.direction), [DEBIT, DEBIT])
  assert.deepEqual(r.closing, { amount: 12000, direction: DEBIT })
})

test('BK-02 贷方科目：贷增借减，余额方向为贷', () => {
  const r = computeRunningBalance(
    { direction: CREDIT },
    0,
    8000,
    [
      { debitCents: 0, creditCents: 2000 },
      { debitCents: 5000, creditCents: 0 },
    ],
  )
  assert.deepEqual(r.opening, { amount: 8000, direction: CREDIT })
  assert.deepEqual(r.steps.map((s) => s.amount), [10000, 5000])
  assert.deepEqual(r.steps.map((s) => s.direction), [CREDIT, CREDIT])
  assert.deepEqual(r.closing, { amount: 5000, direction: CREDIT })
})

test('BK-02 红字双向：余额穿越零轴后方向翻转', () => {
  // 借方科目先红字冲销到负数（贷方余额），再回到借方
  const r = computeRunningBalance(
    { direction: DEBIT },
    1000,
    0,
    [
      { debitCents: 0, creditCents: 3000 },
      { debitCents: 5000, creditCents: 0 },
    ],
  )
  assert.deepEqual(r.steps[0], { amount: 2000, direction: CREDIT, running: -2000 })
  assert.deepEqual(r.steps[1], { amount: 3000, direction: DEBIT, running: 3000 })
  assert.deepEqual(r.closing, { amount: 3000, direction: DEBIT })
})

test('BK-02 期初为红字（反方向）时方向标签正确', () => {
  const r = computeRunningBalance({ direction: CREDIT }, 4000, 0, [])
  assert.deepEqual(r.opening, { amount: 4000, direction: DEBIT })
  assert.deepEqual(r.closing, { amount: 4000, direction: DEBIT })
})

test('BK-02 describeRunning / splitBalanceColumns 口径一致', () => {
  assert.deepEqual(describeRunning(DEBIT, 0), { amount: 0, direction: DEBIT })
  assert.deepEqual(describeRunning(DEBIT, -1), { amount: 1, direction: CREDIT })
  assert.deepEqual(splitBalanceColumns(500, 0), { debit: 500, credit: 0 })
  assert.deepEqual(splitBalanceColumns(0, 500), { debit: 0, credit: 500 })
  assert.deepEqual(splitBalanceColumns(300, 800), { debit: 0, credit: 500 })
})

test('BK-09 aggregateBalances：期初 + 期初前发生额并入期初，本期单独统计', () => {
  const accounts = [
    { id: 'p', parentId: null, direction: DEBIT },
    { id: 'c', parentId: 'p', direction: DEBIT },
  ]
  const balances = aggregateBalances(
    accounts,
    [{ accountId: 'c', direction: DEBIT, amount: 100 }],
    [
      { accountId: 'c', debit: 50, credit: 0, period: 202512 },
      { accountId: 'c', debit: 0, credit: 20, period: 202601 },
    ],
    202601,
  )
  const leaf = balances.get('c')
  const parent = balances.get('p')
  // 期初 = 年度期初 100 + 期初前(202512) 借 50
  assert.equal(leaf.openDebit, 15000)
  assert.equal(leaf.periodDebit, 0)
  assert.equal(leaf.periodCredit, 2000)
  assert.equal(leaf.closeDebit, 13000)
  assert.equal(leaf.closeCredit, 0)
  // 父科目汇总全部下级
  assert.equal(parent.openDebit, 15000)
  assert.equal(parent.closeDebit, 13000)
})

test('BK-09 aggregateBalances：贷方余额落贷方列，与科目方向无关', () => {
  const balances = aggregateBalances(
    [{ id: 'a', parentId: null, direction: CREDIT }],
    [],
    [{ accountId: 'a', debit: 700, credit: 0, period: 202601 }],
    202601,
  )
  const set = balances.get('a')
  // 借方发生额使贷方科目出现借方余额（反方向），必须落借方列
  assert.equal(set.closeDebit, 70000)
  assert.equal(set.closeCredit, 0)
})

test('BK-09 aggregatePeriodAmounts：发生额向祖先汇总', () => {
  const result = aggregatePeriodAmounts(
    [
      { id: 'p', parentId: null },
      { id: 'c', parentId: 'p' },
    ],
    [
      { accountId: 'c', debit: 10, credit: 0 },
      { accountId: 'c', debit: 0, credit: 4 },
    ],
  )
  assert.deepEqual(result.get('c'), { debit: 1000, credit: 400 })
  assert.deepEqual(result.get('p'), { debit: 1000, credit: 400 })
})

test('BK-08 signedCategoryTotals：资产+成本 = 负债+权益+损益', () => {
  const accounts = [
    { id: 'a', level: 1, category: 'asset', direction: DEBIT },
    { id: 'l', level: 1, category: 'liability', direction: CREDIT },
    { id: 'e', level: 1, category: 'equity', direction: CREDIT },
    { id: 'c', level: 1, category: 'cost', direction: DEBIT },
    { id: 'r', level: 1, category: 'profit', direction: CREDIT },
    { id: 'x', level: 1, category: 'profit', direction: DEBIT },
  ]
  const make = (closeDebit, closeCredit) => ({
    openDebit: 0,
    openCredit: 0,
    periodDebit: closeDebit,
    periodCredit: closeCredit,
    closeDebit,
    closeCredit,
  })
  const balances = new Map([
    ['a', make(100000, 0)],
    ['l', make(0, 40000)],
    ['e', make(0, 30000)],
    ['c', make(5000, 0)],
    ['r', make(0, 60000)],
    ['x', make(25000, 0)],
  ])
  const t = signedCategoryTotalsFromBalances(balances, accounts)
  // 损益净额 = 收入 600 - 费用 250 = 350
  assert.equal(t.profit, 35000)
  assert.equal(t.asset + t.cost - t.liability - t.equity - t.profit, 0)
})

test('BK-09 toPeriodAmounts：与 aggregatePeriodAmounts 口径完全一致（收敛取数入口不漂移）', () => {
  const accounts = [
    { id: 'p', parentId: null, direction: DEBIT },
    { id: 'c', parentId: 'p', direction: DEBIT },
    { id: 'z', parentId: null, direction: DEBIT },
  ]
  const entries = [
    { accountId: 'c', debit: 50, credit: 0, period: 202601 },
    { accountId: 'c', debit: 0, credit: 20, period: 202601 },
    { accountId: 'c', debit: 9, credit: 0, period: 202512 },
  ]
  // 旧路径：直接聚合分录
  const legacy = aggregatePeriodAmounts(
    accounts,
    entries.filter((e) => e.period === 202601).map((e) => ({ accountId: e.accountId, debit: e.debit, credit: e.credit })),
  )
  // 新路径：先算六槽余额，再裁出本期发生额
  const balances = aggregateBalances(
    accounts,
    [],
    entries,
    202601,
  )
  const converged = toPeriodAmounts(balances)
  // 期初前的 202512 那笔并入期初，不进入本期发生额
  assert.deepEqual(converged.get('c'), { debit: 5000, credit: 2000 })
  assert.deepEqual(converged.get('p'), { debit: 5000, credit: 2000 })
  // 无发生额的科目不应出现在结果里
  assert.equal(converged.has('z'), false)
  // 两条路径逐科目相等
  assert.deepEqual([...converged.entries()].sort(), [...legacy.entries()].sort())
})
