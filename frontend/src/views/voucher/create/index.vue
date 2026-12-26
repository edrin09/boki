<template>
  <div class="page">
    <div class="page-card">
      <el-alert
        v-if="isCopy"
        type="warning"
        show-icon
        :closable="false"
        class="copy-tip"
        title="当前为复制模式：已按原凭证预填分录，保存后会生成一张全新的凭证，不会修改原凭证。"
      />
      <el-alert
        v-if="basicStore.requiredError"
        type="error"
        show-icon
        :closable="false"
        class="basic-tip"
        :title="`${basicStore.requiredError}。科目/辅助核算维度加载失败，暂无法完整录入，请重试。`"
      >
        <el-button size="small" type="danger" plain @click="retryBasic">重试加载基础数据</el-button>
      </el-alert>
      <el-alert
        v-if="basicStore.unavailableKinds.length"
        type="warning"
        show-icon
        :closable="false"
        class="basic-tip"
        :title="`以下扩展基础数据暂不可用：${basicStore.unavailableLabels.join('、')}（对应插件未启用或接口异常）。不影响内核科目与凭证录入，涉及这些档案的辅助核算将无法选择。`"
      >
        <div v-if="basicStore.unavailable.banks" class="aux-disabled-tag">
          资金账户不可用：库存现金、银行存款等资金科目需先在「资金账户」中绑定科目后才能保存分录，当前请使用其他非资金科目，或启用对应插件后重试。
        </div>
      </el-alert>
      <!-- 凭证头 -->
      <div class="voucher-head">
        <el-form :inline="true" class="voucher-head__form">
          <el-form-item label="凭证字">
            <el-select v-model="form.word" style="width: 110px">
              <el-option v-for="w in VOUCHER_WORDS" :key="w.value" :label="`${w.label}（${w.value}）`" :value="w.value" />
            </el-select>
          </el-form-item>

          <el-form-item label="凭证号">
            <el-tag type="info">{{ nextNoDisplay }}</el-tag>
          </el-form-item>

          <el-form-item label="凭证日期">
            <el-date-picker v-model="form.voucherDate" type="date" value-format="YYYY-MM-DD" style="width: 150px" />
          </el-form-item>

          <el-form-item label="附单据">
            <el-input-number v-model="form.attachments" :min="0" :max="999" style="width: 100px" controls-position="right" />
          </el-form-item>
        </el-form>
      </div>

      <!-- 分录表 -->
      <table class="voucher-entries">
        <thead>
          <tr>
            <th style="width: 46px">行</th>
            <th style="width: 200px">摘要</th>
            <th style="width: 260px">会计科目</th>
            <th v-for="d in auxColumns" :key="d.code" :style="{ width: auxColWidth(d.code) }">
              {{ d.name }}
              <span v-if="d.disabled" class="aux-disabled-tag">（未启用）</span>
            </th>
            <th style="width: 140px">借方金额</th>
            <th style="width: 140px">贷方金额</th>
            <th style="width: 56px">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(entry, index) in entries" :key="index">
            <td class="text-center">{{ index + 1 }}</td>
            <td>
              <div class="cell">
                <el-input v-model="entry.summary" placeholder="摘要" @blur="fillSummary(index)" />
              </div>
            </td>
            <td>
              <div class="cell">
                <el-select
                  v-model="entry.accountId"
                  filterable
                  placeholder="选择明细科目"
                  style="width: 100%"
                  @change="onAccountChange(entry)"
                >
                  <el-option
                    v-for="acc in accountOptions"
                    :key="acc.id"
                    :label="`${acc.code} ${acc.fullName}`"
                    :value="acc.id"
                  />
                </el-select>
              </div>
            </td>
            <td v-for="d in auxColumns" :key="d.code">
              <div class="cell">
                <div v-if="d.disabled" class="aux-disabled-cell" :title="d.disabled">
                  {{ d.disabled }}
                </div>
                <el-select
                  v-else-if="showAuxCell(entry, d.code)"
                  v-model="entry.aux[d.code]"
                  filterable
                  clearable
                  :placeholder="auxRequired(entry, d.code) ? '必选' : '可选'"
                  style="width: 100%"
                >
                  <el-option
                    v-for="item in auxOptions(d.code)"
                    :key="item.id"
                    :label="item.name"
                    :value="item.id"
                  />
                  <el-option
                    v-if="entry.aux[d.code] && !auxOptions(d.code).some((o) => o.id === entry.aux[d.code])"
                    :key="`hist-${entry.aux[d.code]}`"
                    :label="entry.auxNames?.[d.code] || entry.aux[d.code]"
                    :value="entry.aux[d.code]"
                  />
                </el-select>
                <span v-else class="text-muted">-</span>
              </div>
            </td>
            <td>
              <div class="cell">
                <el-input-number
                  v-model="entry.debit"
                  :min="0"
                  :precision="2"
                  :controls="false"
                  placeholder="0.00"
                  style="width: 100%"
                  @change="onAmountChange(entry)"
                />
              </div>
            </td>
            <td>
              <div class="cell">
                <el-input-number
                  v-model="entry.credit"
                  :min="0"
                  :precision="2"
                  :controls="false"
                  placeholder="0.00"
                  style="width: 100%"
                  @change="onAmountChange(entry)"
                />
              </div>
            </td>
            <td class="text-center">
              <el-button link type="danger" :disabled="entries.length <= 1" @click="removeEntry(index)">
                删除
              </el-button>
            </td>
          </tr>
        </tbody>
      </table>

      <div class="voucher-actions">
        <el-button @click="addEntry"><el-icon><Plus /></el-icon>增加分录</el-button>
        <el-button @click="onReset">重置</el-button>
        <div class="voucher-actions__spacer" />
        <span class="voucher-total">
          借方合计：<b class="amount amount--debit">{{ formatAmount(totalDebit) }}</b>
        </span>
        <span class="voucher-total">
          贷方合计：<b class="amount amount--credit">{{ formatAmount(totalCredit) }}</b>
        </span>
        <el-tag :type="balanced ? 'success' : 'danger'" size="default">
          {{ balanced ? '借贷平衡' : `差额 ${formatAmount(Math.abs(totalDebit - totalCredit))}` }}
        </el-tag>
      </div>

      <el-form label-width="70px" class="voucher-remark">
        <el-form-item label="凭证说明">
          <el-input v-model="form.remark" type="textarea" :rows="2" maxlength="200" show-word-limit />
        </el-form-item>
        <el-form-item v-if="hasContractsPerm && (contractOptions.length || form.contractId)" label="关联合同">
          <el-select
            v-model="form.contractId"
            filterable
            clearable
            placeholder="选择合同（计入该合同累计收款）"
            style="width: 360px"
          >
            <el-option
              v-for="c in contractOptions"
              :key="c.id"
              :label="`${c.code} ${c.name}（${c.contractAmount}元）`"
              :value="c.id"
            />
            <el-option
              v-if="form.contractId && !contractOptions.some((c) => c.id === form.contractId) && linkedContract?.id === form.contractId"
              :key="`hist-${form.contractId}`"
              :label="`${linkedContract.code} ${linkedContract.name}（已结束）`"
              :value="form.contractId"
            />
          </el-select>
          <span class="text-muted" style="margin-left: 8px; font-size: 12px">仅显示在履约合同；累计收款满额后合同自动结束</span>
        </el-form-item>
        <el-form-item v-if="hasContractsPerm && !contractOptions.length && !form.contractId && linkedContract" label="关联合同">
          <span class="linked-contract">
            {{ linkedContract.code || '合同' }} {{ linkedContract.name }}
            <span class="linked-contract__amt">（合同金额 ¥{{ formatAmount(linkedContract.contractAmount) }}）</span>
          </span>
        </el-form-item>
        <el-form-item label="附件">
          <div class="voucher-attachments">
            <el-upload
              :auto-upload="false"
              :show-file-list="false"
              multiple
              :on-change="onPickFiles"
            >
              <el-button>选择附件</el-button>
            </el-upload>
            <span class="text-muted">支持多选，保存凭证时一并上传</span>
            <div v-if="existingAttachments.length || pendingFiles.length" class="voucher-attachments__list">
              <div v-for="att in existingAttachments" :key="att.id" class="voucher-attachments__item">
                <el-icon><Paperclip /></el-icon>
                <span class="voucher-attachments__name">{{ att.fileName }}</span>
                <el-button link type="primary" size="small" :disabled="!att.previewable" @click="onPreviewAttachment(att)">预览</el-button>
                <span class="text-muted">已上传</span>
              </div>
              <div v-for="(f, i) in pendingFiles" :key="`${f.name}-${i}`" class="voucher-attachments__item">
                <el-icon><Paperclip /></el-icon>
                <span class="voucher-attachments__name">{{ f.name }}</span>
                <el-button link type="danger" size="small" @click="removePendingFile(i)">移除</el-button>
              </div>
            </div>
          </div>
        </el-form-item>
      </el-form>

      <div class="voucher-actions voucher-actions--bottom">
        <el-button v-permission="'voucher:create'" :loading="saving" @click="save(false)">
          保存草稿
        </el-button>
        <el-button
          v-permission="['voucher:create', 'voucher:approve']"
          type="primary"
          :loading="saving"
          @click="save(true)"
        >
          保存并审核
        </el-button>
        <el-button v-if="editId" @click="goBack">返回列表</el-button>
        <el-button v-if="isCopy" @click="goBack">取消复制</el-button>
      </div>

      <!-- 附件预览 -->
      <el-dialog v-model="preview.visible" :title="preview.name" width="720px" destroy-on-close @closed="onPreviewClosed">
        <iframe v-if="preview.isPdf && preview.url" :src="preview.url" style="width: 100%; height: 70vh; border: none" />
        <el-image v-else-if="preview.url" :src="preview.url" fit="contain" style="width: 100%; max-height: 70vh" />
      </el-dialog>

      <el-alert
        type="info"
        :closable="false"
        show-icon
        class="voucher-tip"
        title="记账规则：每张凭证至少两条分录，且借方合计必须等于贷方合计；科目声明了辅助核算的，对应维度必须选择。费用、成本、收入类科目可另挂部门与员工用于按部门、按人分析（非必填）；如需强制必填，请到「设置-会计科目」勾选对应辅助核算。"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import { Plus, Paperclip } from '@element-plus/icons-vue'
