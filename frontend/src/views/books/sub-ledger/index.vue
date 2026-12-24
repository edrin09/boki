<template>
  <div class="page">
    <div class="page-card">
      <div class="page-toolbar">
        <el-select v-model="accountId" filterable placeholder="选择会计科目" style="width: 280px" @change="load">
          <el-option
            v-for="acc in accountOptions"
            :key="acc.id"
            :label="`${acc.code} ${acc.fullName}`"
            :value="acc.id"
          />
        </el-select>
        <PeriodPicker v-model="startPeriod" width="140px" />
        <span class="sep">至</span>
        <PeriodPicker v-model="endPeriod" width="140px" />
        <el-select
          v-for="d in basicStore.auxDimensions"
          :key="d.code"
          v-model="auxFilters[d.code]"
          clearable
          filterable
          :placeholder="d.name"
          style="width: 150px"
          @change="load"
        >
          <el-option
            v-for="item in basicStore.auxOptions[d.code] ?? []"
            :key="item.id"
            :label="item.code ? `${item.code} ${item.name}` : item.name"
            :value="item.id"
          />
        </el-select>
        <el-button type="primary" @click="load"><el-icon><Search /></el-icon>查询</el-button>
        <div class="page-toolbar__spacer" />
        <el-button @click="onExport"><el-icon><Download /></el-icon>导出</el-button>
      </div>

      <el-table v-loading="loading" :data="groups" empty-text="暂无数据">
        <el-table-column type="expand">
          <template #default="{ row }">
            <el-table :data="row.entries ?? []" size="small" border>
              <el-table-column prop="voucherDate" label="日期" width="110" />
              <el-table-column label="凭证号" width="110">
                <template #default="scope">
                  {{ scope.row.word }} {{ String(scope.row.voucherNo).padStart(4, '0') }}
                </template>
              </el-table-column>
              <el-table-column prop="summary" label="摘要" min-width="180" />
              <el-table-column label="借方" width="130" align="right">
                <template #default="scope">
                  <span class="amount amount--debit">{{ scope.row.debit ? formatAmount(scope.row.debit) : '' }}</span>
                </template>
              </el-table-column>
              <el-table-column label="贷方" width="130" align="right">
                <template #default="scope">
                  <span class="amount amount--credit">{{ scope.row.credit ? formatAmount(scope.row.credit) : '' }}</span>
                </template>
              </el-table-column>
              <el-table-column label="余额" width="140" align="right">
                <template #default="scope">
                  <span class="amount amount--total">{{ formatAmount(scope.row.balance) }}</span>
                </template>
              </el-table-column>
            </el-table>
          </template>
        </el-table-column>
        <el-table-column
          v-for="d in displayDimensions"
          :key="d.code"
          :label="d.name"
          :min-width="d.code === 'partner' ? 150 : 130"
        >
          <template #default="{ row }">{{ auxNameOf(row, d.code) }}</template>
        </el-table-column>
        <el-table-column label="期初借方" width="140" align="right">
          <template #default="{ row }">
            <span class="amount amount--debit">{{ row.openingDebit ? formatAmount(row.openingDebit) : '' }}</span>
          </template>
        </el-table-column>
        <el-table-column label="期初贷方" width="140" align="right">
          <template #default="{ row }">
            <span class="amount amount--credit">{{ row.openingCredit ? formatAmount(row.openingCredit) : '' }}</span>
          </template>
        </el-table-column>
        <el-table-column label="本期借方" width="140" align="right">
          <template #default="{ row }">
            <span class="amount amount--debit">{{ row.periodDebit ? formatAmount(row.periodDebit) : '' }}</span>
          </template>
        </el-table-column>
        <el-table-column label="本期贷方" width="140" align="right">
          <template #default="{ row }">
            <span class="amount amount--credit">{{ row.periodCredit ? formatAmount(row.periodCredit) : '' }}</span>
          </template>
        </el-table-column>
        <el-table-column label="期末余额" width="150" align="right">
          <template #default="{ row }">
            <span class="amount amount--total">
              {{ formatAmount(row.closingDebit || row.closingCredit) }}
            </span>
          </template>
        </el-table-column>
      </el-table>

      <div v-if="totals" class="totals">
        <span>期初借方：<b class="amount amount--debit">{{ formatAmount(totals.openingDebit) }}</b></span>
        <span>期初贷方：<b class="amount amount--credit">{{ formatAmount(totals.openingCredit) }}</b></span>
        <span>本期借方：<b class="amount amount--debit">{{ formatAmount(totals.periodDebit) }}</b></span>
        <span>本期贷方：<b class="amount amount--credit">{{ formatAmount(totals.periodCredit) }}</b></span>
        <span>
          期末余额：<b class="amount amount--total">{{ formatAmount(totals.closingDebit || totals.closingCredit) }}</b>
        </span>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { Search, Download } from '@element-plus/icons-vue'
