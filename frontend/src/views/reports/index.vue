<template>
  <div class="page">
    <div class="page-card">
      <div class="page-toolbar">
        <template v-if="!isMonthly && !isArchive">
          <span class="label">{{ isCashFlow || isProfitLoss ? '期间' : '报表期间' }}</span>
          <PeriodPicker v-if="isCashFlow || isProfitLoss" v-model="startPeriod" width="140px" />
          <span v-if="isCashFlow || isProfitLoss" class="sep">至</span>
          <PeriodPicker v-model="endPeriod" width="140px" />
          <el-checkbox v-model="includeUnapproved">含未审凭证</el-checkbox>
          <el-button type="primary" @click="load"><el-icon><Search /></el-icon>查询</el-button>
          <div class="page-toolbar__spacer" />
          <el-button :loading="exporting === 'xlsx'" @click="onExport('xlsx')"><el-icon><Download /></el-icon>正式导出 XLSX</el-button>
          <el-button :loading="exporting === 'pdf'" @click="onExport('pdf')"><el-icon><Download /></el-icon>正式导出 PDF</el-button>
        </template>
        <template v-else-if="isMonthly">
          <span class="label">结账期间</span>
          <PeriodPicker v-model="endPeriod" width="140px" />
          <el-button type="primary" @click="loadMonthly"><el-icon><Search /></el-icon>检查</el-button>
        </template>
        <template v-else>
          <span class="label">归档年度</span>
          <el-input-number v-model="fiscalYear" :min="1990" :max="2999" controls-position="right" style="width: 140px" />
          <el-button type="primary" :loading="archiving" @click="onGenerateArchive">生成年度归档包</el-button>
          <el-upload :show-file-list="false" :auto-upload="false" accept=".zip" :on-change="onPickArchive">
            <el-button><el-icon><Upload /></el-icon>导入查阅归档包</el-button>
          </el-upload>
        </template>
      </div>

      <!-- ==================== 法定报表 ==================== -->
      <div v-if="!isMonthly && !isArchive" v-loading="loading">
        <template v-if="reportType === 'balance-sheet' && report">
          <div class="report-head">
            <h2>资产负债表</h2>
            <div>编制单位：{{ report.unit || '—' }}　期间：{{ report.period }}　单位：元</div>
            <el-tag :type="report.balanced ? 'success' : 'danger'">{{ report.balanced ? '已平衡' : '不平衡，差额 ' + fmt(report.difference) }}</el-tag>
          </div>
          <div v-for="sec in report.sections || []" :key="sec.key" class="report-block">
            <h4>{{ sec.title }}</h4>
            <el-table :data="sec.lines || []" size="small" border>
              <el-table-column prop="code" label="项目编码" width="120" />
              <el-table-column prop="name" label="项目" min-width="200" />
              <el-table-column label="金额" width="180" align="right"><template #default="{ row }">{{ fmt(row.amount) }}</template></el-table-column>
            </el-table>
            <div class="report-total">合计：{{ fmt(sec.total) }}</div>
          </div>
        </template>

        <template v-if="reportType === 'profit-loss' && report">
          <div class="report-head">
            <h2>利润表</h2>
            <div>{{ report.startDate }} 至 {{ report.endDate }}　单位：元</div>
            <el-tag v-if="report.hasUnmapped" type="danger">存在未映射损益类一级科目，暂不可标记已出表</el-tag>
            <el-tag v-else-if="report.issue?.issued" type="success">已出表</el-tag>
          </div>
          <el-alert v-if="report.hasUnmapped" type="error" :closable="false" class="mb12" title="未映射损益类一级科目">
            <div v-for="u in report.unmappedAccounts || []" :key="u.code">{{ u.code }} {{ u.name }}（本期 {{ fmt(u.current) }} / 累计 {{ fmt(u.yearToDate) }}）</div>
          </el-alert>
          <el-table :data="(report.layerRows || []).map(toProfitRow)" size="small" border>
            <el-table-column prop="title" label="项目" min-width="220" />
            <el-table-column label="本期金额" align="right"><template #default="{ row }">{{ fmt(row.current) }}</template></el-table-column>
            <el-table-column label="上年同期" align="right"><template #default="{ row }">{{ fmt(row.priorSamePeriod) }}</template></el-table-column>
            <el-table-column label="本年累计" align="right"><template #default="{ row }">{{ fmt(row.ytd) }}</template></el-table-column>
            <el-table-column label="上年累计" align="right"><template #default="{ row }">{{ fmt(row.priorYtd) }}</template></el-table-column>
          </el-table>
        </template>

        <template v-if="reportType === 'cash-flow' && report">
          <div class="report-head">
            <h2>现金流量表</h2>
            <div>{{ report.startDate }} 至 {{ report.endDate }}　单位：元</div>
            <el-tag :type="report.balanced ? 'success' : 'danger'">{{ report.balanced ? '现金净增加额勾稽一致' : '现金净增加额不一致，差额 ' + fmt(report.difference) }}</el-tag>
          </div>
          <el-alert v-if="report.anomalyCount > 0" type="warning" :closable="false" class="mb12" :title="'分类异常 ' + report.anomalyCount + ' 条'">
            <div v-for="(a, i) in report.anomalies || []" :key="i">{{ a.severity }}：{{ a.message }}</div>
          </el-alert>
          <el-alert v-if="report.reconciliation && !report.reconciliation.reconciled" type="error" :closable="false" class="mb12" :title="'直接法经营活动净额与间接法不勾稽，差异 ' + fmt(report.reconciliation.difference)" />
          <el-alert v-if="report.reconciliation && !report.reconciliation.netProfitMatched" type="error" :closable="false" class="mb12" :title="'账簿净利润与利润表净利润不一致，差异 ' + fmt(report.reconciliation.differenceProfit)" />
          <h4>一、直接法</h4>
          <el-table :data="directRows" size="small" border>
            <el-table-column prop="section" label="活动类别" width="140" />
            <el-table-column prop="title" label="项目" min-width="220" />
            <el-table-column label="流入" align="right"><template #default="{ row }">{{ fmt(row.inflow) }}</template></el-table-column>
            <el-table-column label="流出" align="right"><template #default="{ row }">{{ fmt(row.outflow) }}</template></el-table-column>
            <el-table-column label="净额" align="right"><template #default="{ row }">{{ fmt(row.net) }}</template></el-table-column>
          </el-table>
          <h4 class="mt12">二、间接法调节表</h4>
          <el-table :data="indirectRows" size="small" border>
            <el-table-column prop="title" label="项目" min-width="260" />
            <el-table-column label="金额" align="right"><template #default="{ row }">{{ fmt(row.amount) }}</template></el-table-column>
          </el-table>
          <div class="report-total">期初现金 {{ fmt(report.openingBalance) }}　期末现金 {{ fmt(report.closingBalance) }}　现金净增加额 {{ fmt(report.netIncrease) }}</div>
        </template>

        <!-- GAP-16 附注维护与勾稽 -->
        <div v-if="!isMonthly && !isArchive" class="notes-block">
          <div class="report-head">
            <h3>报表附注（{{ reportLabel }} · {{ endPeriod }}）</h3>
            <el-button type="primary" size="small" @click="openNoteDialog()"><el-icon><Plus /></el-icon>新增附注</el-button>
            <el-button size="small" @click="loadReconcile">重新勾稽</el-button>
            <el-tag v-if="reconcile" :type="reconcile.consistent ? 'success' : 'danger'">
              {{ reconcile.consistent ? '附注与主表勾稽一致' : '勾稽告警 ' + reconcile.alertCount + ' 条' }}
            </el-tag>
          </div>
          <el-alert v-if="reconcile && reconcile.alertCount > 0" type="warning" :closable="false" class="mb12" title="勾稽差异与告警">
            <div v-for="(a, i) in reconcile.alerts" :key="i">{{ a.message }}</div>
          </el-alert>
          <el-table :data="notes" size="small" border empty-text="暂无附注">
            <el-table-column prop="noteCode" label="附注编码" width="110" />
            <el-table-column prop="title" label="标题" min-width="160" />
            <el-table-column prop="content" label="内容" min-width="220" show-overflow-tooltip />
            <el-table-column prop="refItemCode" label="引用项目" width="140" />
            <el-table-column label="附注金额" width="130" align="right"><template #default="{ row }">{{ row.refAmount === null || row.refAmount === undefined ? '—' : fmt(row.refAmount) }}</template></el-table-column>
            <el-table-column label="操作" width="150">
              <template #default="{ row }">
                <el-button link type="primary" @click="openNoteDialog(row)">编辑</el-button>
                <el-button link type="danger" @click="onDeleteNote(row)">删除</el-button>
              </template>
            </el-table-column>
          </el-table>
          <el-table v-if="reconcile && reconcile.items?.length" :data="reconcile.items" size="small" border class="mt12">
            <el-table-column prop="noteCode" label="附注" width="110" />
            <el-table-column prop="refItemTitle" label="主表项目" min-width="180" />
            <el-table-column label="附注金额" width="140" align="right"><template #default="{ row }">{{ fmt(row.refAmount) }}</template></el-table-column>
            <el-table-column label="主表金额" width="140" align="right"><template #default="{ row }">{{ fmt(row.mainAmount) }}</template></el-table-column>
            <el-table-column label="差异" width="140" align="right"><template #default="{ row }">{{ fmt(row.difference) }}</template></el-table-column>
            <el-table-column label="状态" width="110"><template #default="{ row }"><el-tag size="small" :type="row.status === 'matched' ? 'success' : row.status === 'mismatch' ? 'danger' : 'warning'">{{ row.status }}</el-tag></template></el-table-column>
          </el-table>
        </div>
      </div>

      <!-- ==================== 月度结账检查 ==================== -->
      <div v-if="isMonthly" v-loading="loading">
        <template v-if="monthly">
          <el-alert :type="monthly.ready ? 'success' : 'warning'" :closable="false" class="mb12" :title="monthly.ready ? '结账检查通过，无待处理事项' : '待处理事项 ' + (monthly.issues?.length || 0) + ' 项'">
            <div v-for="(it, i) in monthly.issues || []" :key="i">{{ it }}</div>
          </el-alert>
          <el-descriptions :column="3" border size="small">
            <el-descriptions-item label="期间">{{ monthly.period }}</el-descriptions-item>
            <el-descriptions-item label="未审核凭证">{{ monthly.checks?.unapprovedVouchers ?? 0 }}</el-descriptions-item>
            <el-descriptions-item label="待确认票据">{{ monthly.checks?.pendingReceipts ?? 0 }}</el-descriptions-item>
            <el-descriptions-item label="未发放工资单">{{ monthly.checks?.openPayrolls ?? 0 }}</el-descriptions-item>
            <el-descriptions-item label="未审报销单">{{ monthly.checks?.unapprovedExpenseClaims ?? 0 }}</el-descriptions-item>
            <el-descriptions-item label="待生成固定费用">{{ monthly.checks?.pendingFixedExpenses ?? 0 }}</el-descriptions-item>
            <el-descriptions-item label="资产总计">{{ fmt(monthly.report?.balanceSheet?.totalAssets) }}</el-descriptions-item>
            <el-descriptions-item label="净利润">{{ fmt(monthly.report?.profitLoss?.netProfit) }}</el-descriptions-item>
            <el-descriptions-item label="现金净增加额">{{ fmt(monthly.report?.cashFlow?.netIncrease) }}</el-descriptions-item>
          </el-descriptions>
        </template>
      </div>

      <!-- ==================== 年度归档 ==================== -->
      <div v-if="isArchive" v-loading="loading">
        <el-alert type="info" :closable="false" class="mb12" title="年度归档生成包含凭证/分录/科目/期初/三大报表 XLSX/CSV、PDF 凭证册与 sha256 manifest；归档后该年度期间自动锁定只读。" />
        <div v-if="importResult" class="mb12">
          <el-alert :type="importResult.valid ? 'success' : 'danger'" :closable="false" :title="importResult.valid ? '归档包校验通过，可查阅' : '归档包校验失败'">
            <div>年度：{{ importResult.manifest?.fiscalYear }}　文件数：{{ importResult.fileCount }}　通过：{{ importResult.verifiedCount }}</div>
            <div v-if="importResult.mismatches?.length">不一致文件：{{ importResult.mismatches.join('、') }}</div>
          </el-alert>
        </div>
        <el-table :data="archives" size="small" border empty-text="暂无归档记录">
          <el-table-column prop="fiscalYear" label="年度" width="90" />
          <el-table-column prop="filename" label="归档文件" min-width="260" show-overflow-tooltip />
          <el-table-column label="大小" width="110"><template #default="{ row }">{{ (row.size / 1024).toFixed(1) }} KB</template></el-table-column>
          <el-table-column prop="lockedPeriods" label="锁定期间" width="180" />
          <el-table-column prop="archivedByName" label="归档人" width="110" />
          <el-table-column label="生成时间" width="170"><template #default="{ row }">{{ row.createdAt ? String(row.createdAt).replace('T', ' ').slice(0, 19) : '' }}</template></el-table-column>
          <el-table-column label="操作" width="100"><template #default="{ row }"><el-button link type="primary" @click="onDownloadArchive(row)">下载</el-button></template></el-table-column>
        </el-table>
      </div>
    </div>

    <el-dialog v-model="noteDialog" :title="noteForm.id ? '编辑附注' : '新增附注'" width="560px">
      <el-form label-width="90px">
        <el-form-item label="附注编码"><el-input v-model="noteForm.noteCode" :disabled="!!noteForm.id" maxlength="40" /></el-form-item>
        <el-form-item label="标题"><el-input v-model="noteForm.title" maxlength="200" /></el-form-item>
        <el-form-item label="内容"><el-input v-model="noteForm.content" type="textarea" :rows="3" /></el-form-item>
        <el-form-item label="引用项目"><el-input v-model="noteForm.refItemCode" placeholder="主表项目编码（可选）" /></el-form-item>
        <el-form-item label="附注金额"><el-input-number v-model="noteForm.refAmount" :precision="2" :controls="false" style="width: 200px" /></el-form-item>
        <el-form-item label="排序"><el-input-number v-model="noteForm.sort" :min="0" controls-position="right" style="width: 140px" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="noteDialog = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="onSaveNote">保存</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Search, Download, Plus, Upload } from '@element-plus/icons-vue'