import { accountApi, get, isContractFeatureAvailable, voucherApi } from '@/api'
import { useUserStore } from '@/stores/user'
import { ok } from '@/composables/useList'
import { currentPeriod, formatAmount, VOUCHER_WORDS, toChineseAmount } from '@/utils/format'
import { useBasicStore } from '@/stores/basic'
import dayjs from 'dayjs'

const route = useRoute()
const router = useRouter()
const basicStore = useBasicStore()

interface EntryRow {
  summary: string
  accountId: string
  /** 通用辅助核算值：维度编码 code -> 档案值 id（含旧四维，提交时另镜像旧字段兼容） */
  aux: Record<string, string>
  /** 历史辅助核算名称快照：已结束的项目/合同不在下拉里时，仍显示名称而非 UUID */
  auxNames?: Record<string, string>
  debit: number
  credit: number
}

const editId = ref<string>((route.query.id as string) ?? '')
/** 从其他凭证复制（copyFrom）：预填为一张全新凭证，不带 id */
const copyFrom = ref<string>((route.query.copyFrom as string) ?? '')
const isCopy = computed(() => !!copyFrom.value)
/**
 * 编辑态允许补挂任意已启用的辅助核算维度。
 * 背景：历史凭证的分录可能挂了「科目当前未声明」的辅助核算（如银行存款挂项目），
 * 若仅按 auxOf(entry) 控制下拉框显隐，一旦该值为空，用户就再也无法补挂回去。
 * 编辑态统一暴露全部已启用维度入口；必填校验仍由 validate() 按科目声明执行。
 */
