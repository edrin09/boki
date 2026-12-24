<template>
  <div class="page">
    <div class="page-card">
      <div class="page-toolbar">
        <el-select v-model="dimension" style="width: 150px" placeholder="辅助核算维度" @change="onDimensionChange">
          <el-option v-for="d in basicStore.auxDimensions" :key="d.code" :label="d.name" :value="d.code" />
        </el-select>
        <el-select
          v-model="auxIds"
          multiple
          filterable
          clearable
          collapse-tags
          placeholder="全部辅助核算项"
          style="width: 200px"
        >
          <el-option
            v-for="item in auxOptions"
            :key="item.id"
            :label="item.code ? `${item.code} ${item.name}` : item.name"
            :value="item.id"
          />
        </el-select>
        <PeriodPicker v-model="startPeriod" width="140px" />
        <span class="sep">至</span>
        <PeriodPicker v-model="endPeriod" width="140px" />
        <el-select v-model="accountIds" multiple filterable clearable collapse-tags placeholder="全部科目" style="width: 220px">
          <el-option v-for="a in accountOptions" :key="a.id" :label="`${a.code} ${a.name}`" :value="a.id" />
        </el-select>
        <el-checkbox v-model="includeUnapproved" @change="load">含未审核</el-checkbox>
        <el-button type="primary" @click="load"><el-icon><Search /></el-icon>查询</el-button>
        <div class="page-toolbar__spacer" />
        <el-tag v-if="data" :type="balanced ? 'success' : 'danger'" size="default">
          <el-icon v-if="balanced"><CircleCheckFilled /></el-icon>
          <el-icon v-else><CircleCloseFilled /></el-icon>
          {{ balanced ? '借贷平衡' : '借贷不平' }}
        </el-tag>
      </div>

      <el-table v-loading="loading" :data="data?.rows ?? []" show-summary :summary-method="summaryMethod"
        empty-text="暂无辅助核算余额数据" :row-class-name="rowClassName">
        <el-table-column label="辅助核算项" min-width="200">
          <template #default="{ row }">
            <el-tag v-if="row.auxId === null" type="info" size="small">未指定</el-tag>
            <span v-else>{{ row.auxName }}</span>
          </template>
        </el-table-column>
        <el-table-column v-for="col in AMOUNT_COLS" :key="col.prop" :label="col.label" :width="col.width" align="right">
          <template #default="{ row }">
            <span :class="col.cls">{{ row[col.prop] ? formatAmount(row[col.prop]) : '' }}</span>
          </template>
        </el-table-column>
      </el-table>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { Search, CircleCheckFilled, CircleCloseFilled } from '@element-plus/icons-vue'
import { accountApi, booksApi } from '@/api'
import { currentPeriod, formatAmount } from '@/utils/format'
import PeriodPicker from '@/components/common/PeriodPicker.vue'
import { useBasicStore } from '@/stores/basic'

const basicStore = useBasicStore()

const AMOUNT_COLS = [
  { prop: 'openingDebit', label: '期初借方', width: 140, cls: 'amount amount--debit' },
  { prop: 'openingCredit', label: '期初贷方', width: 140, cls: 'amount amount--credit' },
  { prop: 'periodDebit', label: '本期借方', width: 140, cls: 'amount amount--debit' },
  { prop: 'periodCredit', label: '本期贷方', width: 140, cls: 'amount amount--credit' },
  { prop: 'closingDebit', label: '期末借方', width: 140, cls: 'amount amount--total amount--debit' },
  { prop: 'closingCredit', label: '期末贷方', width: 140, cls: 'amount amount--total amount--credit' },
]

const dimension = ref<string>('')
const auxIds = ref<string[]>([])
const auxOptions = computed(() => basicStore.auxOptions[dimension.value] ?? [])
const startPeriod = ref<number>(currentPeriod())
const endPeriod = ref<number>(currentPeriod())
const includeUnapproved = ref(false)
const accountIds = ref<string[]>([])
const accountOptions = ref<any[]>([])
const loading = ref(false)
const data = ref<any>(null)

const balanced = computed(() => {
  const t = data.value?.totals ?? {}
  return Number(t.periodDebit ?? 0) === Number(t.periodCredit ?? 0)
})

async function loadAccounts() {
  try {
    accountOptions.value = (await accountApi.options()) ?? []
  } catch {
    /* 接口异常时保留当前列表 */
  }
}

async function load() {
  if (!dimension.value) {
    data.value = null
    return
  }
  loading.value = true
  try {
    data.value = await booksApi.auxBalance({
      dimension: dimension.value,
      startPeriod: startPeriod.value,
      endPeriod: endPeriod.value,
      includeUnapproved: includeUnapproved.value ? true : undefined,
      accountIds: accountIds.value.length ? accountIds.value.join(',') : undefined,
      auxIds: auxIds.value.length ? auxIds.value.join(',') : undefined,
    })
  } finally {
    loading.value = false
  }
}

function onDimensionChange() {
  auxIds.value = []
  if (dimension.value) basicStore.loadAuxOptions(dimension.value).catch(() => {})
  load()
}

function summaryMethod({ columns }: any) {
  const totals = data.value?.totals ?? {}
  return columns.map((_col: any, index: number) => {
    if (index === 0) return '合计'
    const amountCol = AMOUNT_COLS[index - 1]
    if (amountCol) return formatAmount(totals[amountCol.prop] ?? 0)
    return ''
  })
}

function rowClassName({ row }: any) {
  return row?.auxId === null ? 'row--unspecified' : ''
}

watch([startPeriod, endPeriod, accountIds, auxIds], load)
onMounted(async () => {
  await Promise.all([loadAccounts(), basicStore.loadAuxDimensions()])
  dimension.value = basicStore.auxDimensions[0]?.code ?? ''
  load()
})
</script>

<style scoped lang="scss">
.sep {
  color: var(--app-text-secondary);
  margin: 0 4px;
}
:deep(.row--unspecified) {
  color: var(--el-text-color-secondary);
}
</style>