import { reportApi } from '@/api'
import { currentPeriod, formatAmount } from '@/utils/format'
import PeriodPicker from '@/components/common/PeriodPicker.vue'

const route = useRoute()
const now = currentPeriod()
const startPeriod = ref<number>(Math.floor(now / 100) * 100 + 1)
const endPeriod = ref<number>(now)
const fiscalYear = ref<number>(Math.floor(now / 100))
const includeUnapproved = ref(false)
const loading = ref(false)
const exporting = ref('')
const archiving = ref(false)
const report = ref<any>(null)
const notes = ref<any[]>([])
const reconcile = ref<any>(null)
const monthly = ref<any>(null)
const archives = ref<any[]>([])
const importResult = ref<any>(null)
const noteDialog = ref(false)
const saving = ref(false)
const noteForm = reactive<any>({ id: '', noteCode: '', title: '', content: '', refItemCode: '', refAmount: undefined, sort: 0 })

const reportType = computed(() => {
  if (route.path.includes('/profit-loss')) return 'profit-loss'
  if (route.path.includes('/cash-flow')) return 'cash-flow'
  return 'balance-sheet'
})
const isProfitLoss = computed(() => reportType.value === 'profit-loss')
const isCashFlow = computed(() => reportType.value === 'cash-flow')
const isMonthly = computed(() => route.path.includes('/monthly-check'))
const isArchive = computed(() => route.path.includes('/archive'))
const reportLabel = computed(() => reportType.value === 'profit-loss' ? '利润表' : reportType.value === 'cash-flow' ? '现金流量表' : '资产负债表')

