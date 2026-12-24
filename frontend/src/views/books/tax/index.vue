<template>
  <div class="page">
    <div class="page-card">
      <div class="page-toolbar">
        <span class="label">申报期间</span>
        <PeriodPicker v-model="period" width="140px" />
        <el-button type="primary" @click="load"><el-icon><Search /></el-icon>查看底稿</el-button>
        <div class="page-toolbar__spacer" />
        <el-tag v-if="data" :type="data.overdue ? 'danger' : data.daysLeft <= 3 ? 'warning' : 'success'">
          申报截止 {{ data.dueDate }}（{{ data.overdue ? '已逾期 ' + Math.abs(data.daysLeft) + ' 天' : '剩余 ' + data.daysLeft + ' 天' }}）
        </el-tag>
      </div>

      <el-alert type="info" :closable="false" show-icon class="mb12"
        :title="data?.basis || '增值税底稿仅统计本期已审核/已入账且未作废的 2221.01.* 应交增值税明细发生额'" />

      <div v-loading="loading">
        <template v-if="data">
          <el-row :gutter="12" class="mb12">
            <el-col :xs="24" :sm="6">
              <el-card shadow="never" class="stat-card">
                <div class="stat-card__label">销项税额（2221.01.02）</div>
                <div class="stat-card__value amount amount--credit">{{ formatAmount(data.outputTax) }}</div>
              </el-card>
            </el-col>
            <el-col :xs="24" :sm="6">
              <el-card shadow="never" class="stat-card">
                <div class="stat-card__label">进项税额（2221.01.01）</div>
                <div class="stat-card__value amount amount--debit">{{ formatAmount(data.inputTax) }}</div>
              </el-card>
            </el-col>
            <el-col :xs="24" :sm="6">
              <el-card shadow="never" class="stat-card">
                <div class="stat-card__label">进项税额转出（2221.01.03）</div>
                <div class="stat-card__value amount amount--debit">{{ formatAmount(data.inputTransferOut) }}</div>
              </el-card>
            </el-col>
            <el-col :xs="24" :sm="6">
              <el-card shadow="never" class="stat-card">
                <div class="stat-card__label">应交增值税</div>
                <div class="stat-card__value" :class="data.vatPayable >= 0 ? 'amount amount--credit' : 'amount amount--debit'">
                  {{ formatAmount(data.vatPayable) }}
                </div>
              </el-card>
            </el-col>
          </el-row>

          <div class="summary-line mb12">
            <span>计税公式：{{ data.formula }}</span>
            <span>减免税款：{{ formatAmount(data.reduction) }}</span>
            <span>已交税金：{{ formatAmount(data.paidTax) }}</span>
            <span>申报周期：{{ data.declareCycle === 'quarter' ? '按季' : '按月' }}</span>
          </div>

          <div class="section-title">应交增值税明细发生额</div>
          <el-table :data="data.details" size="small" empty-text="本期没有 2221.01.* 科目的已审核凭证发生额">
            <el-table-column label="日期" prop="voucherDate" width="110" />
            <el-table-column label="凭证号" width="110">
              <template #default="{ row }">{{ row.word }}-{{ String(row.voucherNo).padStart(4, '0') }}</template>
            </el-table-column>
            <el-table-column label="科目编码" prop="accountCode" width="120" />
            <el-table-column label="科目名称" prop="accountName" min-width="120" />
            <el-table-column label="摘要" prop="summary" min-width="180" show-overflow-tooltip />
            <el-table-column label="借方" width="130" align="right">
              <template #default="{ row }">{{ formatAmount(row.debit) }}</template>
            </el-table-column>
            <el-table-column label="贷方" width="130" align="right">
              <template #default="{ row }">{{ formatAmount(row.credit) }}</template>
            </el-table-column>
          </el-table>

          <div class="section-title">税款计提及缴纳</div>
          <div class="action-row">
            <el-button v-permission="'books:closing'" type="primary" :loading="busy" @click="onAccrue">
              一键计提附加税
            </el-button>
            <el-checkbox v-model="includeVat">包含增值税</el-checkbox>
            <el-checkbox v-model="includeSurcharge">包含附加税</el-checkbox>
            <el-select v-model="bankAccountId" clearable placeholder="缴纳银行账户（默认第一个）" style="width: 240px">
              <el-option v-for="b in banks" :key="b.id" :label="`${b.name}（${b.accountCode}）`" :value="b.id" />
            </el-select>
            <el-button v-permission="'books:closing'" type="success" :loading="busy" @click="onPay">
              按底稿生成缴税凭证
            </el-button>
          </div>
          <el-alert v-if="lastResult" :type="lastResult.type" :closable="false" show-icon class="mb12" :title="lastResult.title" />
        </template>
      </div>
    </div>

    <div class="page-card mt12">
      <div class="page-toolbar">
        <span class="section-title">附加税与申报配置</span>
        <div class="page-toolbar__spacer" />
        <el-button v-permission="'settings:account'" type="primary" :loading="saving" @click="saveConfig">保存配置</el-button>
      </div>
      <el-form :model="config" label-width="160px" size="small" class="config-form">
        <el-row :gutter="16">
          <el-col :xs="24" :md="8">
            <el-form-item label="城建税税率（%）">
              <el-select v-model="config.urbanMaintenanceRate" style="width: 100%">
                <el-option :value="7" label="7%（市区）" />
                <el-option :value="5" label="5%（县城、镇）" />
                <el-option :value="1" label="1%（其他）" />
              </el-select>
            </el-form-item>
          </el-col>
          <el-col :xs="24" :md="8">
            <el-form-item label="教育费附加（%）">
              <el-input-number v-model="config.educationSurchargeRate" :min="0" :max="100" :precision="2" style="width: 100%" />
            </el-form-item>
          </el-col>
          <el-col :xs="24" :md="8">
            <el-form-item label="地方教育附加（%）">
              <el-input-number v-model="config.localEducationSurchargeRate" :min="0" :max="100" :precision="2" style="width: 100%" />
            </el-form-item>
          </el-col>
          <el-col :xs="24" :md="8">
            <el-form-item label="申报截止日（次月）">
              <el-input-number v-model="config.declareDeadlineDay" :min="1" :max="28" :precision="0" style="width: 100%" />
            </el-form-item>
          </el-col>
          <el-col :xs="24" :md="8">
            <el-form-item label="申报周期">
              <el-select v-model="config.taxDeclareCycle" style="width: 100%">
                <el-option value="month" label="按月申报" />
                <el-option value="quarter" label="按季申报" />
              </el-select>
            </el-form-item>
          </el-col>
          <el-col :xs="24" :md="8">
            <el-form-item label="默认增值税率（%）">
              <el-input-number v-model="config.vatRate" :min="0" :max="100" :precision="2" style="width: 100%" />
            </el-form-item>
          </el-col>
        </el-row>
      </el-form>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { Search } from '@element-plus/icons-vue'