const isEditableAux = computed(() => !!editId.value)

const form = reactive({
  word: '记',
  voucherDate: dayjs().format('YYYY-MM-DD'),
  attachments: 0,
  remark: '',
  contractId: '',
})

const entries = ref<EntryRow[]>([
  newRow(),
  newRow(),
])

const accountOptions = ref<any[]>([])
const saving = ref(false)
const nextNo = ref<number | null>(null)

// ===== 关联合同提示（只读辅助；合同插件未装/无权限时静默不显示） =====
const userStore = useUserStore()
const linkedContract = ref<any>(null)
const contractOptions = ref<any[]>([])
const activeProjectId = computed(() => {
  for (const e of entries.value) {
    const pid = e.aux?.project
    if (pid) return pid
  }
  return ''
})
const contractsPluginOk = ref<boolean | null>(null)
let contractsPluginPromise: Promise<boolean> | null = null
const hasContractsPerm = computed(() => userStore.hasPermission('contracts') || userStore.hasRole('admin'))

function ensureContractsPlugin(): Promise<boolean> {
  if (!contractsPluginPromise) {
    contractsPluginPromise = isContractFeatureAvailable()
      .then((available) => {
        contractsPluginOk.value = available
        return available
      })
      .catch(() => {
        contractsPluginOk.value = false
        return false
      })
  }
  return contractsPluginPromise
}