function fmt(v: any) { return formatAmount(v ?? 0) }
function toProfitRow(l: any) {
  return {
    title: l.title,
    current: Number(l.current ?? 0),
    priorSamePeriod: Number(l.priorSamePeriod ?? 0),
    ytd: Number(l.yearToDate ?? 0),
    priorYtd: Number(l.priorYearToDate ?? 0),
  }
}
const directRows = computed<any[]>(() => {
  const rows: any[] = []
  for (const sec of report.value?.directSections ?? []) {
    rows.push({ section: sec.title, title: '小计', inflow: sec.inflow, outflow: sec.outflow, net: sec.net })
    for (const it of sec.items ?? []) {
      const amt = Number(it.amount ?? 0)
      rows.push({ section: sec.title, title: it.title, inflow: it.direction === 'inflow' ? amt : null, outflow: it.direction === 'outflow' ? amt : null, net: it.direction === 'inflow' ? amt : -Math.abs(amt) })
    }
  }
  return rows
})
const indirectRows = computed<any[]>(() => {
  const ind = report.value?.indirect
  if (!ind) return []
  const rows = [{ title: '净利润', amount: ind.netProfit }]
  for (const a of ind.adjustments ?? []) rows.push({ title: a.title, amount: a.amount })
  rows.push({ title: '经营活动产生的现金流量净额（间接法）', amount: ind.total })
  rows.push({ title: '直接法经营活动产生的现金流量净额', amount: ind.directOperatingNet })
  rows.push({ title: '差异', amount: ind.difference })
  return rows
})

