import { Injectable, Logger, OnModuleInit } from '@nestjs/common'
import { InjectRepository } from '@nestjs/typeorm'
import { Repository } from 'typeorm'
import { AccountsService } from '../accounts/accounts.service'
import { ApprovalService } from '../approval/approval.service'
import { AuxValueService } from '../auxiliary/aux-value.service'
import { BooksService } from '../books/books.service'
import { ClosingService } from '../closing/closing.service'
import { InitialBalanceService } from '../initial-balance/initial-balance.service'
import { PartnersService } from '../partners/partners.service'
import { PeriodService } from '../period/period.service'
import { AnalysisService } from '../reports/analysis.service'
import { ReportsService } from '../reports/reports.service'
import { SystemService } from '../system/system.service'
import { TaxService } from '../tax/tax.service'
import { Permission } from '../../entities/permission.entity'
import type { McpTool, McpToolContext } from '../mcp/mcp-tool'
import { McpToolRegistry } from '../mcp/mcp-tool.registry'
import type { McpToolResult } from '../mcp/mcp.types'

/** 单次返回行数上限：与内核只读工具保持同一口径 */
const MAX_ROWS = 100

/**
 * 内核业务域的只读工具：账簿汇总、报表、税务、期间、期末、期初、审批、档案。
 *
 * 与 CoreMcpTools 一样只有读方法；任何写操作走 AI 动作的 confirm 落点。
 * 语音助手 / 外部 MCP 客户端按注册表元数据自动发现，内核不认识具体调用方。
 */
@Injectable()
export class CoreBusinessMcpTools implements OnModuleInit {
  private readonly logger = new Logger('CoreBusinessMcpTools')

  constructor(
    private readonly registry: McpToolRegistry,
    private readonly books: BooksService,
    private readonly reports: ReportsService,
    private readonly analysis: AnalysisService,
    private readonly tax: TaxService,
    private readonly periods: PeriodService,
    private readonly closing: ClosingService,
    private readonly initialBalances: InitialBalanceService,
    private readonly approval: ApprovalService,
    private readonly accounts: AccountsService,
    private readonly partners: PartnersService,
    private readonly auxValues: AuxValueService,
    private readonly system: SystemService,
    @InjectRepository(Permission) private readonly permissionRepo: Repository<Permission>,
  ) {}

  onModuleInit(): void {
    this.registry.registerAll([
      this.accountSummary(),
      this.voucherSummary(),
      this.auxBalance(),
      this.subLedger(),
      this.yearBeginCompare(),
      this.balanceSheet(),
      this.profitLoss(),
      this.cashFlow(),
      this.vatReturn(),
      this.taxConfig(),
      this.periodList(),
      this.periodStatus(),
      this.closingPreview(),
      this.initialBalanceList(),
      this.initialBalanceCheck(),
      this.approvalRules(),
      this.approvalRecords(),
      this.auxDimensions(),
      this.systemCompany(),
      this.systemDashboard(),
      this.menuList(),
      this.partnerSearch(),
    ])
    this.logger.log(`内核业务只读工具注册完成，共 ${this.registry.size} 个`)
  }

  // ==================== 账簿汇总 ====================

  private accountSummary(): McpTool {
    return {
      readOnly: true,
      name: 'books.account_summary',
      title: '科目发生额汇总',
      description: '按期间汇总每个科目的借贷发生额与凭证张数（科目汇总表）。只读。',
      permission: 'books:trial-balance',
      aliases: ['科目汇总表', '发生额汇总', '科目发生额', '科目汇总', '本期发生额', '汇总表'],
      inputSchema: {
        type: 'object',
        properties: {
          period: { type: 'integer', description: '期间 YYYYMM' },
          startPeriod: { type: 'integer', description: '起始期间 YYYYMM' },
          endPeriod: { type: 'integer', description: '结束期间 YYYYMM' },
          includeUnapproved: { type: 'boolean', description: '是否包含未审核凭证，默认 false' },
        },
        additionalProperties: false,
      },
      call: async (args) => {
        const p = periodRange(args)
        const data = await this.books.accountSummary({
          ...p,
          ...(args.includeUnapproved === true ? { includeUnapproved: true } : {}),
        })
        const rows = (data?.rows ?? []).slice(0, MAX_ROWS)
        return ok(`科目汇总 ${data?.startPeriod}-${data?.endPeriod}，${rows.length} 个科目`, {
          ...data,
          rows,
        })
      },
    }
  }

