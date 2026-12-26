import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common'
import { Account } from '../../entities/account.entity'
import { InitialBalance } from '../../entities/initial-balance.entity'
import { VoucherEntry } from '../../entities/voucher-entry.entity'
import { Voucher } from '../../entities/voucher.entity'
import { BankAccount } from '../../entities/bank-account.entity'
import { ClassifyRule } from '../../entities/classify-rule.entity'
import { FixedExpense } from '../../entities/fixed-expense.entity'
import { CashFlow, IncomeExpense, WriteOff } from '../../entities/business.entity'
import { InjectRepository } from '@nestjs/typeorm'
import { IsNull } from 'typeorm'
import type { Repository } from 'typeorm'
import { buildTree, collectDescendantIds, sortTree } from '../../common/utils/tree.util'
import { AccountCategory, BalanceDirection, VoucherStatus } from '../../common/enums'
import { fromCents, toCents } from '../../common/utils/money.util'
import { collectAccountReferences, registerAccountReference } from './account-reference.registry'
import { CompanyScopedRepository } from '../../common/company/company.repository'
import { InjectCompanyRepo } from '../../common/company/company-repo.decorator'
import { SystemService } from '../system/system.service'
import { AuxValueService } from '../auxiliary/aux-value.service'
import type { CurrentUser } from '../../common/interfaces/jwt-payload.interface'
import type {
  CreateAccountDto,
  UpdateAccountDto,
} from './dto/account.dto'

/** 类别 → 科目编码首位（与科目种子一致：1 资产 / 2 负债 / 3 权益 / 4 成本 / 6 损益） */
const CATEGORY_CODE_HEAD: Record<string, string> = {
  [AccountCategory.ASSET]: '1',
  [AccountCategory.LIABILITY]: '2',
  [AccountCategory.EQUITY]: '3',
  [AccountCategory.COST]: '4',
  [AccountCategory.PROFIT]: '6',
}

/** 编码首位 → 类别（反向映射；未收录的首位返回 null，调用方据此报错） */
const CODE_HEAD_CATEGORY: Record<string, AccountCategory> = Object.fromEntries(
  Object.entries(CATEGORY_CODE_HEAD).map(([category, head]) => [head, category as AccountCategory]),
)

/** 按一级科目编码首位判定类别；首位未知返回 null */
function categoryFromCodeHead(code: string): AccountCategory | null {
  return CODE_HEAD_CATEGORY[String(code).charAt(0)] ?? null
}