function queryParams() {
  const p: Record<string, any> = { endPeriod: endPeriod.value, includeUnapproved: includeUnapproved.value }
  if (isCashFlow.value || isProfitLoss.value) p.startPeriod = startPeriod.value
  p.fiscalYear = Math.floor(endPeriod.value / 100)
  return p
}

async function loadReconcile() {
  if (isMonthly.value || isArchive.value) return
  reconcile.value = await reportApi.reconcileNotes({ reportCode: reportType.value, period: endPeriod.value, fiscalYear: Math.floor(endPeriod.value / 100), includeUnapproved: includeUnapproved.value })
}
async function loadNotes() {
  const res = await reportApi.notes({ reportCode: reportType.value, period: endPeriod.value })
  notes.value = Array.isArray(res) ? res : res?.list ?? []
}
async function loadReport() {
  loading.value = true
  try {
    if (reportType.value === 'balance-sheet') report.value = await reportApi.balanceSheet({ endPeriod: endPeriod.value, includeUnapproved: includeUnapproved.value, fiscalYear: Math.floor(endPeriod.value / 100) })
    else if (reportType.value === 'profit-loss') report.value = await reportApi.profitLoss(queryParams())
    else report.value = await reportApi.cashFlow(queryParams())
    await Promise.all([loadNotes(), loadReconcile()])
  } finally {
    loading.value = false
  }
}
async function loadMonthly() {
  loading.value = true
  try {
    monthly.value = await reportApi.monthlyCheck({ endPeriod: endPeriod.value, fiscalYear: Math.floor(endPeriod.value / 100) })
  } finally {
    loading.value = false
  }
}
async function loadArchives() {
  loading.value = true
  try {
    const res = await reportApi.archives()
    archives.value = res?.list ?? []
  } finally {
    loading.value = false
  }
}
async function load() {
  if (isMonthly.value) return loadMonthly()
  if (isArchive.value) return loadArchives()
  return loadReport()
}