  private voucherSummary(): McpTool {
    return {
      readOnly: true,
      name: 'books.voucher_summary',
      title: '凭证汇总表',
      description: '按凭证字/状态汇总期间的凭证张数与借贷金额。只读。',
      permission: 'books:trial-balance',
      aliases: ['凭证汇总', '凭证汇总表', '凭证统计', '本月多少张凭证'],
      inputSchema: {
        type: 'object',
        properties: {
          period: { type: 'integer', description: '期间 YYYYMM' },
          startPeriod: { type: 'integer', description: '起始期间 YYYYMM' },
          endPeriod: { type: 'integer', description: '结束期间 YYYYMM' },
          includeUnapproved: { type: 'boolean', description: '是否包含未审核凭证，默认 false' },
        },
        additionalProperties: false,
      },
      call: async (args) => {
        const p = periodRange(args)
        const data = await this.books.voucherSummary({
          ...p,
          ...(args.includeUnapproved === true ? { includeUnapproved: true } : {}),
        })
        return ok(`凭证汇总 ${(data as any)?.startPeriod ?? p.startPeriod ?? ''}-${(data as any)?.endPeriod ?? p.endPeriod ?? ''}`, data)
      },
    }
  }

  private auxBalance(): McpTool {
    return {
      readOnly: true,
      name: 'books.aux_balance',
      title: '辅助核算余额表',
      description: '按辅助核算维度（partner往来单位/department部门/project项目/employee员工等）汇总期初、发生额、期末余额。只读。',
      permission: 'books:balance',
      aliases: ['辅助核算余额', '辅助余额', '往来余额', '部门余额', '项目余额', '客户余额', '供应商余额'],
      inputSchema: {
        type: 'object',
        properties: {
          dimension: { type: 'string', description: '辅助核算维度编码：partner / department / project / employee' },
          period: { type: 'integer', description: '期间 YYYYMM' },
          startPeriod: { type: 'integer', description: '起始期间 YYYYMM' },
          endPeriod: { type: 'integer', description: '结束期间 YYYYMM' },
          accountIds: { type: 'array', items: { type: 'string' }, description: '限定科目 ID 列表' },
          includeUnapproved: { type: 'boolean', description: '是否包含未审核凭证，默认 false' },
        },
        required: ['dimension'],
        additionalProperties: false,
      },
      call: async (args) => {
        const dimension = str(args.dimension) || 'partner'
        const p = periodRange(args)
        const data = await this.books.auxBalance({
          dimension,
          ...p,
          ...(Array.isArray(args.accountIds) ? { accountIds: args.accountIds.map((v) => str(v)).filter(Boolean) } : {}),
          ...(args.includeUnapproved === true ? { includeUnapproved: true } : {}),
        })
        const rows = (data?.rows ?? []).slice(0, MAX_ROWS)
        return ok(`${dimension} 辅助核算余额 ${data?.period?.startPeriod ?? p.startPeriod ?? ''}-${data?.period?.endPeriod ?? p.endPeriod ?? ''}，${rows.length} 项`, {
          ...data,
          rows,
        })
      },
    }
  }