@Injectable()
export class AccountsService {
  constructor(
    @InjectCompanyRepo(Account) private readonly accountRepo: CompanyScopedRepository<Account>,
    @InjectCompanyRepo(VoucherEntry) private readonly entryRepo: CompanyScopedRepository<VoucherEntry>,
    @InjectCompanyRepo(InitialBalance)
    private readonly initialBalanceRepo: CompanyScopedRepository<InitialBalance>,
    @InjectCompanyRepo(BankAccount) private readonly bankRepo: CompanyScopedRepository<BankAccount>,
    // 以下为内核业务表的「间接引用」：这些表存科目 id/编码而不是分录，
    // 漏检会导致删科目后单据悬空（报表/单据页取不到科目）。
    @InjectRepository(ClassifyRule) private readonly classifyRuleRepo: Repository<ClassifyRule>,
    @InjectRepository(FixedExpense) private readonly fixedExpenseRepo: Repository<FixedExpense>,
    @InjectRepository(IncomeExpense) private readonly incomeExpenseRepo: Repository<IncomeExpense>,
    @InjectRepository(CashFlow) private readonly cashFlowRepo: Repository<CashFlow>,
    @InjectRepository(WriteOff) private readonly writeOffRepo: Repository<WriteOff>,
    private readonly systemService: SystemService,
    private readonly auxValue: AuxValueService,
  ) {
    // 内核自有的引用来源；插件可通过同一注册表追加（如收支单、核销记录）
    registerAccountReference({
      id: 'core:voucher-entry',
      label: '凭证分录',
      count: (account) => this.entryRepo.count({ where: { accountId: account.id } }),
    })
    registerAccountReference({
      id: 'core:initial-balance',
      label: '期初余额',
      count: (account) => this.initialBalanceRepo.count({ where: { accountId: account.id } }),
    })
    registerAccountReference({
      id: 'core:bank-account',
      label: '资金账户',
      count: (account) => this.bankRepo.count({ where: { accountCode: account.code } }),
    })
    // 以下四项按「科目编码」或「科目 ID」引用，业务表不产生分录，属于间接引用
    registerAccountReference({
      id: 'core:classify-rule',
      label: '票据归类规则',
      count: async (account) => {
        // CB-10：优先按 targetAccountId 稳定引用统计；旧规则（target_account_id 为空）回退按编码统计
        const byId = await this.classifyRuleRepo.count({ where: { targetAccountId: account.id } })
        const byLegacyCode = await this.classifyRuleRepo.count({
          where: { targetAccountId: IsNull(), targetAccountCode: account.code },
        })
        return byId + byLegacyCode
      },
    })
    registerAccountReference({
      id: 'core:fixed-expense',
      label: '固定费用',
      count: (account) => this.fixedExpenseRepo.count({ where: { accountId: account.id } }),
    })
    registerAccountReference({
      id: 'core:income-expense',
      label: '收支单',
      count: (account) => this.incomeExpenseRepo.count({ where: { accountId: account.id } }),
    })
    registerAccountReference({
      id: 'core:cash-flow',
      label: '资金流水',
      count: async (account) => {
        const asSource = await this.cashFlowRepo.count({ where: { accountId: account.id } })
        const asTarget = await this.cashFlowRepo.count({ where: { toAccountId: account.id } })
        return asSource + asTarget
      },
    })
    registerAccountReference({
      id: 'core:write-off',
      label: '核销记录',
      count: (account) => this.writeOffRepo.count({ where: { accountId: account.id } }),
    })
  }

  // ==================== 查询 ====================

  /** 科目扁平列表（支持关键字、类别、状态过滤） */
  async findAll(params: {
    keyword?: string
    category?: string
    status?: number
    leafOnly?: boolean
  } = {}): Promise<Account[]> {
    const qb = this.accountRepo.createQueryBuilder('a')
    if (params.keyword) {
      qb.andWhere('(a.code LIKE :kw OR a.name LIKE :kw OR a.fullName LIKE :kw)', {
        kw: `%${params.keyword}%`,
      })
    }
    if (params.category) {
      qb.andWhere('a.category = :category', { category: params.category })
    }
    if (params.status !== undefined && params.status !== null) {
      qb.andWhere('a.status = :status', { status: params.status })
    }
    if (params.leafOnly) {
      qb.andWhere('a.isLeaf = :leaf', { leaf: true })
    }
    return qb.orderBy('a.code', 'ASC').getMany()
  }

  /** 科目树 */
  async findTree(params: { keyword?: string; status?: number } = {}): Promise<any[]> {
    const list = await this.findAll(params)
    const tree = buildTree(list)
    sortTree(tree)
    return tree
  }

  /** 明细科目（下拉选项用） */
  async findLeafOptions(params: { status?: number } = {}): Promise<any[]> {
    const list = await this.findAll({ ...params, leafOnly: true })
    return list.map((a) => ({
      id: a.id,
      code: a.code,
      name: a.name,
      fullName: a.fullName,
      category: a.category,
      direction: a.direction,
      auxiliaryTypes: a.auxiliaryTypes ?? [],
      isCash: a.isCash,
      isBank: a.isBank,
    }))
  }

  async findOne(id: string): Promise<Account> {
    const account = await this.accountRepo.findOne({ where: { id } })
    if (!account) throw new NotFoundException('会计科目不存在')
    return account
  }

  /** 按编码查询 */
  async findByCode(code: string): Promise<Account | null> {
    return this.accountRepo.findOne({ where: { code } })
  }

  /** 批量按 ID 查询，返回 Map */
  async getCodeNameMap(ids: string[]): Promise<Map<string, { code: string; name: string; fullName: string }>> {
    if (!ids.length) return new Map()
    const list = await this.accountRepo.createQueryBuilder('a').where('a.id IN (:...ids)', { ids }).getMany()
    return new Map(list.map((a) => [a.id, { code: a.code, name: a.name, fullName: a.fullName }]))
  }

