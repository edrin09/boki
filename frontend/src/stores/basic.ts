import { defineStore } from 'pinia'
import { accountApi, auxDimensionApi, bankApi, departmentApi, get, partnerApi, projectApi, type AuxDimensionDef } from '@/api'

/** 可刷新的档案类型 */
export type BasicKind = 'accounts' | 'partners' | 'banks' | 'departments' | 'projects' | 'auxDimensions'

/** 插件可选档案类型：插件未启用或接口不可用时降级为空数组，不阻断内核页面 */
export type OptionalBasicKind = 'partners' | 'banks' | 'departments' | 'projects'

interface OptionItem {
  id: string
  code?: string
  name: string
  [key: string]: any
}

/** 可选档案展示名（用于界面「不可用」提示） */
export const OPTIONAL_BASIC_LABELS: Record<OptionalBasicKind, string> = {
  partners: '往来单位',
  banks: '资金账户',
  departments: '部门',
  projects: '项目',
}

/**
 * 辅助核算维度与提供档案/选项能力的插件对应关系。
 * 内核四维始终由内核 provider 注册，但部门/项目/员工的档案数据由对应插件维护：
 * 对应插件未安装或已停用时前端将维度视为「未启用」并禁用，避免空白必填。
 * 未列出的维度（如 partner、自定义插件注册的维度）不按插件清单门控：
 * 前者由内核提供，后者未注册时不会出现在 /aux-dimensions 清单里。
 */
export const AUX_DIMENSION_PLUGINS: Record<string, string> = {
  department: 'departments',
  project: 'projects',
  employee: 'hr',
}

export const DIMENSION_DISABLED_TEXT = '该维度未启用'
export const DIMENSION_UNAVAILABLE_TEXT = '该维度数据暂不可用'

function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  return '请求失败'
}

/**
 * 基础档案缓存：科目、往来单位、资金账户、部门、项目与辅助核算维度
 *
 * 内核必需：科目（/accounts/options）、辅助核算维度定义（/aux-dimensions）。
 * 插件可选：部门/项目/银行账户为插件接口；往来单位虽由内核提供，但凭证等内核页面
 * 允许在缺失时降级（相关科目辅助核算不可选，页面给出「不可用」提示）。
 * 必需项失败时记录 errors 并可由页面重试；可选项失败时置空并记录 unavailable，不抛出。
 */