  private subLedger(): McpTool {
    return {
      readOnly: true,
      name: 'books.sub_ledger',
      title: '查询辅助核算明细账',
      description: '按辅助核算维度与科目查询往来/部门/项目明细账（按辅助对象分组）。只读。',
      permission: 'books:sub-ledger',
      aliases: ['辅助明细账', '往来明细账', '客户明细账', '供应商明细账', '部门明细账', '项目明细账'],
      inputSchema: {
        type: 'object',
        properties: {
          accountCode: { type: 'string', description: '科目编码，如 1122' },
          accountId: { type: 'string', description: '科目 ID（与 accountCode 二选一）' },
          dimension: { type: 'string', description: '辅助核算维度编码，如 partner / department / project' },
          startPeriod: { type: 'integer', description: '起始期间 YYYYMM' },
          endPeriod: { type: 'integer', description: '结束期间 YYYYMM' },
          includeUnapproved: { type: 'boolean', description: '是否包含未审核凭证，默认 false' },
        },
        additionalProperties: false,
      },
      call: async (args, ctx) => {
        const id = str(args.accountId) || (await this.accountIdOf(str(args.accountCode)))
        if (!id) throw new Error('请提供 accountCode 或 accountId')
        // 明细账按辅助组合分组返回全部维度；dimension 仅作展示/复核用，不传空值过滤（空 valueId 会把分组全部滤掉）
        const data = await this.books.subLedger({
          accountId: id,
          ...(int(args.startPeriod) ? { startPeriod: int(args.startPeriod) } : {}),
          ...(int(args.endPeriod) ? { endPeriod: int(args.endPeriod) } : {}),
          ...(args.includeUnapproved === true ? { includeUnapproved: true } : {}),
        } as any)
        return ok(`辅助明细账 ${data?.account?.code ?? ''} ${data?.account?.name ?? ''}`, data)
      },
    }
  }

  private yearBeginCompare(): McpTool {
    return {
      readOnly: true,
      name: 'books.year_begin_compare',
      title: '年初数比对',
      description: '本年「期初余额」与上年「年末余额」逐科目核对（年初数比对表）。只读。',
      permission: 'books:balance',
      aliases: ['年初数比对', '年初数', '期初对比', '上年年末余额', '年初余额'],
      inputSchema: {
        type: 'object',
        properties: {
          fiscalYear: { type: 'integer', description: '会计年度，如 2026；缺省本年' },
        },
        additionalProperties: false,
      },
      call: async (args) => {
        const year = int(args.fiscalYear) || new Date().getFullYear()
        const data = await this.books.compareYearBegin(year)
        return ok(`${year} 年年初数比对`, data)
      },
    }
  }

  // ==================== 报表 ====================

  private balanceSheet(): McpTool {
    return {
      readOnly: true,
      name: 'reports.balance_sheet',
      title: '资产负债表',
      description: '查询指定期间的资产负债表（资产、负债、所有者权益各项目金额及平衡校验）。只读。',
      permission: 'reports:balance-sheet',
      aliases: ['资产负债表', '资产负债', '报资产负债表', '看资产负债表', '资产总计'],
      inputSchema: {
        type: 'object',
        properties: {
          period: { type: 'integer', description: '期间 YYYYMM，缺省本期' },
          endPeriod: { type: 'integer', description: '截止期间 YYYYMM' },
          fiscalYear: { type: 'integer', description: '会计年度' },
          includeUnapproved: { type: 'boolean', description: '是否包含未审核凭证，默认 false' },
        },
        additionalProperties: false,
      },
      call: async (args) => {
        const data = await this.reports.balanceSheet(reportQuery(args))
        return ok(`资产负债表 ${(data as any)?.period?.endPeriod ?? (data as any)?.date ?? ''}`, data)
      },
    }
  }