  // ==================== 写入 ====================

  async create(dto: CreateAccountDto): Promise<Account> {
    let parent: Account | null = null
    if (dto.parentId) {
      parent = await this.accountRepo.findOne({ where: { id: dto.parentId } })
      if (!parent) throw new BadRequestException('上级科目不存在')
      if (parent.level >= 4) throw new BadRequestException('科目级次最多 4 级')
    }

    // 一级科目：类别由编码首位决定（1 资产 / 2 负债 / 3 权益 / 4 成本 / 6 损益）。
    // 编码与类别不一致时直接拒绝，避免历史「未知首位编码静默归为资产」的问题。
    const explicitCode = (dto.code ?? '').trim()
    let category: AccountCategory
    if (parent) {
      category = (dto.category ?? parent.category) as AccountCategory
      if (dto.category && dto.category !== parent.category) {
        throw new BadRequestException(
          `下级科目的类别必须与上级科目一致（上级为 ${parent.category}）`,
        )
      }
    } else {
      const headCategory = explicitCode ? categoryFromCodeHead(explicitCode) : null
      if (explicitCode && !headCategory) {
        throw new BadRequestException(
          `科目编码「${explicitCode}」首位不合法：一级科目编码必须以 1/2/3/4/6 开头（资产/负债/权益/成本/损益）`,
        )
      }
      if (dto.category && headCategory && dto.category !== headCategory) {
        throw new BadRequestException(
          `科目编码「${explicitCode}」首位与所选类别不符（编码表示 ${headCategory}，所选为 ${dto.category}）`,
        )
      }
      category = (dto.category ?? headCategory ?? AccountCategory.ASSET) as AccountCategory
    }
    const level = parent ? parent.level + 1 : 1
    const fullName = parent ? `${parent.fullName}.${dto.name}` : dto.name
    const direction = (dto.direction ??
      parent?.direction ??
      (category === AccountCategory.ASSET || category === AccountCategory.COST
        ? BalanceDirection.DEBIT
        : BalanceDirection.CREDIT)) as BalanceDirection

    // 编码未填则自动生成（档案编码统一由后端分配，前端不再收集）
    const code = explicitCode || (await this.generateCode(parent, category))
    if (!parent && !/^\d{4}$/.test(code)) {
      throw new BadRequestException('一级科目编码必须是 4 位数字')
    }
    const exists = await this.accountRepo.findOne({ where: { code } })
    if (exists) throw new ConflictException(`科目编码「${code}」已存在`)
    const auxiliaryTypes = await this.auxValue.validateAuxiliaryTypes(dto.auxiliaryTypes)

    const account = this.accountRepo.create({
      code,
      name: dto.name,
      fullName,
      category,
      level,
      direction,
      parentId: parent?.id ?? null,
      isLeaf: true,
      auxiliaryTypes: auxiliaryTypes as any,
      isCash: dto.isCash ?? false,
      isBank: dto.isBank ?? false,
      status: 1,
      sort: dto.sort ?? 0,
      remark: dto.remark ?? null,
    })

    const saved = await this.accountRepo.save(account)
    if (parent) {
      await this.accountRepo.update({ id: parent.id }, { isLeaf: false })
    }
    // AU-03：科目新增留痕（结构化 after 值）
    await this.systemService.recordChange({
      entityType: 'account',
      recordId: saved.id,
      action: '新增科目',
      module: 'account',
      method: 'POST',
      path: '/accounts',
      after: {
        code: saved.code,
        name: saved.name,
        fullName: saved.fullName,
        category: saved.category,
        direction: saved.direction,
        isCash: saved.isCash,
        isBank: saved.isBank,
      },
    })
    return saved
  }