async function loadContractOptions(projectId?: string) {
  if (!contractsPluginOk.value || !hasContractsPerm.value) {
    contractOptions.value = []
    return
  }
  const pid = projectId || ''
  try {
    const res: any = await get('/contracts', { projectId: pid || undefined, status: 1, page: 1, pageSize: 100 }, { silent: true })
    // 请求期间项目已切换时丢弃过期响应，避免覆盖当前项目的下拉
    if (pid !== activeProjectId.value) return
    contractOptions.value = res?.list ?? res?.items ?? []
  } catch {
    contractOptions.value = []
  }
}

let linkedContractSeq = 0
/** 已选合同不在「在履约」下拉中时（如已结束合同），按需补查一次用于回显 */
async function syncLinkedContract(contractId: string) {
  const seq = ++linkedContractSeq
  linkedContract.value = null
  if (!contractId || !contractsPluginOk.value || !hasContractsPerm.value) return
  const inOptions = contractOptions.value.find((c: any) => c.id === contractId)
  if (inOptions) {
    linkedContract.value = inOptions
    return
  }
  try {
    const pid = activeProjectId.value || undefined
    const res: any = await get('/contracts', { projectId: pid, page: 1, pageSize: 100 }, { silent: true })
    if (seq !== linkedContractSeq || form.contractId !== contractId) return
    let list: any[] = res?.list ?? res?.items ?? []
    let found = list.find((c: any) => c.id === contractId)
    if (!found && pid) {
      const resAll: any = await get('/contracts', { page: 1, pageSize: 100 }, { silent: true })
      if (seq !== linkedContractSeq || form.contractId !== contractId) return
      list = resAll?.list ?? resAll?.items ?? []
      found = list.find((c: any) => c.id === contractId)
    }
    linkedContract.value = found ?? null
  } catch {
    if (seq === linkedContractSeq) linkedContract.value = null
  }
}

// 只监听项目与合同能力变化拉取下拉，不监听 form.contractId，避免每次手动选合同重复请求
watch(
  [activeProjectId, contractsPluginOk],
  async ([projectId]) => {
    if (!contractsPluginOk.value || !hasContractsPerm.value) {
      contractOptions.value = []
      linkedContract.value = null
      return
    }
    const pid = (projectId as string) || ''
    await loadContractOptions(pid || undefined)
    if (activeProjectId.value === pid) await syncLinkedContract(form.contractId)
  },
  { immediate: true },
)

// 编辑/复制回填 contractId 时仅补查回显信息，不重拉下拉列表
watch(
  () => form.contractId,
  (cid) => {
    if (!cid) {
      linkedContractSeq += 1
      linkedContract.value = null
      return
    }
    void syncLinkedContract(cid)
  },
)

const existingAttachments = ref<any[]>([])
const pendingFiles = ref<File[]>([])
const preview = reactive({ visible: false, url: '', name: '', isPdf: false })

function onPickFiles(uploadFile: any) {
  const raw = uploadFile?.raw as File | undefined
  if (!raw) return
  const dup = pendingFiles.value.some((f) => f.name === raw.name && f.size === raw.size)
  if (!dup) pendingFiles.value.push(raw)
}
function removePendingFile(index: number) {
  pendingFiles.value.splice(index, 1)
}
async function onPreviewAttachment(att: any) {
  if (!att?.id || !editId.value) return
  try {
    const res: any = await voucherApi.previewAttachment(editId.value, att.id)
    const blob = res instanceof Blob ? res : new Blob([res], { type: att.mimeType || 'application/octet-stream' })
    if (preview.url) URL.revokeObjectURL(preview.url)
    preview.isPdf = blob.type === 'application/pdf' || /\.pdf$/i.test(att.fileName ?? '')
    preview.url = URL.createObjectURL(blob)
    preview.name = att.fileName || '附件预览'
    preview.visible = true
  } catch {
    ElMessage.error('无法加载附件文件')
  }
}
function onPreviewClosed() {
  if (preview.url) {
    URL.revokeObjectURL(preview.url)
    preview.url = ''
  }
}