  private profitLoss(): McpTool {
    return {
      readOnly: true,
      name: 'reports.profit_loss',
      title: '利润表',
      description: '查询指定期间的利润表（营业收入、营业成本、费用、营业利润、利润总额、净利润）。只读。',
      permission: 'reports:profit-loss',
      aliases: ['利润表', '损益表', '本期利润', '赚了多少', '净利润', '看利润', '利润情况'],
      inputSchema: {
        type: 'object',
        properties: {
          period: { type: 'integer', description: '期间 YYYYMM，缺省本期' },
          startPeriod: { type: 'integer', description: '起始期间 YYYYMM' },
          endPeriod: { type: 'integer', description: '结束期间 YYYYMM' },
          fiscalYear: { type: 'integer', description: '会计年度' },
          includeUnapproved: { type: 'boolean', description: '是否包含未审核凭证，默认 false' },
        },
        additionalProperties: false,
      },
      call: async (args) => {
        const data = await this.reports.profitLoss(reportQuery(args))
        return ok(`利润表 ${(data as any)?.period?.startPeriod ?? ''}-${(data as any)?.period?.endPeriod ?? ''}`, data)
      },
    }
  }

  private cashFlow(): McpTool {
    return {
      readOnly: true,
      name: 'reports.cash_flow',
      title: '现金流量表',
      description: '查询指定期间的现金流量表（经营/投资/筹资活动现金流入流出、期末现金余额、勾稽校验）。只读。',
      permission: 'reports:cash-flow',
      aliases: ['现金流量表', '现金流', '现金流量', '经营现金流', '现金流入', '现金流出'],
      inputSchema: {
        type: 'object',
        properties: {
          period: { type: 'integer', description: '期间 YYYYMM，缺省本期' },
          startPeriod: { type: 'integer', description: '起始期间 YYYYMM' },
          endPeriod: { type: 'integer', description: '结束期间 YYYYMM' },
          fiscalYear: { type: 'integer', description: '会计年度' },
          includeUnapproved: { type: 'boolean', description: '是否包含未审核凭证，默认 false' },
        },
        additionalProperties: false,
      },
      call: async (args) => {
        const data = await this.analysis.cashFlow(reportQuery(args))
        return ok(`现金流量表 ${(data as any)?.startDate ?? ''} 至 ${(data as any)?.endDate ?? ''}`, data)
      },
    }
  }

  // ==================== 税务 ====================

  private vatReturn(): McpTool {
    return {
      readOnly: true,
      name: 'tax.vat_return',
      title: '增值税申报底稿',
      description: '查询指定期间的增值税申报底稿（销项、进项、应纳税额）。只读。',
      permission: 'books:closing',
      aliases: ['增值税', '增值税申报', '增值税底稿', '申报底稿', '销项税', '进项税', '应纳税额'],
      inputSchema: {
        type: 'object',
        properties: {
          period: { type: 'string', description: '申报期间 YYYYMM，如 "202612"' },
        },
        required: ['period'],
        additionalProperties: false,
      },
      call: async (args) => {
        const period = str(args.period)
        if (!/^\d{6}$/.test(period)) throw new Error('请提供申报期间 period（YYYYMM，如 202612）')
        const data = await this.tax.vatReturn({ period })
        return ok(`增值税申报底稿 ${period}`, data)
      },
    }
  }

  private taxConfig(): McpTool {
    return {
      readOnly: true,
      name: 'tax.config',
      title: '税务配置',
      description: '查询税务配置（附加税税率、申报周期、默认增值税率）。只读。',
      permission: 'books:closing',
      aliases: ['税务配置', '税率配置', '附加税税率', '申报周期'],
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      call: async () => {
        const data = await this.tax.getConfig()
        return ok('税务配置', data)
      },
    }
  }

  // ==================== 期间与期末 ====================

  private periodList(): McpTool {
    return {
      readOnly: true,
      name: 'period.list',
      title: '查询会计期间结账状态',
      description: '列出会计期间的结账/反结账状态（本年各月是否已结账）。只读。',
      permission: 'books:closing',
      aliases: ['期间列表', '会计期间', '结账状态', '哪些期间已结账', '期间结账情况'],
      inputSchema: {
        type: 'object',
        properties: {
          fiscalYear: { type: 'integer', description: '会计年度，如 2026' },
        },
        additionalProperties: false,
      },
      call: async (args) => {
        const list = await this.periods.list(int(args.fiscalYear) || undefined)
        return ok(`共 ${list.length} 个会计期间`, list)
      },
    }
  }