  /**
   * 科目编码自动生成（编码由后端统一分配，前端不再收集）：
   * - 下级科目：上级编码 + 序号，如 2211.01、2211.02（取已有子科目最大序号 +1）
   * - 一级科目：按类别首位递增，如资产类取现有 1xxx 最大编码 +1
   */
  private async generateCode(parent: Account | null, category: AccountCategory): Promise<string> {
    if (parent) {
      const rows: { code: string }[] = await this.accountRepo
        .createQueryBuilder('a')
        .select('a.code', 'code')
        .where('a.parentId = :parentId', { parentId: parent.id })
        .getRawMany()
      let max = 0
      for (const row of rows) {
        const seq = parseInt(String(row.code ?? '').split('.').pop() ?? '', 10)
        if (!Number.isNaN(seq) && seq > max) max = seq
      }
      return `${parent.code}.${String(max + 1).padStart(2, '0')}`
    }

    const head = CATEGORY_CODE_HEAD[category] ?? '1'
    const rows: { code: string }[] = await this.accountRepo
      .createQueryBuilder('a')
      .select('a.code', 'code')
      .where('a.code LIKE :like', { like: `${head}%` })
      .getRawMany()
    let max = 0
    for (const row of rows) {
      const code = String(row.code ?? '')
      if (!/^\d{4}$/.test(code)) continue // 跳过下级科目（如 2211.01）
      const seq = parseInt(code, 10)
      if (seq > max) max = seq
    }
    if (max === 0) return `${head}001`
    return String(max + 1)
  }

  /**
   * 编辑科目。
   *
   * AC-01：余额方向是科目最底层的语义——它决定报表里该科目余额落在借方列还是贷方列，
   * 也决定结平判断。科目一旦有凭证分录或期初余额，改方向会让历史数据的方向解释整体翻转
   * （借方余额突然被当成贷方），报表立刻不平且无法自动修复。因此这类科目禁止改方向，
   * 只能「停用后新建科目 + 做余额转移凭证」。
   */
  async update(id: string, dto: UpdateAccountDto, operator?: CurrentUser): Promise<Account> {
    const account = await this.findOne(id)
    const beforeSnapshot = {
      code: account.code,
      name: account.name,
      fullName: account.fullName,
      direction: account.direction,
      auxiliaryTypes: account.auxiliaryTypes,
      isCash: account.isCash,
      isBank: account.isBank,
      sort: account.sort,
      remark: account.remark,
    }
    const nameChanged = dto.name !== undefined && dto.name !== account.name

    if (dto.direction !== undefined && dto.direction !== account.direction) {
      await this.assertDirectionMutable(account, dto.direction as BalanceDirection, operator)
      account.direction = dto.direction as BalanceDirection
    }
    if (dto.name !== undefined) account.name = dto.name
    if (dto.auxiliaryTypes !== undefined) {
      const nextTypes = await this.auxValue.validateAuxiliaryTypes(
        dto.auxiliaryTypes,
        (account.auxiliaryTypes ?? []) as unknown as string[],
      )
      account.auxiliaryTypes = nextTypes as any
    }
    if (dto.isCash !== undefined) account.isCash = dto.isCash
    if (dto.isBank !== undefined) account.isBank = dto.isBank
    if (dto.sort !== undefined) account.sort = dto.sort
    if (dto.remark !== undefined) account.remark = dto.remark || null

    const saved = await this.accountRepo.save(account)
    if (nameChanged) {
      await this.refreshFullNames(saved)
    }
    // AU-03：科目修改留痕前后值
    await this.systemService.recordChange({
      entityType: 'account',
      recordId: id,
      action: '修改科目',
      module: 'account',
      method: 'PUT',
      path: `/accounts/${id}`,
      userId: operator?.sub ?? null,
      username: operator?.nickname || operator?.sub || null,
      before: beforeSnapshot,
      after: {
        code: saved.code,
        name: saved.name,
        fullName: saved.fullName,
        direction: saved.direction,
        auxiliaryTypes: saved.auxiliaryTypes,
        isCash: saved.isCash,
        isBank: saved.isBank,
        sort: saved.sort,
        remark: saved.remark,
      },
    })
    return saved
  }