function newRow(): EntryRow {
  return {
    summary: '',
    accountId: '',
    aux: {},
    debit: 0,
    credit: 0,
  }
}

const nextNoDisplay = computed(() =>
  nextNo.value === null ? '—' : String(nextNo.value).padStart(4, '0'),
)

const totalDebit = computed(() => entries.value.reduce((acc, e) => acc + (e.debit || 0), 0))
const totalCredit = computed(() => entries.value.reduce((acc, e) => acc + (e.credit || 0), 0))
const balanced = computed(() =>
  Math.round(totalDebit.value * 100) === Math.round(totalCredit.value * 100),
)

/** 该行科目声明的辅助核算维度 */
function auxOf(entry: EntryRow): string[] {
  const acc = accountOptions.value.find((a) => a.id === entry.accountId)
  return acc?.auxiliaryTypes ?? []
}

/**
 * 费用/成本/收入类科目允许「可选」挂部门与员工。
 *
 * 理由：按部门、按人看费用是记账的基本诉求；科目没勾选部门辅助核算时，
 * 如果凭证里完全不给出入口，用户只能改科目设置（改完全表都变必填），
 * 成本远大于收益。后端只对「科目声明过」的维度做强校验，没有声明时
 * 允许带值，因此这里放开为可选不影响借贷平衡与账簿口径。
 */
function taggable(entry: EntryRow): boolean {
  const acc = accountOptions.value.find((a) => a.id === entry.accountId)
  return acc?.category === 'profit' || acc?.category === 'cost'
}

/** 兼容旧行为：费用/成本类科目下部门、员工可「可选」挂载；项目对全部科目可选（银行/应收等收款科目也要能归集项目） */
const OPTIONAL_TAGGABLE_CODES = ['department', 'employee', 'project']

function auxRequired(entry: EntryRow, code: string): boolean {
  return auxOf(entry).includes(code)
}

const KNOWN_AUX_NAMES: Record<string, string> = {
  partner: '往来单位',
  department: '部门',
  project: '项目',
  employee: '员工',
}

interface AuxColumn {
  code: string
  name: string
  /** 非空即不可用，内容为禁用提示（如「该维度未启用」） */
  disabled: string
}

/**
 * 分录表辅助核算列：已启用维度 + 科目声明/行内历史值出现的维度。
 * 科目声明了但当前未启用（未注册/已停用/对应插件未启用）的维度必须保留一列并显示
 * 「该维度未启用」禁用项，不能静默隐藏后又在校验时报「请指定XX」。
 */
const auxColumns = computed<AuxColumn[]>(() => {
  const codes: string[] = []
  const push = (code: string) => {
    if (code && !codes.includes(code)) codes.push(code)
  }
  for (const d of basicStore.auxDimensions) push(d.code)
  for (const acc of accountOptions.value) {
    for (const code of acc?.auxiliaryTypes ?? []) push(String(code))
  }
  for (const entry of entries.value) {
    for (const code of Object.keys(entry.aux ?? {})) push(code)
  }
  return codes.map((code) => ({
    code,
    name: basicStore.auxDimensions.find((d) => d.code === code)?.name ?? KNOWN_AUX_NAMES[code] ?? code,
    disabled: basicStore.dimensionDisabled(code),
  }))
})

function showAuxCell(entry: EntryRow, code: string): boolean {
  return (
    auxRequired(entry, code) ||
    !!entry.aux[code] ||
    isEditableAux.value ||
    (code === 'project' && basicStore.auxDimensions.some((d) => d.code === 'project')) ||
    (OPTIONAL_TAGGABLE_CODES.includes(code) && taggable(entry))
  )
}

function auxColWidth(code: string): string {
  if (code === 'partner') return '150px'
  if (code === 'department' || code === 'project') return '120px'
  if (code === 'employee') return '130px'
  return '140px'
}

function auxOptions(code: string): Array<{ id: string; code?: string; name: string }> {
  return basicStore.auxOptions[code] ?? []
}