async function onExport(format: 'xlsx' | 'pdf') {
  exporting.value = format
  try {
    const q: Record<string, any> = { endPeriod: endPeriod.value, includeUnapproved: includeUnapproved.value, fiscalYear: Math.floor(endPeriod.value / 100) }
    if (isCashFlow.value || isProfitLoss.value) q.startPeriod = startPeriod.value
    await reportApi.exportReport(reportType.value, format, q, `${reportLabel.value}_${endPeriod.value}.${format}`)
  } finally {
    exporting.value = ''
  }
}

function openNoteDialog(row?: any) {
  Object.assign(noteForm, row ? { id: row.id, noteCode: row.noteCode, title: row.title, content: row.content ?? '', refItemCode: row.refItemCode ?? '', refAmount: row.refAmount === null || row.refAmount === undefined ? undefined : Number(row.refAmount), sort: row.sort ?? 0 } : { id: '', noteCode: '', title: '', content: '', refItemCode: '', refAmount: undefined, sort: 0 })
  noteDialog.value = true
}
async function onSaveNote() {
  if (!noteForm.noteCode || !noteForm.title) { ElMessage.warning('请填写附注编码与标题'); return }
  saving.value = true
  try {
    const payload: Record<string, any> = { reportCode: reportType.value, period: endPeriod.value, title: noteForm.title, content: noteForm.content || '', refItemCode: noteForm.refItemCode || undefined, sort: Number(noteForm.sort || 0) }
    if (noteForm.refAmount !== undefined && noteForm.refAmount !== null && noteForm.refAmount !== '') payload.refAmount = Number(noteForm.refAmount)
    if (noteForm.id) {
      await reportApi.updateNote(noteForm.id, payload)
    } else {
      payload.noteCode = noteForm.noteCode
      await reportApi.createNote(payload)
    }
    ElMessage.success('已保存')
    noteDialog.value = false
    await Promise.all([loadNotes(), loadReconcile()])
  } finally {
    saving.value = false
  }
}
async function onDeleteNote(row: any) {
  await ElMessageBox.confirm(`确认删除附注 ${row.noteCode}？`, '提示', { type: 'warning' })
  await reportApi.deleteNote(row.id)
  ElMessage.success('已删除')
  await Promise.all([loadNotes(), loadReconcile()])
}