  private periodStatus(): McpTool {
    return {
      readOnly: true,
      name: 'period.status',
      title: '查询指定期间状态',
      description: '查询某个会计期间是否已结账（open/closed/locked）。只读。',
      permission: 'books:closing',
      aliases: ['期间状态', '这个月结账了吗', '本月结账状态'],
      inputSchema: {
        type: 'object',
        properties: {
          period: { type: 'integer', description: '期间 YYYYMM' },
        },
        required: ['period'],
        additionalProperties: false,
      },
      call: async (args) => {
        const period = int(args.period)
        if (!period) throw new Error('请提供会计期间 period（YYYYMM）')
        const status = await this.periods.getStatus(period)
        return ok(`期间 ${period} 状态：${typeof status === 'string' ? status : JSON.stringify(status)}`, status)
      },
    }
  }

  private closingPreview(): McpTool {
    return {
      readOnly: true,
      name: 'closing.preview',
      title: '期末结转预览',
      description: '预览指定期间的期末损益结转（本期损益科目余额、将生成的结转分录、是否已结转、未审核凭证数）。只读。',
      permission: 'books:closing',
      aliases: ['期末结转', '结转预览', '结转损益', '期末损益结转', '结转情况', '期末处理'],
      inputSchema: {
        type: 'object',
        properties: {
          period: { type: 'integer', description: '期间 YYYYMM，缺省本期' },
        },
        additionalProperties: false,
      },
      call: async (args) => {
        const data = await this.closing.preview({ ...(int(args.period) ? { period: int(args.period) } : {}) })
        return ok(`期末结转预览 ${data.period}${data.closed ? '（已结转）' : ''}`, data)
      },
    }
  }

  // ==================== 期初余额 ====================

  private initialBalanceList(): McpTool {
    return {
      readOnly: true,
      name: 'initial_balance.list',
      title: '查询期初余额',
      description: '查询指定会计年度的期初余额明细。只读。',
      permission: 'settings:initial-balance',
      aliases: ['期初余额', '期初余额列表', '查期初', '年初余额表', '初始余额'],
      inputSchema: {
        type: 'object',
        properties: {
          fiscalYear: { type: 'integer', description: '会计年度，如 2026' },
          accountId: { type: 'string', description: '科目 ID，可选' },
        },
        additionalProperties: false,
      },
      call: async (args) => {
        const year = int(args.fiscalYear) || new Date().getFullYear()
        const rows = await this.initialBalances.findByYear(year, str(args.accountId) || undefined)
        return ok(`${year} 年期初余额，共 ${rows.length} 条`, rows.slice(0, MAX_ROWS))
      },
    }
  }

  private initialBalanceCheck(): McpTool {
    return {
      readOnly: true,
      name: 'initial_balance.check',
      title: '期初余额试算平衡',
      description: '检查指定年度期初余额借贷合计是否平衡。只读。',
      permission: 'settings:initial-balance',
      aliases: ['期初试算', '期初平衡', '期初试算平衡', '期初借贷平衡'],
      inputSchema: {
        type: 'object',
        properties: {
          fiscalYear: { type: 'integer', description: '会计年度，如 2026' },
        },
        additionalProperties: false,
      },
      call: async (args) => {
        const year = int(args.fiscalYear) || new Date().getFullYear()
        const data = await this.initialBalances.checkBalance(year)
        return ok(`${year} 年期初余额试算平衡：${(data as any)?.balanced ? '平衡' : '不平衡'}`, data)
      },
    }
  }

  // ==================== 审批 ====================

  private approvalRules(): McpTool {
    return {
      readOnly: true,
      name: 'approval.rules',
      title: '查询审批规则',
      description: '查询审批矩阵规则（单据类型、金额区间、审批人/角色、步骤）。只读。',
      permission: '',
      aliases: ['审批规则', '审批流程', '审批矩阵', '审批设置'],
      inputSchema: {
        type: 'object',
        properties: {
          docType: { type: 'string', enum: ['expense_claim', 'loan'], description: '单据类型' },
        },
        additionalProperties: false,
      },
      call: async (args) => {
        const rows = await this.approval.listRules(str(args.docType) || undefined)
        return ok(`共 ${rows.length} 条审批规则`, rows)
      },
    }
  }