export const useBasicStore = defineStore('basic', {
  state: () => ({
    accounts: [] as OptionItem[],
    partners: [] as OptionItem[],
    banks: [] as OptionItem[],
    departments: [] as OptionItem[],
    projects: [] as OptionItem[],
    /** 已启用且已注册 provider 的辅助核算维度定义（不写死枚举） */
    auxDimensions: [] as AuxDimensionDef[],
    /** 各维度选项缓存：code -> 选项列表 */
    auxOptions: {} as Record<string, OptionItem[]>,
    /** 可选项是否处于降级（不可用）状态 */
    unavailable: {
      partners: false,
      banks: false,
      departments: false,
      projects: false,
    } as Record<OptionalBasicKind, boolean>,
    /** 各基础数据最近一次失败原因（可选项失败也记录，供界面提示） */
    errors: {
      accounts: '',
      auxDimensions: '',
      partners: '',
      banks: '',
      departments: '',
      projects: '',
    } as Record<BasicKind, string>,
    /** 维度选项加载失败原因：code -> message */
    auxErrors: {} as Record<string, string>,
    /** 维度选项加载失败的维度 code */
    auxUnavailable: {} as Record<string, boolean>,
    /**
     * 已安装且启用状态为启用的插件 id 列表（来自 /plugins 已装清单，按 state.enabled 判断）。
     * 不用 /plugins/manifests：后者会隐藏硬依赖暂缺但仍被内核加载运行的插件。
     * null 表示清单尚未获取/获取失败：此时不按插件清单禁用维度，交由选项接口结果降级。
     */
    enabledPlugins: null as string[] | null,
    loaded: {
      accounts: false,
      partners: false,
      banks: false,
      departments: false,
      projects: false,
      auxDimensions: false,
      auxOptions: {} as Record<string, boolean>,
    },
  }),

  getters: {
    /** 明细科目（可记账） */
    leafAccounts: (state) => state.accounts,
    /** 现金/银行科目 */
    cashAccounts: (state) => state.accounts.filter((a) => a.isCash || a.isBank),
    /** 损益类科目 */
    profitAccounts: (state) => state.accounts.filter((a) => a.category === 'profit'),
    /** 资产类科目 */
    assetAccounts: (state) => state.accounts.filter((a) => a.category === 'asset'),
    /** 负债类科目 */
    liabilityAccounts: (state) => state.accounts.filter((a) => a.category === 'liability'),
    /** 权益类科目 */
    equityAccounts: (state) => state.accounts.filter((a) => a.category === 'equity'),
    /** 现金类资金账户 */
    cashBanks: (state) => state.banks.filter((b) => b.type === 'cash'),
    /** 内核必需数据是否加载失败（科目或辅助核算维度定义） */
    requiredError: (state) =>
      state.errors.accounts
        ? `科目数据加载失败：${state.errors.accounts}`
        : state.errors.auxDimensions
          ? `辅助核算维度加载失败：${state.errors.auxDimensions}`
          : '',
    /** 内核必需数据是否已就绪 */
    requiredReady: (state) => state.loaded.accounts && state.loaded.auxDimensions,
    /** 降级中的可选项类型列表 */
    unavailableKinds: (state) =>
      (Object.keys(OPTIONAL_BASIC_LABELS) as OptionalBasicKind[]).filter(
        (kind) => state.unavailable[kind],
      ),
    /** 降级中的可选项展示名列表 */
    unavailableLabels(): string[] {
      return this.unavailableKinds.map((kind) => OPTIONAL_BASIC_LABELS[kind])
    },
    /**
     * 维度不可用原因（空串表示可用）：
     * - 不在已启用且已注册的维度定义清单中：该维度未启用（未注册/已停用/对应插件未启用）
     * - 对应插件未启用（插件清单已成功获取且不含该插件）：该维度未启用
     * - 维度选项接口加载失败：该维度数据暂不可用
     */
    dimensionDisabled: (state) => {
      return (code: string): string => {
        if (!code) return ''
        if (!state.auxDimensions.some((d) => d.code === code)) return DIMENSION_DISABLED_TEXT
        const pluginId = AUX_DIMENSION_PLUGINS[code]
        if (pluginId && state.enabledPlugins && !state.enabledPlugins.includes(pluginId)) {
          return DIMENSION_DISABLED_TEXT
        }
        if (state.auxUnavailable[code]) return DIMENSION_UNAVAILABLE_TEXT
        return ''
      }
    },
  },

  actions: {
    async loadAccounts(force = false) {
      if (this.loaded.accounts && !force) return
      try {
        const list = await accountApi.options()
        this.accounts = Array.isArray(list) ? list : []
        this.loaded.accounts = true
        this.errors.accounts = ''
      } catch (error) {
        this.errors.accounts = errorText(error)
        this.loaded.accounts = false
      }
    },

    async loadPartners(force = false) {
      if (this.loaded.partners && !force) return
      try {
        const list = await partnerApi.options(undefined, { silent: true })
        this.partners = Array.isArray(list) ? list : []
        this.loaded.partners = true
        this.unavailable.partners = false
        this.errors.partners = ''
      } catch (error) {
        this.partners = []
        this.unavailable.partners = true
        this.errors.partners = errorText(error)
      }
    },

    async loadBanks(force = false) {
      if (this.loaded.banks && !force) return
      try {
        const list = await bankApi.options(undefined, { silent: true })
        this.banks = Array.isArray(list) ? list : []
        this.loaded.banks = true
        this.unavailable.banks = false
        this.errors.banks = ''
      } catch (error) {
        this.banks = []
        this.unavailable.banks = true
        this.errors.banks = errorText(error)
      }
    },

    async loadDepartments(force = false) {
      if (this.loaded.departments && !force) return
      try {
        const list = await departmentApi.options({ silent: true })
        this.departments = Array.isArray(list) ? list : []
        this.loaded.departments = true
        this.unavailable.departments = false
        this.errors.departments = ''
      } catch (error) {
        this.departments = []
        this.unavailable.departments = true
        this.errors.departments = errorText(error)
      }
    },

    async loadProjects(force = false) {
      if (this.loaded.projects && !force) return
      try {
        const list = await projectApi.options({ silent: true })
        this.projects = Array.isArray(list) ? list : []
        this.loaded.projects = true
        this.unavailable.projects = false
        this.errors.projects = ''
      } catch (error) {
        this.projects = []
        this.unavailable.projects = true
        this.errors.projects = errorText(error)
      }
    },

    /** 加载辅助核算维度定义（接口已只返回启用且已注册 provider 的维度） */
    async loadAuxDimensions(force = false) {
      if (this.loaded.auxDimensions && !force) return
      try {
        const list = await auxDimensionApi.list()
        this.auxDimensions = Array.isArray(list) ? list : []
        this.loaded.auxDimensions = true
        this.errors.auxDimensions = ''
      } catch (error) {
        this.errors.auxDimensions = errorText(error)
        this.loaded.auxDimensions = false
        return
      }
      const validCodes = new Set(this.auxDimensions.map((d) => d.code))
      for (const code of Object.keys(this.auxOptions)) {
        if (!validCodes.has(code)) {
          delete this.auxOptions[code]
          delete this.loaded.auxOptions[code]
        }
      }
      for (const code of Object.keys(this.auxUnavailable)) {
        if (!validCodes.has(code)) {
          delete this.auxUnavailable[code]
          delete this.auxErrors[code]
        }
      }
      // 各维度选项独立降级：单个维度失败不推翻整个维度定义加载
      await Promise.all(this.auxDimensions.map((d) => this.loadAuxOptions(d.code, force)))
    },

    /** 加载某维度当前公司的选项（{id, code, name}）；失败时降级为空数组并记录状态 */
    async loadAuxOptions(code: string, force = false) {
      if (!code) return
      if (this.loaded.auxOptions[code] && !force) return
      try {
        const list = await auxDimensionApi.options(code, undefined, { silent: true })
        this.auxOptions[code] = Array.isArray(list) ? list : []
        this.loaded.auxOptions[code] = true
        this.auxUnavailable[code] = false
        delete this.auxErrors[code]
      } catch (error) {
        this.auxOptions[code] = []
        this.loaded.auxOptions[code] = false
        this.auxUnavailable[code] = true
        this.auxErrors[code] = errorText(error)
      }
    },

    /**
     * 读取已安装插件清单（静默）：取 enabled 为真的插件 id，用于判断部门/项目/员工等插件维度是否启用。
     * 失败不影响基础数据加载（enabledPlugins 保持 null，不据此禁用维度）。
     */
    async loadEnabledPlugins() {
      try {
        const list = await get<any[]>('/plugins', undefined, { silent: true })
        const ids = (Array.isArray(list) ? list : [])
          .filter((p: any) => p?.enabled !== false)
          .map((p: any) => String(p?.manifest?.id ?? p?.id ?? p?.manifestId ?? ''))
          .filter(Boolean)
        this.enabledPlugins = ids
      } catch {
        this.enabledPlugins = null
      }
    },

    /**
     * 并行加载全部基础数据：
     * - 内核必需（科目、辅助核算维度定义）失败时记录 requiredError，页面据此提示并可重试；
     * - 插件可选（部门/项目/银行账户/往来单位）失败时降级为空数组并记录 unavailable；
     * 本方法自身不抛出，保证期初余额、凭证录入等页面后续初始化不被中断。
     */
    async loadAll() {
      const results = await Promise.allSettled([
        this.loadAccounts(),
        this.loadPartners(),
        this.loadBanks(),
        this.loadDepartments(),
        this.loadProjects(),
        this.loadAuxDimensions(),
        this.loadEnabledPlugins(),
      ])
      // 兜底：可选动作若意外 reject，仍按不可用处理，避免出现未处理拒绝
      const optionalKinds: Array<{ kind: OptionalBasicKind; index: number }> = [
        { kind: 'partners', index: 1 },
        { kind: 'banks', index: 2 },
        { kind: 'departments', index: 3 },
        { kind: 'projects', index: 4 },
      ]
      for (const { kind, index } of optionalKinds) {
        const result = results[index]
        if (result.status === 'rejected') {
          this.unavailable[kind] = true
          this.errors[kind] = errorText(result.reason)
        }
      }
      // 兼容兜底：必需动作若意外 reject，也记录到 errors，保证 requiredError 可提示
      if (results[0].status === 'rejected' && !this.errors.accounts) {
        this.errors.accounts = errorText(results[0].reason)
      }
      if (results[5].status === 'rejected' && !this.errors.auxDimensions) {
        this.errors.auxDimensions = errorText(results[5].reason)
      }
      return {
        requiredError: this.requiredError,
        unavailable: this.unavailableKinds,
      }
    },

    /** 档案变更后刷新指定类型 */
    async refresh(kind: BasicKind) {
      if (kind === 'auxDimensions') return this.loadAuxDimensions(true)
      if (kind === 'accounts') return this.loadAccounts(true)
      if (kind === 'partners') return this.loadPartners(true)
      if (kind === 'banks') return this.loadBanks(true)
      if (kind === 'departments') return this.loadDepartments(true)
      return this.loadProjects(true)
    },

    /**
     * 清空全部档案缓存。
     *
     * 切换记账公司后必须调用：档案按公司隔离，
     * 沿用上一个公司的数据会导致下拉框串账。
     */
    reset() {
      this.accounts = []
      this.partners = []
      this.banks = []
      this.departments = []
      this.projects = []
      this.auxDimensions = []
      this.auxOptions = {}
      this.auxErrors = {}
      this.auxUnavailable = {}
      this.enabledPlugins = null
      this.errors = {
        accounts: '',
        auxDimensions: '',
        partners: '',
        banks: '',
        departments: '',
        projects: '',
      }
      this.unavailable = {
        partners: false,
        banks: false,
        departments: false,
        projects: false,
      }
      this.loaded = {
        accounts: false,
        partners: false,
        banks: false,
        departments: false,
        projects: false,
        auxDimensions: false,
        auxOptions: {},
      }
    },
  },
})