async function onGenerateArchive() {
  await ElMessageBox.confirm(`生成 ${fiscalYear.value} 年度归档包后，该年度 1-12 月期间将锁定只读，是否继续？`, '年度归档', { type: 'warning' })
  archiving.value = true
  try {
    await reportApi.generateArchive(fiscalYear.value)
    ElMessage.success('年度归档包已生成，年度期间已锁定')
    await loadArchives()
  } finally {
    archiving.value = false
  }
}
async function onDownloadArchive(row: any) {
  await reportApi.downloadArchive(row.id, row.filename)
}
async function onPickArchive(file: any) {
  if (!file?.raw) return
  importResult.value = await reportApi.importArchivePreview(file.raw)
}

watch(() => route.path, () => { report.value = null; monthly.value = null; importResult.value = null; load() })
watch(endPeriod, () => { if (!isMonthly.value && !isArchive.value) loadReport() })
onMounted(load)
</script>

<style scoped>
.report-head { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 12px; }
.report-head h2, .report-head h3 { margin: 0; }
.report-block { margin-bottom: 16px; }
.report-block h4 { margin: 8px 0; }
.report-total { text-align: right; font-weight: 600; padding: 6px 0; }
.notes-block { margin-top: 20px; border-top: 1px solid var(--el-border-color-lighter, #ebeef5); padding-top: 12px; }
.mt12 { margin-top: 12px; }
.mb12 { margin-bottom: 12px; }
</style>