function auxLabel(code: string): string {
  return basicStore.auxDimensions.find((d) => d.code === code)?.name ?? KNOWN_AUX_NAMES[code] ?? code
}

function onAccountChange(entry: EntryRow) {
  // 编辑态：保留已挂的辅助核算，避免改科目时把历史辅助核算清掉后无法找回。
  // 新建态：维持原行为，切换科目即清空，防止跨科目误带辅助核算。
  if (!isEditableAux.value) {
    entry.aux = {}
  }
  fillSummary(entries.value.indexOf(entry))
}

/** 借/贷互斥：填了一侧清空另一侧 */
function onAmountChange(entry: EntryRow) {
  if (entry.debit && entry.credit) {
    if (entry.debit! >= entry.credit!) entry.credit = 0
    else entry.debit = 0
  }
}

/** 自动带出摘要 */
function fillSummary(index: number) {
  const entry = entries.value[index]
  if (entry?.summary) return
  for (let i = 0; i < entries.value.length; i++) {
    const other = entries.value[i]
    if (other !== entry && other.summary) {
      entry.summary = other.summary
      break
    }
  }
}

function addEntry() {
  const last = entries.value[entries.value.length - 1]
  entries.value.push({ ...newRow(), summary: last?.summary ?? '' })
}

function removeEntry(index: number) {
  // 编辑时可以删到只剩一行：先删错的、再补正确的是最常见的改法。
  // 「至少两条有效分录」在保存时由 validate() 兜底（空行不计入）。
  if (entries.value.length <= 1) {
    ElMessage.warning('至少保留一行分录；凭证保存时需要两条及以上有效分录')
    return
  }
  entries.value.splice(index, 1)
}

function goBack() {
  router.push('/voucher/list')
}

function onReset() {
  form.word = '记'
  form.voucherDate = dayjs().format('YYYY-MM-DD')
  form.attachments = 0
  form.remark = ''
  form.contractId = ''
  entries.value = [newRow(), newRow()]
  existingAttachments.value = []
  pendingFiles.value = []
  loadNextNo()
}

/** 前端校验（后端会再次强校验） */
function validate(): boolean {
  const valid = entries.value.filter((e) => (e.debit || 0) !== 0 || (e.credit || 0) !== 0)
  if (valid.length < 2) {
    ElMessage.error('记账凭证至少需要两条有效分录（金额不为 0）')
    return false
  }
  for (let i = 0; i < entries.value.length; i++) {
    const e = entries.value[i]
    if ((e.debit || 0) === 0 && (e.credit || 0) === 0) continue
    if (!e.accountId) {
      ElMessage.error(`第 ${i + 1} 行：请选择会计科目`)
      return false
    }
    if (e.debit && e.credit) {
      ElMessage.error(`第 ${i + 1} 行：借方与贷方不能同时有金额`)
      return false
    }
    for (const t of auxOf(e)) {
      // 未启用/数据暂不可用的维度已禁用，不因空白值阻断保存
      if (basicStore.dimensionDisabled(t)) continue
      if (!e.aux[t]) {
        ElMessage.error(`第 ${i + 1} 行：请指定${auxLabel(t)}`)
        return false
      }
    }
  }
  if (!balanced.value) {
    ElMessage.error(
      `借贷不平衡：借方 ${formatAmount(totalDebit.value)}，贷方 ${formatAmount(totalCredit.value)}，差额 ${formatAmount(
        Math.abs(totalDebit.value - totalCredit.value),
      )}`,
    )
    return false
  }
  return true
}

async function loadNextNo() {
  try {
    const period = Number(dayjs(form.voucherDate).format('YYYYMM'))
    nextNo.value = await voucherApi.nextNo(period || currentPeriod(), form.word)
  } catch {
    nextNo.value = null
  }
}

/**
 * 保存凭证。
 *
 * 制单与审核是两次独立请求：保存只产出草稿，审核必须走 POST /vouchers/:id/approve，
 * 由后端按 voucher:approve 权限与「制单人不得自审」规则判定。
 * 这样「保存并审核」无法绕开审核岗，内控上制单权与审核权真正分离。
 */
