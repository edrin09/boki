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
        <el-tag v-if="data && data.comparable" :type="data.mismatched ? 'danger' : 'success'" size="default">
          <el-icon v-if="!data.mismatched"><CircleCheckFilled /></el-icon>
          <el-icon v-else><CircleCloseFilled /></el-icon>
          {{ data.mismatched ? `${data.mismatched} 个科目年初数与上年年末不一致` : '年初数与上年年末一致' }}
        </el-tag>
        <el-button @click="onExport"><el-icon><Download /></el-icon>导出</el-button>
      </div>

      <el-alert
        v-if="data && !data.comparable"
        type="info"
        :closable="false"
        show-icon
        class="check-alert"
        :title="`${data.prevFiscalYear} 年度没有任何期初余额或已审核凭证，无法作为比对基准（新账套第一年属于正常情况）`"
      />

      <el-table
        v-loading="loading"
        :data="data?.rows ?? []"
        show-summary
        :summary-method="summaryMethod"
        :row-class-name="rowClassName"
        empty-text="暂无可比对数据"
      >
        <el-table-column prop="code" label="科目编码" width="120" />
        <el-table-column prop="name" label="科目名称" min-width="200" />
        <el-table-column label="年初借方" width="150" align="right">
          <template #default="{ row }">
            <span class="amount amount--debit">{{ row.beginDebit ? formatAmount(row.beginDebit) : '' }}</span>
          </template>
        </el-table-column>
        <el-table-column label="年初贷方" width="150" align="right">
          <template #default="{ row }">
            <span class="amount amount--credit">{{ row.beginCredit ? formatAmount(row.beginCredit) : '' }}</span>
          </template>
        </el-table-column>
        <el-table-column :label="`${prevYearLabel}年末借方`" width="150" align="right">
          <template #default="{ row }">
            <span class="amount amount--debit">{{ row.prevCloseDebit ? formatAmount(row.prevCloseDebit) : '' }}</span>
          </template>
        </el-table-column>
        <el-table-column :label="`${prevYearLabel}年末贷方`" width="150" align="right">
          <template #default="{ row }">
            <span class="amount amount--credit">{{ row.prevCloseCredit ? formatAmount(row.prevCloseCredit) : '' }}</span>
          </template>
        </el-table-column>
        <el-table-column label="差异借方" width="150" align="right">
          <template #default="{ row }">
            <span class="amount amount--total">{{ row.diffDebit ? formatAmount(row.diffDebit) : '' }}</span>
          </template>
        </el-table-column>
        <el-table-column label="差异贷方" width="150" align="right">
          <template #default="{ row }">
            <span class="amount amount--total">{{ row.diffCredit ? formatAmount(row.diffCredit) : '' }}</span>
          </template>
        </el-table-column>
        <el-table-column label="比对结果" width="110" align="center" fixed="right">
          <template #default="{ row }">
            <el-tag :type="row.matched ? 'success' : 'danger'" size="small">
              {{ row.matched ? '一致' : '不一致' }}
            </el-tag>
          </template>
        </el-table-column>
      </el-table>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ElMessage } from 'element-plus'
import { Search, Download, CircleCheckFilled, CircleCloseFilled } from '@element-plus/icons-vue'
import { booksApi } from '@/api'
import { formatAmount } from '@/utils/format'
import { exportExcel } from '@/utils/export'

interface CompareRow {
  accountId: string
  code: string
  name: string
  beginDebit: number
  beginCredit: number
  prevCloseDebit: number
  prevCloseCredit: number
  diffDebit: number
  diffCredit: number
  matched: boolean
}

interface CompareResult {
  comparable: boolean
  fiscalYear: number
  prevFiscalYear: number
  rows: CompareRow[]
  mismatched?: number
  totals?: {
    beginDebit: number
    beginCredit: number
    prevCloseDebit: number
    prevCloseCredit: number
    diffDebit: number
    diffCredit: number
  }
}

const fiscalYear = ref<string>(String(new Date().getFullYear()))
const loading = ref(false)
const data = ref<CompareResult | null>(null)

const prevYearLabel = computed(() => `${data.value?.prevFiscalYear ?? Number(fiscalYear.value) - 1} 年`)

function rowClassName({ row }: { row: CompareRow }) {
  return row.matched ? '' : 'row--mismatch'
}

async function load() {
  if (!fiscalYear.value) return
  loading.value = true
  try {
    data.value = await booksApi.yearBeginCompare({ fiscalYear: Number(fiscalYear.value) })
  } finally {
    loading.value = false
  }
}

function summaryMethod({ columns }: any) {
  const totals = data.value?.totals
  return columns.map((_col: any, index: number) => {
    if (index === 0) return '合计'
    if (!totals) return ''
    const key = [
      'beginDebit',
      'beginCredit',
      'prevCloseDebit',
      'prevCloseCredit',
      'diffDebit',
      'diffCredit',
    ][index - 1]
    if (!key) return ''
    const value = Number(totals[key as keyof typeof totals] ?? 0)
    return value ? formatAmount(value) : ''
  })
}

function onExport() {
  if (!data.value?.rows?.length) {
    ElMessage.warning('请先查询数据')
    return
  }
  exportExcel({
    filename: `年初数比对_${data.value.fiscalYear}.xlsx`,
    sheetName: '年初数比对',
    title: `${data.value.fiscalYear} 年年初数与 ${data.value.prevFiscalYear} 年年末数比对`,
    subtitle: data.value.mismatched ? `不一致 ${data.value.mismatched} 个科目` : '全部一致',
    columns: [
      { title: '科目编码', prop: 'code', width: 12 },
      { title: '科目名称', prop: 'name', width: 26 },
      { title: '年初借方', prop: 'beginDebit', width: 16, amount: true },
      { title: '年初贷方', prop: 'beginCredit', width: 16, amount: true },
      { title: '上年年末借方', prop: 'prevCloseDebit', width: 16, amount: true },
      { title: '上年年末贷方', prop: 'prevCloseCredit', width: 16, amount: true },
      { title: '差异借方', prop: 'diffDebit', width: 16, amount: true },
      { title: '差异贷方', prop: 'diffCredit', width: 16, amount: true },
      {
        title: '比对结果',
        prop: 'matched',
        width: 12,
        format: (r: CompareRow) => (r.matched ? '一致' : '不一致'),
      },
    ],
    rows: data.value.rows,
    summary: data.value.totals,
  })
  ElMessage.success('导出成功')
}

onMounted(load)
</script>

<style scoped lang="scss">
.label {
  color: var(--app-text-secondary);
}

.check-alert {
  margin-bottom: 8px;
}

:deep(.row--mismatch) {
  background: var(--el-color-danger-light-9);
}
</style>
