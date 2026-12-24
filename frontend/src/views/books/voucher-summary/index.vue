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
        <el-tag v-if="data" :type="data.totals?.balanced ? 'success' : 'danger'" size="default">
          <el-icon v-if="data.totals?.balanced"><CircleCheckFilled /></el-icon>
          <el-icon v-else><CircleCloseFilled /></el-icon>
          {{ data.totals?.balanced ? '借贷平衡' : '借贷不平' }}
        </el-tag>
      </div>

      <el-table v-loading="loading" :data="data?.rows ?? []" show-summary :summary-method="summaryMethod"
        empty-text="暂无凭证数据">
        <el-table-column label="凭证字" width="100" align="center">
          <template #default="{ row }">{{ row.word }}字</template>
        </el-table-column>
        <el-table-column label="凭证号范围" width="150" align="center">
          <template #default="{ row }">
            {{ row.voucherNoFrom === row.voucherNoTo ? row.voucherNoFrom : `${row.voucherNoFrom} - ${row.voucherNoTo}` }}
          </template>
        </el-table-column>
        <el-table-column prop="voucherCount" label="凭证张数" width="110" align="right" />
        <el-table-column prop="entryCount" label="分录数" width="110" align="right" />
        <el-table-column label="借方合计" width="170" align="right">
          <template #default="{ row }">
            <span class="amount amount--debit">{{ row.debitTotal ? formatAmount(row.debitTotal) : '' }}</span>
          </template>
        </el-table-column>
        <el-table-column label="贷方合计" width="170" align="right">
          <template #default="{ row }">
            <span class="amount amount--credit">{{ row.creditTotal ? formatAmount(row.creditTotal) : '' }}</span>
          </template>
        </el-table-column>
      </el-table>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import { Search, CircleCheckFilled, CircleCloseFilled } from '@element-plus/icons-vue'
import { booksApi } from '@/api'
import { currentPeriod, formatAmount } from '@/utils/format'
import PeriodPicker from '@/components/common/PeriodPicker.vue'

const startPeriod = ref<number>(currentPeriod())
const endPeriod = ref<number>(currentPeriod())
const includeUnapproved = ref(false)
const loading = ref(false)
const data = ref<any>(null)

async function load() {
  loading.value = true
  try {
    data.value = await booksApi.voucherSummary({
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
    if (index === 2) return String(totals.voucherCount ?? 0)
    if (index === 3) return String(totals.entryCount ?? 0)
    if (index === 4) return formatAmount(totals.debitTotal ?? 0)
    if (index === 5) return formatAmount(totals.creditTotal ?? 0)
    return ''
  })
}

watch([startPeriod, endPeriod], load)
onMounted(load)
</script>

<style scoped lang="scss">
.sep {
  color: var(--app-text-secondary);
  margin: 0 4px;
}
</style>