  private approvalRecords(): McpTool {
    return {
      readOnly: true,
      name: 'approval.records',
      title: '查询审批记录',
      description: '查询单据的审批记录与当前进度。只读。',
      permission: '',
      aliases: ['审批记录', '审批进度', '待审批', '审批到哪了'],
      inputSchema: {
        type: 'object',
        properties: {
          docType: { type: 'string', enum: ['expense_claim', 'loan'], description: '单据类型' },
          docId: { type: 'string', description: '单据 ID' },
        },
        additionalProperties: false,
      },
      call: async (args) => {
        const rows = await this.approval.listRecords(str(args.docType) || undefined, str(args.docId) || undefined)
        return ok(`共 ${rows.length} 条审批记录`, rows)
      },
    }
  }

  // ==================== 基础资料 / 系统 ====================

  private auxDimensions(): McpTool {
    return {
      readOnly: true,
      name: 'aux.dimensions',
      title: '查询辅助核算维度',
      description: '列出辅助核算维度定义（往来单位、部门、项目、员工等及自定义维度）。只读。',
      permission: '',
      aliases: ['辅助核算', '辅助核算维度', '辅助核算项目', '核算维度'],
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      call: async () => {
        const rows = await this.auxValues.listDefinitions()
        return ok(`共 ${rows.length} 个辅助核算维度`, rows)
      },
    }
  }

  private systemCompany(): McpTool {
    return {
      readOnly: true,
      name: 'system.company',
      title: '查询账套信息',
      description: '查询当前账套的单位信息（名称、税号、地址电话、开户行账号）。只读。',
      permission: 'system:company:view',
      aliases: ['账套信息', '公司信息', '单位信息', '企业信息', '纳税人信息'],
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      call: async () => {
        const data = await this.system.getCompanyInfo()
        return ok(`账套信息：${(data as any)?.companyName ?? (data as any)?.name ?? ''}`, data)
      },
    }
  }

  private systemDashboard(): McpTool {
    return {
      readOnly: true,
      name: 'system.dashboard',
      title: '查询首页概览',
      description: '查询系统首页概览数据（本月发生、凭证数、待办等）。只读。',
      permission: 'system:dashboard:view',
      aliases: ['首页概览', 'Dashboard', '系统概览', '财务概览', '总览'],
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      call: async () => {
        const data = await this.system.getDashboard()
        return ok('首页概览', data)
      },
    }
  }

  private menuList(): McpTool {
    return {
      readOnly: true,
      name: 'menu.list',
      title: '查询系统菜单',
      description: '列出系统菜单（名称、路由、所属模块），用于语音导航跳转。只读。',
      permission: '',
      aliases: ['菜单', '功能菜单', '系统菜单', '有哪些功能', '打开菜单', '跳转页面'],
      inputSchema: {
        type: 'object',
        properties: {
          keyword: { type: 'string', description: '菜单名称关键字，如 凭证 / 报表 / 银行' },
        },
        additionalProperties: false,
      },
      call: async (args) => {
        const keyword = str(args.keyword).toLowerCase()
        const rows = await this.permissionRepo.find({ where: { type: 'menu' }, order: { sort: 'ASC' } })
        const hit = rows
          .filter((r) => (keyword ? String(r.name).toLowerCase().includes(keyword) || String(r.path ?? '').toLowerCase().includes(keyword) : true))
          .map((r) => ({ code: r.code, name: r.name, module: r.module, path: r.path }))
        return ok(`共 ${hit.length} 个菜单`, hit.slice(0, MAX_ROWS))
      },
    }
  }

