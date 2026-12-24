<template>
  <div class="page">
    <div class="page-card">
      <div class="page-toolbar">
        <PeriodPicker v-model="startPeriod" width="140px" />
        <span class="sep">至</span>
        <PeriodPicker v-model="endPeriod" width="140px" />
        <el-checkbox v-model="includeUnapproved" @change="load">含未审核</el-checkbox>
        <el-button type="primary" @click="load"><el-icon><Search /></el-icon>查询</el-button>
        <div class="page-toolbar__spacer" />
        <el-tag v-if="data" :type="data.balanced ? 'success' : 'danger'" size="default">
          <el-icon v-if="data.balanced"><CircleCheckFilled /></el-icon>
          <el-icon v-else><CircleCloseFilled /></el-icon>
          {{ balanceText }}
        </el-tag>
        <el-button @click="onExport"><el-icon><Download /></el-icon>导出</el-button>
        <el-button :loading="printing" @click="onPrint"><el-icon><Printer /></el-icon>打印 PDF</el-button>
      </div>

      <el-alert v-if="data && !data.balanced" type="warning" :closable="false" show-icon class="check-alert">
        <template #title>
          <span v-if="!data.checks?.debitCredit?.pass">
            借贷不平：借方 {{ formatAmount(data.checks.debitCredit.debitTotal) }} / 贷方
            {{ formatAmount(data.checks.debitCredit.creditTotal) }}，差额
            {{ formatAmount(data.checks.debitCredit.difference) }}
          </span>
          <span v-else-if="!data.checks?.equation?.pass">
            会计恒等式不平：资产 {{ formatAmount(data.checks.equation.assets) }} + 成本
            {{ formatAmount(data.checks.equation.cost ?? 0) }} − 负债
            {{ formatAmount(data.checks.equation.liabilities) }} − 权益
            {{ formatAmount(data.checks.equation.equity) }} − 损益
            {{ formatAmount(data.checks.equation.profit) }} = 差额
            {{ formatAmount(data.checks.equation.difference) }}
          </span>
          <span v-else>
            方向异常科目 {{ data.checks?.direction?.abnormalRows?.length ?? 0 }} 个：余额出现在科目的反方向
          </span>
        </template>
      </el-alert>

      <el-table v-loading="loading" :data="data?.rows ?? []" show-summary :summary-method="summaryMethod"
        :row-class-name="rowClassName" empty-text="暂无发生额数据">
        <el-table-column prop="code" label="科目编码" width="120" />
        <el-table-column prop="name" label="科目名称" min-width="200" />
        <el-table-column label="类别" width="110">
          <template #default="{ row }">
            <el-tag :type="CATEGORY_TAG_TYPE[row.category]" size="small">
              {{ CATEGORY_LABELS[row.category] }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column label="期初借方" width="150" align="right">
          <template #default="{ row }">
            <span class="amount amount--debit">{{ row.openingDebit ? formatAmount(row.openingDebit) : '' }}</span>
          </template>
        </el-table-column>
        <el-table-column label="期初贷方" width="150" align="right">
          <template #default="{ row }">
            <span class="amount amount--credit">{{ row.openingCredit ? formatAmount(row.openingCredit) : '' }}</span>
          </template>
        </el-table-column>
        <el-table-column label="本期借方" width="150" align="right">
          <template #default="{ row }">
            <span class="amount amount--debit">{{ row.periodDebit ? formatAmount(row.periodDebit) : '' }}</span>
          </template>
        </el-table-column>
        <el-table-column label="本期贷方" width="150" align="right">
          <template #default="{ row }">
            <span class="amount amount--credit">{{ row.periodCredit ? formatAmount(row.periodCredit) : '' }}</span>
          </template>
        </el-table-column>
        <el-table-column label="期末借方" width="150" align="right">
          <template #default="{ row }">
            <span class="amount amount--total amount--debit">{{ row.closingDebit ? formatAmount(row.closingDebit) : '' }}</span>
          </template>
        </el-table-column>
        <el-table-column label="期末贷方" width="150" align="right">
          <template #default="{ row }">
            <span class="amount amount--total amount--credit">{{ row.closingCredit ? formatAmount(row.closingCredit) : '' }}</span>
          </template>
        </el-table-column>
      </el-table>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { Search, Download, Printer, CircleCheckFilled, CircleCloseFilled } from '@element-plus/icons-vue'
import { booksApi } from '@/api'
import { currentPeriod, formatAmount, periodLabel, CATEGORY_LABELS, CATEGORY_TAG_TYPE } from '@/utils/format'
import { exportExcel } from '@/utils/export'
import PeriodPicker from '@/components/common/PeriodPicker.vue'

const startPeriod = ref<number>(currentPeriod())
const endPeriod = ref<number>(currentPeriod())
const includeUnapproved = ref(false)
const loading = ref(false)
const printing = ref(false)
const data = ref<any>(null)

const balanceText = computed(() => {
  if (!data.value) return ''
  if (data.value.balanced) return '三项校验全部通过'
  const checks = data.value.checks ?? {}
  if (!checks.debitCredit?.pass) return `借贷不平，差额 ${formatAmount(checks.debitCredit?.difference ?? 0)}`
  if (!checks.equation?.pass) return `会计恒等式不平，差额 ${formatAmount(checks.equation?.difference ?? 0)}`
  return `${checks.direction?.abnormalRows?.length ?? 0} 个科目方向异常`
})

function rowClassName({ row }: any) {
  return row.abnormal ? 'row--abnormal' : ''
}

async function load() {
  loading.value = true
  try {
    data.value = await booksApi.trialBalance({
      startPeriod: startPeriod.value,
      endPeriod: endPeriod.value,
      includeUnapproved: includeUnapproved.value ? true : undefined,
    })
  } finally {
    loading.value = false
  }
}

function summaryMethod({ columns }: any) {
  const totals = data.value?.totals ?? {}
  return columns.map((_col: any, index: number) => {
    if (index === 0) return '合计'
    if (index <= 2) return ''
    const key = [
      'openingDebit',
      'openingCredit',
      'periodDebit',
      'periodCredit',
      'closingDebit',
      'closingCredit',
    ][index - 3]
    const value = Number(totals?.[key] ?? 0)
    return value ? formatAmount(value) : ''
  })
}

watch([startPeriod, endPeriod], load)

async function onPrint() {
  printing.value = true
  try {
    await booksApi.printPdf({
      kind: 'trial-balance',
      startPeriod: startPeriod.value,
      endPeriod: endPeriod.value,
      includeUnapproved: includeUnapproved.value ? true : undefined,
    }, `试算平衡表_${endPeriod.value}.pdf`)
  } finally {
    printing.value = false
  }
}

function onExport() {
  if (!data.value?.rows?.length) {
    ElMessage.warning('请先查询数据')
    return
  }
  exportExcel({
    filename: `试算平衡表_${endPeriod.value}.xlsx`,
    sheetName: '试算平衡表',
    title: '试算平衡表',
    subtitle: `期间：${periodLabel(startPeriod.value)} 至 ${periodLabel(endPeriod.value)}`,
    columns: [
      { title: '科目编码', prop: 'code', width: 12 },
      { title: '科目名称', prop: 'name', width: 26 },
      { title: '类别', prop: 'category', width: 12, format: (r) => CATEGORY_LABELS[r.category] ?? '' },
      { title: '期初借方', prop: 'openingDebit', width: 16, amount: true },
      { title: '期初贷方', prop: 'openingCredit', width: 16, amount: true },
      { title: '本期借方', prop: 'periodDebit', width: 16, amount: true },
      { title: '本期贷方', prop: 'periodCredit', width: 16, amount: true },
      { title: '期末借方', prop: 'closingDebit', width: 16, amount: true },
      { title: '期末贷方', prop: 'closingCredit', width: 16, amount: true },
    ],
    rows: data.value.rows,
    summary: data.value.totals,
  })
  ElMessage.success('导出成功')
}

onMounted(load)
</script>

<style scoped lang="scss">
.sep {
  color: var(--app-text-secondary);
  margin: 0 4px;
}

.check-alert {
  margin-bottom: 8px;
}

:deep(.row--abnormal) {
  background: var(--el-color-danger-light-9);
}
</style>