async function save(approveNow: boolean) {
  if (!validate()) return

  saving.value = true
  try {
    const payload: any = {
      word: form.word,
      voucherDate: form.voucherDate,
      attachments: form.attachments,
      remark: form.remark || undefined,
      contractId: form.contractId || undefined,
      entries: entries.value
        .filter((e) => (e.debit || 0) !== 0 || (e.credit || 0) !== 0)
        .map((e) => {
          const aux: Record<string, string> = {}
          for (const [code, value] of Object.entries(e.aux ?? {})) {
            if (value) aux[code] = value
          }
          return {
            summary: e.summary || '',
            accountId: e.accountId,
            // 通用 aux 为主，同时镜像旧四字段，兼容未升级的插件/报表读取
            aux,
            partnerId: e.aux?.partner || undefined,
            departmentId: e.aux?.department || undefined,
            projectId: e.aux?.project || undefined,
            employeeId: e.aux?.employee || undefined,
            debit: e.debit || 0,
            credit: e.credit || 0,
          }
        }),
    }

    let voucherId = editId.value
    if (editId.value) {
      await voucherApi.update(editId.value, payload)
    } else {
      const created: any = await voucherApi.create(payload)
      voucherId = created?.id ?? ''
    }

    if (voucherId && pendingFiles.value.length) {
      const failed: File[] = []
      for (const file of pendingFiles.value) {
        try {
          await voucherApi.uploadAttachment(voucherId, file)
        } catch {
          failed.push(file)
        }
      }
      pendingFiles.value = failed
      if (failed.length) {
        ElMessage.warning(`凭证已保存，但有 ${failed.length} 个附件上传失败`)
      }
    }

    if (approveNow) {
      if (!voucherId) {
        ElMessage.warning('草稿已保存，但未取到凭证号，请到凭证列表审核')
        router.push('/voucher/list')
        return
      }
      try {
        await voucherApi.approve(voucherId)
      } catch {
        // 审核被拒（如禁止自审）时草稿仍然有效，交回列表页处理
        ElMessage.warning('草稿已保存，但审核未通过，请在凭证列表中处理')
        router.push('/voucher/list')
        return
      }
    }

    ok(
      approveNow
        ? `已保存并审核，金额大写：${toChineseAmount(totalDebit.value)}`
        : '草稿已保存，可在凭证列表中审核',
    )
    router.push('/voucher/list')
  } finally {
    saving.value = false
  }
}

/** 从凭证/复制草稿行还原通用 aux：优先新接口 aux 映射，缺省回退旧四字段 */
function auxFromEntry(e: any): Record<string, string> {
  const aux: Record<string, string> = {}
  const legacy: Record<string, string | undefined> = {
    partner: e.partnerId,
    department: e.departmentId,
    project: e.projectId,
    employee: e.employeeId,
  }
  for (const [code, value] of Object.entries(legacy)) {
    if (value) aux[code] = value
  }
  if (e.aux && typeof e.aux === 'object') {
    for (const [code, value] of Object.entries(e.aux)) {
      if (typeof value === 'string' && value) aux[code] = value
      else if (value && typeof (value as any).valueId === 'string') aux[code] = (value as any).valueId
    }
  }
  return aux
}

/** 还原辅助核算名称快照：优先接口返回的 auxNames，其次 aux 对象内的 valueName */
function auxNamesFromEntry(e: any): Record<string, string> {
  const names: Record<string, string> = {}
  if (e?.auxNames && typeof e.auxNames === 'object') {
    for (const [code, name] of Object.entries(e.auxNames)) {
      if (typeof name === 'string' && name) names[code] = name
    }
  }
  if (e?.aux && typeof e.aux === 'object') {
    for (const [code, value] of Object.entries(e.aux)) {
      if (value && typeof (value as any).valueName === 'string') names[code] = (value as any).valueName
    }
  }
  return names
}

async function loadVoucherDetail(id: string) {
  const detail = await voucherApi.detail(id)
  // 编辑时凭证号是既成事实，不能显示「下一个可用号」（那是新建凭证的语义）
  nextNo.value = detail.voucherNo ?? null
  form.word = detail.word
  form.voucherDate = String(detail.voucherDate).slice(0, 10)
  form.attachments = detail.attachments ?? 0
  form.remark = detail.remark ?? ''
  form.contractId = detail.contractId ?? ''
  existingAttachments.value = detail.attachmentList ?? []
  entries.value = (detail.entries ?? []).map((e: any) => ({
    summary: e.summary ?? '',
    accountId: e.accountId,
    aux: auxFromEntry(e),
    auxNames: auxNamesFromEntry(e),
    debit: Number(e.debit ?? 0),
    credit: Number(e.credit ?? 0),
  }))
  if (entries.value.length < 2) {
    while (entries.value.length < 2) entries.value.push(newRow())
  }
}