  /**
   * 余额方向变更闸门（AC-01）。
   *
   * 两个条件任一成立即拒绝：① 已有凭证分录；② 在 fin_initial_balance 有期初行
   * （任意年度、任意辅助核算组合）。拒绝时写一条审计，便于事后追溯谁试图改过。
   */
  private async assertDirectionMutable(
    account: Account,
    next: BalanceDirection,
    operator?: CurrentUser,
  ): Promise<void> {
    const used = await this.entryRepo.count({ where: { accountId: account.id } })
    const initialUsed = await this.initialBalanceRepo.count({ where: { accountId: account.id } })
    if (used === 0 && initialUsed === 0) return

    const reason =
      `科目「${account.fullName}」已有凭证或期初余额，余额方向不可修改；` +
      '如需调整请停用后新建科目并做余额转移凭证'

    await this.systemService.record({
      userId: operator?.sub ?? null,
      username: operator?.nickname || operator?.sub || null,
      module: 'account',
      action: '拒绝修改科目余额方向',
      method: 'PUT',
      path: `/accounts/${account.id}`,
      params: JSON.stringify({
        accountId: account.id,
        code: account.code,
        name: account.fullName,
        from: account.direction,
        to: next,
        voucherEntries: used,
        initialBalances: initialUsed,
      }),
      success: false,
      errorMsg: reason,
    })

    throw new BadRequestException(reason)
  }

  /**
   * 启用 / 禁用科目。
   *
   * 父科目禁用前必须满足「下级全部禁用 且 无余额」，否则报表会出现
   * 「有明细无合计」的孤儿行。两个条件任一不满足即拒绝，并列出待处理的下级科目。
   */
  async updateStatus(id: string, status: number): Promise<Account> {
    const account = await this.findOne(id)

    if (status === 0) {
      if (account.isLeaf) {
        const used = await this.entryRepo.count({ where: { accountId: id } })
        if (used > 0) {
          throw new BadRequestException('该科目已有凭证分录，无法禁用')
        }
        const balance = await this.accountBalanceCents(account)
        if (balance !== 0) {
          throw new BadRequestException(
            `该科目仍有余额 ${fromCents(Math.abs(balance))} 元，无法禁用；请先结平余额`,
          )
        }
      } else {
        const all = await this.accountRepo.find()
        const descendants = collectDescendantIds(all, id)
        const children = all.filter((a) => descendants.has(a.id) && a.status === 1)
        if (children.length) {
          throw new BadRequestException(
            `请先禁用下级科目：${children.map((a) => a.fullName).join('、')}`,
          )
        }
        // 父科目自身（含已禁用下级）的汇总余额必须为零，否则禁用后报表合计会丢数
        let sum = 0
        for (const child of all.filter((a) => descendants.has(a.id))) {
          sum += await this.accountBalanceCents(child)
        }
        sum += await this.accountBalanceCents(account)
        if (sum !== 0) {
          throw new BadRequestException(
            `该科目及其下级仍有余额 ${fromCents(Math.abs(sum))} 元，无法禁用；请先结平余额`,
          )
        }
      }
    }

    account.status = status
    return this.accountRepo.save(account)
  }

  /**
   * 科目的当前余额（分，按科目方向为正）。
   *
   * 口径：期初余额（所有年度累计，取最近年度）+ 已审核凭证发生额净额。
   * 用于禁用前的余额校验，不参与报表取数。
   */
  private async accountBalanceCents(account: Account): Promise<number> {
    const initials = await this.initialBalanceRepo.find({ where: { accountId: account.id } })
    let cents = 0
    for (const row of initials) {
      cents += row.direction === BalanceDirection.DEBIT ? toCents(row.amount) : -toCents(row.amount)
    }

    const raw = await this.entryRepo
      .createQueryBuilder('e')
      .select('SUM(e.debit)', 'debit')
      .addSelect('SUM(e.credit)', 'credit')
      .innerJoin(
        Voucher,
        'v',
        'v.id = e.voucherId AND v.company_id = e.company_id AND v.status = :status',
        { status: VoucherStatus.POSTED },
      )
      .where('e.accountId = :accountId', { accountId: account.id })
      .getRawOne<{ debit: number | string | null; credit: number | string | null }>()

    cents += toCents(raw?.debit ?? 0) - toCents(raw?.credit ?? 0)
    // 借方科目余额为正；贷方科目把「贷−借」作为正余额
    return account.direction === BalanceDirection.DEBIT ? cents : -cents
  }

