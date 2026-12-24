<template>
  <div class="page">
    <div class="page-card">
      <div class="page-toolbar">
        <span class="label">会计年度</span>
        <el-date-picker
          v-model="fiscalYear"
          type="year"
          value-format="YYYY"
          placeholder="选择年度"
          style="width: 120px"
          @change="load"
        />
        <el-button type="primary" @click="load"><el-icon><Search /></el-icon>查询</el-button>
        <div class="page-toolbar__spacer" />
        <el-tag v-if="checkResult" :type="checkResult.balanced ? 'success' : 'danger'" size="default">
          试算：借方 {{ formatAmount(checkResult.debitTotal) }} / 贷方
          {{ formatAmount(checkResult.creditTotal) }}
          <template v-if="!checkResult.balanced"> · 差额 {{ formatAmount(checkResult.difference) }}</template>
          <template v-else> · 已平衡</template>
        </el-tag>
        <el-button v-permission="'initial-balance:create'" type="primary" :disabled="isLocked" @click="onCreate">
          <el-icon><Plus /></el-icon>录入期初
        </el-button>
        <el-button @click="onExport"><el-icon><Download /></el-icon>导出</el-button>
        <el-button
          v-if="isLocked"
          v-permission="'initial-balance:unlock'"
          type="warning"
          plain
          :loading="unlocking"
          @click="onUnlock"
        >
          <el-icon><Unlock /></el-icon>解锁期初
        </el-button>
        <el-button v-permission="'initial-balance:delete'" type="danger" plain :disabled="isLocked" @click="onClearYear">
          <el-icon><Delete /></el-icon>清空年度
        </el-button>
      </div>

      <el-alert
        v-if="isLocked"
        type="warning"
        :closable="false"
        show-icon
        class="mb12"
        :title="`${fiscalYear} 年度期初余额已锁定（首次结账后自动锁定），如需修改请先解锁`"
      />
      <el-alert
        v-if="checkResult && !checkResult.balanced"
        type="warning"
        :closable="false"
        show-icon
        class="mb12"
        :title="`期初余额借贷不平衡，差额 ${formatAmount(checkResult.difference)}；未平衡前不能结转损益。`"
      />
      <el-alert
        v-if="basicStore.requiredError"
        type="error"
        show-icon
        :closable="false"
        class="mb12"
        :title="`${basicStore.requiredError}。期初录入所需科目/辅助核算维度不可用，请重试。`"
      >
        <el-button size="small" type="danger" plain @click="retryBasic">重试加载基础数据</el-button>
      </el-alert>
      <el-alert
        v-if="basicStore.unavailableKinds.length"
        type="warning"
        show-icon
        :closable="false"
        class="mb12"
        :title="`以下扩展基础数据暂不可用：${basicStore.unavailableLabels.join('、')}（对应插件未启用或接口异常）。不影响内核期初余额查询与其他科目录入。`"
      >
        <div v-if="basicStore.unavailable.banks" class="aux-disabled-tag">
          资金账户不可用：库存现金、银行存款等资金科目需先在「资金账户」中绑定科目后才能录入期初，当前请使用其他非资金科目，或启用对应插件后重试。
        </div>
      </el-alert>
      <el-alert
        v-if="loadError"
        type="error"
        show-icon
        :closable="false"
        class="mb12"
        :title="`期初余额加载失败：${loadError}`"
      />

      <el-table v-loading="loading" :data="rows" empty-text="该年度暂无期初余额">
        <el-table-column prop="accountCode" label="科目编码" width="110" />
        <el-table-column prop="accountFullName" label="科目名称" min-width="220" />
        <el-table-column
          v-for="d in displayDimensions"
          :key="d.code"
          :label="d.disabled ? `${d.name}（未启用）` : d.name"
          :width="d.width"
        >
          <template #default="{ row }">{{ auxNameOf(row, d.code) || '-' }}</template>
        </el-table-column>
        <el-table-column label="方向" width="80" align="center">
          <template #default="{ row }">
            <el-tag :type="row.direction === 'debit' ? 'success' : 'warning'" size="small">
              {{ row.direction === 'debit' ? '借' : '贷' }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column label="期初金额" width="150" align="right">
          <template #default="{ row }">
            <span class="amount" :class="row.direction === 'debit' ? 'amount--debit' : 'amount--credit'">
              {{ formatAmount(row.amount) }}
            </span>
          </template>
        </el-table-column>
        <el-table-column prop="remark" label="备注" min-width="150" show-overflow-tooltip />
        <el-table-column label="操作" width="90" fixed="right">
          <template #default="{ row }">
            <el-button
              v-permission="'initial-balance:delete'"
              link
              type="danger"
              @click="onRemove(row)"
            >
              删除
            </el-button>
          </template>
        </el-table-column>
      </el-table>
    </div>

    <el-dialog v-model="dialogVisible" title="录入期初余额" width="640px" destroy-on-close>
      <el-form ref="formRef" :model="form" :rules="rules" label-width="110px">
        <el-row :gutter="12">
          <el-col :span="12">
            <el-form-item label="会计年度" prop="fiscalYear">
              <el-date-picker
                v-model="form.fiscalYear"
                type="year"
                value-format="YYYY"
                style="width: 100%"
              />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="余额方向" prop="direction">
              <el-radio-group v-model="form.direction">
                <el-radio value="debit">借方</el-radio>
                <el-radio value="credit">贷方</el-radio>
              </el-radio-group>
            </el-form-item>
          </el-col>
        </el-row>

        <el-form-item label="会计科目" prop="accountId">
          <el-select
            v-model="form.accountId"
            filterable
            placeholder="选择明细科目"
            style="width: 100%"
            @change="onAccountChange"
          >
            <el-option
              v-for="acc in accountOptions"
              :key="acc.id"
              :label="`${acc.code} ${acc.fullName}`"
              :value="acc.id"
            />
          </el-select>
        </el-form-item>

        <template v-if="currentAccount">
          <el-form-item v-for="d in dialogDimensions" :key="d.code" :label="d.name">
            <el-select
              v-if="d.disabled"
              v-model="form.aux[d.code]"
              disabled
              :placeholder="d.disabled"
              style="width: 100%"
            >
              <el-option
                v-if="form.aux[d.code]"
                :label="form.aux[d.code]"
                :value="form.aux[d.code]"
              />
            </el-select>
            <el-select
              v-else
              v-model="form.aux[d.code]"
              filterable
              placeholder="必选"
              style="width: 100%"
            >
              <el-option
                v-for="item in auxOptions(d.code)"
                :key="item.id"
                :label="item.code ? `${item.code} ${item.name}` : item.name"
                :value="item.id"
              />
            </el-select>
          </el-form-item>
        </template>

        <el-form-item label="期初金额" prop="amount">
          <el-input-number v-model="form.amount" :min="0" :precision="2" :step="100" style="width: 220px" />
        </el-form-item>

        <el-form-item label="备注">
          <el-input v-model="form.remark" type="textarea" :rows="2" />
        </el-form-item>
      </el-form>

      <template #footer>
        <el-button @click="dialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="onSubmit">保存</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { ElMessage, ElMessageBox, type FormInstance, type FormRules } from 'element-plus'
import { Plus, Search, Download, Delete, Unlock } from '@element-plus/icons-vue'
import { accountApi, initialBalanceApi } from '@/api'
import { confirmDelete, ok } from '@/composables/useList'
import { exportExcel } from '@/utils/export'
import { formatAmount } from '@/utils/format'
import { useBasicStore } from '@/stores/basic'

const basicStore = useBasicStore()

const fiscalYear = ref(String(new Date().getFullYear()))
const loading = ref(false)
const saving = ref(false)
const unlocking = ref(false)
const rows = ref<any[]>([])
const checkResult = ref<any>(null)
const loadError = ref('')
const accountOptions = ref<any[]>([])
/** 锁是年度级的：该年度任意一行 locked=1 即整年锁定 */
const isLocked = computed(() => rows.value.some((r) => r.locked))

const dialogVisible = ref(false)
const formRef = ref<FormInstance>()

const initialForm = {
  fiscalYear: String(new Date().getFullYear()),
  accountId: '',
  direction: 'debit' as 'debit' | 'credit',
  amount: 0,
  remark: '',
}
interface AuxCol {
  code: string
  name: string
  width: number
  /** 非空即不可用，内容为禁用提示（如「该维度未启用」） */
  disabled?: string
}
const form = reactive({ ...initialForm, aux: {} as Record<string, string> })

const currentAccount = computed(() =>
  accountOptions.value.find((a) => a.id === form.accountId),
)
const auxTypes = computed<string[]>(() => currentAccount.value?.auxiliaryTypes ?? [])

const KNOWN_AUX_NAMES: Record<string, string> = {
  partner: '往来单位',
  department: '部门',
  project: '项目',
  employee: '员工',
}

function defName(code: string): string {
  return basicStore.auxDimensions.find((d) => d.code === code)?.name ?? KNOWN_AUX_NAMES[code] ?? code
}

/** 弹窗维度：当前科目声明的全部维度，按定义名称渲染 */
const dialogDimensions = computed<AuxCol[]>(() =>
  auxTypes.value.map((code) => ({
    code,
    name: defName(code),
    width: 140,
    disabled: basicStore.dimensionDisabled(code),
  })),
)

/** 列表列：已启用维度 + 历史数据里出现但当前未启用/未注册的维度（历史可读） */
const displayDimensions = computed<AuxCol[]>(() => {
  const list: AuxCol[] = basicStore.auxDimensions.map((d) => ({
    code: d.code,
    name: d.name,
    width: d.code === 'partner' ? 150 : d.code === 'employee' ? 110 : 120,
    disabled: basicStore.dimensionDisabled(d.code),
  }))
  const known = new Set(list.map((d) => d.code))
  for (const row of rows.value) {
    for (const code of Object.keys(row.auxNames ?? row.aux ?? {})) {
      if (!known.has(code)) {
        known.add(code)
        list.push({ code, name: defName(code), width: 130, disabled: basicStore.dimensionDisabled(code) })
      }
    }
  }
  return list
})

function auxNameOf(row: any, code: string): string {
  return row.auxNames?.[code] ?? row.aux?.[code] ?? ''
}

function auxOptions(code: string) {
  return basicStore.auxOptions[code] ?? []
}

const rules: FormRules = {
  fiscalYear: [{ required: true, message: '请选择会计年度', trigger: 'change' }],
  accountId: [{ required: true, message: '请选择会计科目', trigger: 'change' }],
  amount: [{ required: true, message: '请输入期初金额', trigger: 'blur' }],
}

async function load() {
  loading.value = true
  loadError.value = ''
  try {
    const year = Number(fiscalYear.value)
    rows.value = await initialBalanceApi.list(year)
    checkResult.value = await initialBalanceApi.check(year)
  } catch (error) {
    rows.value = []
    checkResult.value = null
    loadError.value = error instanceof Error && error.message ? error.message : '请求失败'
  } finally {
    loading.value = false
  }
}

function onAccountChange() {
  form.aux = {}
}

watch(dialogVisible, (v) => {
  if (v) form.fiscalYear = fiscalYear.value
})

function onCreate() {
  if (isLocked.value) {
    ElMessage.warning('该年度期初余额已锁定，如需修改请先解锁')
    return
  }
  Object.assign(form, { ...initialForm, fiscalYear: fiscalYear.value, aux: {} })
  dialogVisible.value = true
}

async function onRemove(row: any) {
  if (isLocked.value) {
    ElMessage.warning('该年度期初余额已锁定，如需修改请先解锁')
    return
  }
  if (!(await confirmDelete('该条期初余额'))) return
  try {
    await initialBalanceApi.remove(row.id)
    ok('删除成功')
    load()
  } catch {
    /* 错误已提示 */
  }
}

async function onUnlock() {
  let reason = ''
  try {
    const result = await ElMessageBox.prompt(
      `确认解锁 ${fiscalYear.value} 年度期初余额？解锁后可正常录入/删除，下次结账将再次自动锁定。解锁需填写原因并写入审计。`,
      '解锁期初',
      {
        type: 'warning',
        confirmButtonText: '确认解锁',
        inputPlaceholder: '解锁原因（至少 2 个字）',
        inputValidator: (value: string) => (value ?? '').trim().length >= 2 || '解锁原因至少 2 个字',
      },
    )
    reason = (result.value ?? '').trim()
  } catch {
    return
  }
  unlocking.value = true
  try {
    await initialBalanceApi.unlock({ fiscalYear: Number(fiscalYear.value), reason })
    ok('已解锁期初余额')
    await load()
  } finally {
    unlocking.value = false
  }
}

async function onClearYear() {
  if (isLocked.value) {
    ElMessage.warning('该年度期初余额已锁定，如需修改请先解锁')
    return
  }
  if (!(await confirmDelete(`${fiscalYear.value} 年度的全部期初余额`))) return
  try {
    await initialBalanceApi.clearYear(Number(fiscalYear.value))
    ok('已清空')
    load()
  } catch {
    /* 错误已提示 */
  }
}

async function onSubmit() {
  const valid = await formRef.value?.validate().catch(() => false)
  if (!valid) return
  if (form.amount <= 0) {
    ElMessage.warning('期初金额必须大于 0')
    return
  }
  for (const code of auxTypes.value) {
    if (basicStore.dimensionDisabled(code)) continue
    if (!form.aux[code]) {
      ElMessage.warning(`该科目需要指定${defName(code)}`)
      return
    }
  }
  saving.value = true
  try {
    const aux: Record<string, string> = {}
    for (const [code, value] of Object.entries(form.aux ?? {})) {
      if (value) aux[code] = value
    }
    const saved: any = await initialBalanceApi.save({
      fiscalYear: Number(form.fiscalYear),
      accountId: form.accountId,
      // 通用 aux 为主，同时镜像旧四字段兼容
      aux,
      partnerId: form.aux.partner || undefined,
      departmentId: form.aux.department || undefined,
      projectId: form.aux.project || undefined,
      employeeId: form.aux.employee || undefined,
      direction: form.direction,
      amount: form.amount,
      remark: form.remark || undefined,
    })
    // 单条保存后立刻回显账套借贷合计与差额，避免「逐条录完才发现不平」
    if (saved?.balance) {
      checkResult.value = saved.balance
      const { debitTotal, creditTotal, difference, balanced } = saved.balance
      if (balanced) {
        ok(`保存成功，期初已平衡（借 ${formatAmount(debitTotal)} / 贷 ${formatAmount(creditTotal)}）`)
      } else {
        ElMessage.warning(
          `保存成功，期初尚未平衡：借 ${formatAmount(debitTotal)} / 贷 ${formatAmount(creditTotal)}，差额 ${formatAmount(difference)}`,
        )
      }
    } else {
      ok('保存成功')
    }
    dialogVisible.value = false
    fiscalYear.value = form.fiscalYear
    load()
  } finally {
    saving.value = false
  }
}

function onExport() {
  exportExcel({
    filename: `期初余额_${fiscalYear.value}.xlsx`,
    sheetName: '期初余额',
    title: `${fiscalYear.value} 年度期初余额表`,
    columns: [
      { title: '科目编码', prop: 'accountCode', width: 12 },
      { title: '科目名称', prop: 'accountFullName', width: 26 },
      ...displayDimensions.value.map((d) => ({
        title: d.name,
        prop: `aux_${d.code}`,
        width: 16,
        format: (r: any) => auxNameOf(r, d.code),
      })),
      { title: '方向', prop: 'direction', width: 8, format: (r) => (r.direction === 'debit' ? '借' : '贷') },
      { title: '金额', prop: 'amount', width: 16, amount: true },
      { title: '备注', prop: 'remark', width: 20 },
    ],
    rows: rows.value,
    summary: {
      __label: '合计',
      amount: rows.value
        .filter((r) => r.direction === 'debit')
        .reduce((acc, r) => acc + r.amount, 0),
    },
  })
  ElMessage.success('导出成功')
}

async function loadAccountsForForm() {
  try {
    accountOptions.value = await accountApi.options()
  } catch {
    accountOptions.value = []
  }
  if (!accountOptions.value.length && basicStore.accounts.length) {
    accountOptions.value = basicStore.accounts
  }
}

async function initPage() {
  await loadAccountsForForm()
  await basicStore.loadAll()
  if (!accountOptions.value.length && basicStore.accounts.length) {
    accountOptions.value = basicStore.accounts
  }
  // 基础数据加载完成后无论可选项是否降级，都自动加载期初列表
  await load()
}

async function retryBasic() {
  await basicStore.loadAll()
  await loadAccountsForForm()
}

onMounted(() => {
  initPage()
})
</script>

<style scoped lang="scss">
.label {
  font-size: 13px;
  color: var(--app-text-secondary);
}
.aux-disabled-tag {
  font-size: 12px;
  line-height: 18px;
  color: #9ca3af;
}
</style>