/** 复制凭证：按后端返回的草稿数据预填，作为新凭证保存 */
async function loadCopyPayload(id: string) {
  const payload = await voucherApi.copy(id)
  form.word = payload.word ?? '记'
  form.voucherDate = payload.voucherDate ?? dayjs().format('YYYY-MM-DD')
  form.attachments = 0
  form.remark = payload.remark ?? ''
  form.contractId = payload.contractId ?? ''
  entries.value = (payload.entries ?? []).map((e: any) => ({
    summary: e.summary ?? '',
    accountId: e.accountId,
    aux: auxFromEntry(e),
    auxNames: auxNamesFromEntry(e),
    debit: Number(e.debit ?? 0),
    credit: Number(e.credit ?? 0),
  }))
  if (entries.value.length < 2) {
    while (entries.value.length < 2) entries.value.push(newRow())
  }
  ElMessage.info('已按原凭证预填，确认无误后保存为新凭证')
}

async function loadAccountsForForm() {
  try {
    accountOptions.value = await accountApi.options()
  } catch {
    accountOptions.value = []
  }
  // 科目接口失败时回退到 store 中已有缓存（如重试前上一次成功结果）
  if (!accountOptions.value.length && basicStore.accounts.length) {
    accountOptions.value = basicStore.accounts
  }
}

async function initPage() {
  await loadAccountsForForm()
  await basicStore.loadAll()
  await basicStore.loadAuxDimensions(true)
  await ensureContractsPlugin()
  if (!accountOptions.value.length && basicStore.accounts.length) {
    accountOptions.value = basicStore.accounts
  }
  try {
    if (editId.value) {
      await loadVoucherDetail(editId.value)
    } else if (copyFrom.value) {
      await loadCopyPayload(copyFrom.value)
      await loadNextNo()
    } else {
      await loadNextNo()
    }
  } catch {
    /* 详情加载失败已由 http 拦截器提示，页面保留可编辑分录，不白屏 */
  }
}

async function retryBasic() {
  await basicStore.loadAll()
  await loadAccountsForForm()
  await loadNextNo()
}

onMounted(() => {
  initPage()
})
</script>

<style scoped lang="scss">
.voucher-head {
  padding-bottom: 4px;
  border-bottom: 1px dashed var(--app-border);
  margin-bottom: 10px;

  &__form {
    :deep(.el-form-item) {
      margin-bottom: 10px;
    }
  }
}

.voucher-entries {
  width: 100%;
  border-collapse: collapse;

  th {
    background: #f8fafc;
    font-size: 13px;
    color: #374151;
    padding: 8px 6px;
    border: 1px solid var(--app-border);
    text-align: center;
  }

  td {
    border: 1px solid var(--app-border);
    vertical-align: top;
  }

  :deep(.el-input__wrapper),
  :deep(.el-select__wrapper) {
    box-shadow: none;
  }
}

.text-muted {
  color: #9ca3af;
}

.voucher-actions {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 12px;
  flex-wrap: wrap;

  &__spacer {
    flex: 1;
  }

  &--bottom {
    justify-content: center;
  }
}

.voucher-total {
  font-size: 13px;
  color: var(--app-text-secondary);
}

.voucher-remark {
  margin-top: 14px;
}

.voucher-attachments {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;

  &__list {
    width: 100%;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  &__item {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
  }

  &__name {
    max-width: 320px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}

.voucher-tip {
  margin-top: 12px;
}

.copy-tip {
  margin-bottom: 12px;
}

.basic-tip {
  margin-bottom: 12px;
}

.aux-disabled-tag {
  color: #9ca3af;
  font-weight: 400;
}

.aux-disabled-cell {
  display: block;
  padding: 6px 4px;
  border: 1px dashed var(--app-border);
  border-radius: 6px;
  background: #f9fafb;
  color: #9ca3af;
  font-size: 12px;
  line-height: 20px;
  text-align: center;
  white-space: nowrap;
  cursor: not-allowed;
}
</style>