  private partnerSearch(): McpTool {
    return {
      readOnly: true,
      name: 'partner.search',
      title: '查询往来单位',
      description: '按名称/类型查询客户与供应商档案。只读。',
      permission: 'settings:partner',
      aliases: ['往来单位', '客户列表', '供应商列表', '查客户', '查供应商', '客户资料', '供应商资料', '往来单位列表'],
      inputSchema: {
        type: 'object',
        properties: {
          keyword: { type: 'string', description: '名称或编码关键字' },
          type: { type: 'string', enum: ['customer', 'supplier', 'both'], description: '类型：customer客户 / supplier供应商 / both' },
          page: { type: 'integer', minimum: 1, description: '页码，默认 1' },
          pageSize: { type: 'integer', minimum: 1, maximum: MAX_ROWS, description: '每页条数，默认 20' },
        },
        additionalProperties: false,
      },
      call: async (args) => {
        const page = await this.partners.findAll({
          page: int(args.page, 1),
          pageSize: Math.min(int(args.pageSize, 20), MAX_ROWS),
          ...(str(args.keyword) ? { keyword: str(args.keyword) } : {}),
          ...(str(args.type) ? { type: str(args.type) } : {}),
        } as any)
        return ok(`共 ${page.total} 家往来单位，本页 ${(page.list ?? []).length} 家`, {
          total: page.total,
          page: page.page,
          pageSize: page.pageSize,
          items: (page.list ?? []).map((p: any) => ({
            id: p.id,
            code: p.code,
            name: p.name,
            type: p.type,
            taxNo: p.taxNo,
            contact: p.contact,
            phone: p.phone,
          })),
        })
      },
    }
  }

  // ==================== 内部 ====================

  private async accountIdOf(code: string): Promise<string> {
    if (!code) return ''
    const account = await this.accounts.findByCode(code)
    if (account) return account.id
    const exact = await this.accounts.findLeafOptions({ status: 1 })
    const leaves = exact as any[]
    const kw = code.trim().toLowerCase()
    const byName = leaves.find((a) => String(a.name ?? '').toLowerCase() === kw)
    if (byName) return byName.id
    const byPrefix = leaves.filter((a) => String(a.code ?? '').startsWith(kw))
    if (byPrefix.length === 1) return byPrefix[0].id
    const byContains = leaves.find(
      (a) => String(a.name ?? '').toLowerCase().includes(kw) || String(a.fullName ?? '').toLowerCase().includes(kw),
    )
    if (byContains) return byContains.id
    throw new Error(`没找到科目：${code}`)
  }
}

// ==================== 小工具 ====================

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : value === undefined || value === null ? '' : String(value).trim()
}

function int(value: unknown, fallback = 0): number {
  const num = Number(str(value))
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : fallback
}

/** period / startPeriod / endPeriod 三件套归一：只给 period 时当作单期区间 */
function periodRange(args: Record<string, unknown>): { startPeriod?: number; endPeriod?: number } {
  const period = int(args.period)
  const startPeriod = int(args.startPeriod) || period
  const endPeriod = int(args.endPeriod) || period
  return {
    ...(startPeriod ? { startPeriod } : {}),
    ...(endPeriod ? { endPeriod } : {}),
  }
}

function reportQuery(args: Record<string, unknown>): Record<string, unknown> {
  const period = int(args.period)
  const endPeriod = int(args.endPeriod) || period
  const startPeriod = int(args.startPeriod) || period
  const fiscalYear = int(args.fiscalYear)
  return {
    ...(startPeriod ? { startPeriod } : {}),
    ...(endPeriod ? { endPeriod } : {}),
    ...(fiscalYear ? { fiscalYear } : {}),
    ...(args.includeUnapproved === true ? { includeUnapproved: true } : {}),
  }
}

/** 统一包装成 MCP 的 content 结构：既给文本，也给结构化数据 */
function ok(summary: string, data: unknown): McpToolResult {
  return {
    content: [{ type: 'text', text: `${summary}\n${JSON.stringify(data)}` }],
    structuredContent: { summary, data },
  }
}