import { accountApi, booksApi } from '@/api'
import { currentPeriod, formatAmount, periodLabel } from '@/utils/format'
import { exportExcel } from '@/utils/export'
import { useBasicStore } from '@/stores/basic'
import PeriodPicker from '@/components/common/PeriodPicker.vue'

const basicStore = useBasicStore()

const accountId = ref('')
/** 通用维度筛选：code -> valueId */
const auxFilters = reactive<Record<string, string>>({})
const startPeriod = ref<number>(currentPeriod())
const endPeriod = ref<number>(currentPeriod())
const loading = ref(false)

const accountOptions = ref<any[]>([])
const groups = ref<any[]>([])
const totals = ref<any>(null)

function defName(code: string): string {
  return basicStore.auxDimensions.find((d) => d.code === code)?.name ?? code
}

/** 列：已启用维度 + 查询结果里出现的历史维度（停用/移除后仍可读） */
const displayDimensions = computed(() => {
  const list = basicStore.auxDimensions.map((d) => ({ code: d.code, name: d.name }))
  const known = new Set(list.map((d) => d.code))
  for (const g of groups.value) {
    for (const code of Object.keys(g.auxNames ?? {})) {
      if (!known.has(code)) {
        known.add(code)
        list.push({ code, name: defName(code) })
      }
    }
  }
  return list
})

function auxNameOf(row: any, code: string): string {
  return row.auxNames?.[code] || (code === 'partner' ? '（无）' : '-')
}

async function load() {
  if (!accountId.value) {
    ElMessage.warning('请先选择会计科目')
    return
  }
  loading.value = true
  try {
    const aux = Object.entries(auxFilters)
      .filter(([, value]) => !!value)
      .map(([code, value]) => `${code}:${value}`)
      .join(',')
    const res = await booksApi.subLedger({
      accountId: accountId.value,
      startPeriod: startPeriod.value,
      endPeriod: endPeriod.value,
      aux: aux || undefined,
    })
    groups.value = res.groups ?? []
    totals.value = res.totals
  } finally {
    loading.value = false
  }
}

watch([startPeriod, endPeriod], load)

function onExport() {
  if (!groups.value.length) {
    ElMessage.warning('请先查询数据')
    return
  }
  const dims = displayDimensions.value
  const rows = groups.value.map((g) => {
    const row: Record<string, any> = {
      openingDebit: g.openingDebit,
      openingCredit: g.openingCredit,
      periodDebit: g.periodDebit,
      periodCredit: g.periodCredit,
      closing: g.closingDebit || g.closingCredit,
    }
    for (const d of dims) row[`aux_${d.code}`] = auxNameOf(g, d.code)
    return row
  })
  exportExcel({
    filename: `明细账_${accountId.value}_${endPeriod.value}.xlsx`,
    sheetName: '明细账',
    title: `明细账 - ${accountOptions.value.find((a) => a.id === accountId.value)?.fullName ?? ''}`,
    subtitle: `期间：${periodLabel(startPeriod.value)} 至 ${periodLabel(endPeriod.value)}`,
    columns: [
      ...dims.map((d) => ({ title: d.name, prop: `aux_${d.code}`, width: d.code === 'partner' ? 18 : 14 })),
      { title: '期初借方', prop: 'openingDebit', width: 15, amount: true },
      { title: '期初贷方', prop: 'openingCredit', width: 15, amount: true },
      { title: '本期借方', prop: 'periodDebit', width: 15, amount: true },
      { title: '本期贷方', prop: 'periodCredit', width: 15, amount: true },
      { title: '期末余额', prop: 'closing', width: 15, amount: true },
    ],
    rows,
  })
  ElMessage.success('导出成功')
}

onMounted(async () => {
  accountOptions.value = await accountApi.options()
  await basicStore.loadAuxDimensions()
  if (accountOptions.value.length) {
    accountId.value = accountOptions.value[0].id
    load()
  }
})
</script>

<style scoped lang="scss">
.sep {
  color: var(--app-text-secondary);
  margin: 0 4px;
}

.totals {
  display: flex;
  flex-wrap: wrap;
  gap: 20px;
  padding: 10px 12px;
  margin-top: 12px;
  background: #f8fafc;
  border-radius: 6px;
  font-size: 13px;
  color: var(--app-text-secondary);
}
</style>