import { bankApi, taxApi } from '@/api'
import { currentPeriod, formatAmount } from '@/utils/format'
import PeriodPicker from '@/components/common/PeriodPicker.vue'

const period = ref<number>(currentPeriod())
const loading = ref(false)
const busy = ref(false)
const saving = ref(false)
const data = ref<any>(null)
const banks = ref<any[]>([])
const bankAccountId = ref<string>('')
const includeVat = ref(true)
const includeSurcharge = ref(true)
const lastResult = ref<{ type: 'success' | 'warning' | 'info'; title: string } | null>(null)
const config = ref<any>({
  urbanMaintenanceRate: 7,
  educationSurchargeRate: 3,
  localEducationSurchargeRate: 2,
  declareDeadlineDay: 15,
  taxDeclareCycle: 'month',
  vatRate: 0,
})

async function load() {
  loading.value = true
  try {
    data.value = await taxApi.vatReturn(period.value)
  } catch {
    data.value = null
  } finally {
    loading.value = false
  }
}

async function loadConfig() {
  try {
    const c = await taxApi.config()
    config.value = {
      urbanMaintenanceRate: Number(c.urbanMaintenanceRate ?? 7),
      educationSurchargeRate: Number(c.educationSurchargeRate ?? 3),
      localEducationSurchargeRate: Number(c.localEducationSurchargeRate ?? 2),
      declareDeadlineDay: Number(c.declareDeadlineDay ?? 15),
      taxDeclareCycle: c.taxDeclareCycle || 'month',
      vatRate: Number(c.vatRate ?? 0),
    }
  } catch {
    // 忽略：保持默认表单
  }
}

async function saveConfig() {
  saving.value = true
  try {
    await taxApi.updateConfig(config.value)
    ElMessage.success('税务配置已保存')
    await Promise.all([loadConfig(), load()])
  } finally {
    saving.value = false
  }
}

async function onAccrue() {
  if (!data.value) return
  busy.value = true
  try {
    const res = await taxApi.accrueSurcharge(period.value)
    if (res.existing) {
      lastResult.value = {
        type: 'info',
        title: `本期附加税已计提：${res.message || '无需重复生成'}（凭证 ${res.voucher?.word}-${String(res.voucher?.voucherNo ?? 0).padStart(4, '0')}）`,
      }
      ElMessage.info('本期附加税已计提，无需重复生成')
    } else {
      lastResult.value = {
        type: 'success',
        title: `已生成附加税计提草稿凭证 ${res.voucher?.word}-${String(res.voucher?.voucherNo ?? 0).padStart(4, '0')}，合计 ${formatAmount(res.total)} 元（借 6403 / 贷 2221.05、2221.06、2221.07）`,
      }
      ElMessage.success('附加税计提凭证已生成（草稿）')
    }
    await load()
  } finally {
    busy.value = false
  }
}

async function onPay() {
  if (!data.value) return
  busy.value = true
  try {
    const res = await taxApi.paymentVoucher({
      period: String(period.value),
      includeVat: includeVat.value,
      includeSurcharge: includeSurcharge.value,
      bankAccountId: bankAccountId.value || undefined,
    })
    const rec = res.reconciliation
    lastResult.value = {
      type: rec?.matched ? 'success' : 'warning',
      title: `已生成缴税草稿凭证 ${res.voucher?.word}-${String(res.voucher?.voucherNo ?? 0).padStart(4, '0')}，凭证合计 ${formatAmount(rec?.voucherTotal)} 元；底稿应缴 ${formatAmount(rec?.basis?.totalPayable)} 元，差异 ${formatAmount(rec?.difference)} 元`,
    }
    ElMessage.success('缴税凭证草稿已生成')
    await load()
  } finally {
    busy.value = false
  }
}

watch(period, () => {
  lastResult.value = null
  load()
})

onMounted(async () => {
  await Promise.all([load(), loadConfig()])
  banks.value = await bankApi.options('bank').catch(() => [])
})
</script>

<style scoped>
.label { color: var(--el-text-color-regular); margin-right: 4px; }
.mb12 { margin-bottom: 12px; }
.mt12 { margin-top: 12px; }
.stat-card__label { font-size: 12px; color: var(--el-text-color-secondary); margin-bottom: 6px; }
.stat-card__value { font-size: 20px; font-weight: 600; }
.summary-line { display: flex; flex-wrap: wrap; gap: 20px; font-size: 13px; color: var(--el-text-color-regular); }
.section-title { font-size: 14px; font-weight: 600; margin-bottom: 8px; }
.action-row { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; margin-bottom: 12px; }
.config-form { max-width: 1200px; }
</style>