  /**
   * 删除科目。
   *
   * AC-07：系统预置科目（is_system=1）只允许停用、不允许删除。预置科目是报表模板、
   * 结转规则、税务口径的锚点，删掉后（即使当期无引用）后续结账/出表会找不到科目，
   * 而且老账套的历史数据也无法再对应回来。这类科目要「退出使用」应走禁用。
   */
  async remove(id: string, operator?: CurrentUser): Promise<{ message: string }> {
    const account = await this.findOne(id)

    if (account.isSystem) {
      const reason = `科目「${account.fullName}」是系统预置科目，可停用不可删除；如不再使用请改为「禁用」`
      await this.systemService.record({
        userId: operator?.sub ?? null,
        username: operator?.nickname || operator?.sub || null,
        module: 'account',
        action: '拒绝删除系统预置科目',
        method: 'DELETE',
        path: `/accounts/${account.id}`,
        params: JSON.stringify({
          accountId: account.id,
          code: account.code,
          name: account.fullName,
        }),
        success: false,
        errorMsg: reason,
      })
      throw new BadRequestException(reason)
    }

    const all = await this.accountRepo.find()
    const descendants = collectDescendantIds(all, id)
    if (descendants.size > 0) {
      throw new BadRequestException('请先删除下级科目后再删除当前科目')
    }

    // 引用校验走可注册的提供者列表（内核三项 + 插件自注册项），
    // 这样新增业务表引用科目时不必再改这里，也不会漏检
    const references = await collectAccountReferences(account)
    if (references.length) {
      const detail = references
        .map((r) => (r.count < 0 ? `${r.label}（引用数未知）` : `${r.label} ${r.count} 条`))
        .join('、')
      throw new BadRequestException(`该科目仍被引用：${detail}，无法删除。可改为「禁用」`)
    }

    await this.accountRepo.delete({ id } as any)

    // 删除最后一个下级后，父科目必须恢复为末级，否则报表会出现
    // 「父科目非末级却无任何明细」的孤儿行（AC-05 的同一条约束）。
    if (account.parentId) {
      const remaining = await this.accountRepo.count({ where: { parentId: account.parentId } })
      if (remaining === 0) {
        await this.accountRepo.update({ id: account.parentId }, { isLeaf: true })
      }
    }
    // AU-03：科目删除留痕（记录删除前快照）
    await this.systemService.recordChange({
      entityType: 'account',
      recordId: id,
      action: '删除科目',
      module: 'account',
      method: 'DELETE',
      path: `/accounts/${id}`,
      userId: operator?.sub ?? null,
      username: operator?.nickname || operator?.sub || null,
      before: {
        code: account.code,
        name: account.name,
        fullName: account.fullName,
        category: account.category,
        direction: account.direction,
      },
    })
    return { message: '删除成功' }
  }

  // ==================== 内部方法 ====================

  /**
   * 科目名称变更后，级联刷新自身及所有子孙科目的 fullName
   */
  private async refreshFullNames(account: Account): Promise<void> {
    const prefix = account.parentId
      ? (await this.accountRepo.findOne({ where: { id: account.parentId } }))?.fullName
      : null
    const selfName = prefix ? `${prefix}.${account.name}` : account.name
    account.fullName = selfName
    await this.accountRepo.update({ id: account.id }, { fullName: selfName })

    const all = await this.accountRepo.find()
    const descendants = collectDescendantIds(all, account.id)
    if (!descendants.size) return

    const childList = all.filter((a) => descendants.has(a.id))
    for (const child of childList) {
      const parentFullName = child.parentId === account.id ? selfName : undefined
      const parent = parentFullName ? null : await this.accountRepo.findOne({ where: { id: child.parentId } })
      const newFullName = parentFullName
        ? `${parentFullName}.${child.name}`
        : `${parent?.fullName ?? ''}.${child.name}`
      if (newFullName !== child.fullName && newFullName !== '.') {
        await this.accountRepo.update({ id: child.id }, { fullName: newFullName })
      }
    }
  }

  /** 校验科目可用于分录（存在、启用、明细科目） */
  async assertUsable(accountId: string): Promise<Account> {
    const account = await this.accountRepo.findOne({
      where: { id: accountId, status: 1 },
    })
    if (!account) throw new BadRequestException('会计科目不存在或已禁用')
    if (!account.isLeaf) throw new BadRequestException(`科目「${account.fullName}」非明细科目，不能记账`)
    return account
  }
}
