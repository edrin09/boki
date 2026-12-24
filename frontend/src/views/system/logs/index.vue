<template>
  <div class="page">
    <div class="page-card">
      <el-tabs v-model="activeTab" @tab-change="onTabChange">
        <!-- ============ 操作日志 ============ -->
        <el-tab-pane label="操作日志" name="operation">
          <div class="page-toolbar">
            <el-input v-model="query.keyword" placeholder="搜索操作 / 路径 / 用户" clearable style="width: 220px"
              @keyup.enter="search" @clear="search" />
            <el-select v-model="query.success" placeholder="结果" clearable style="width: 110px" @change="search">
              <el-option label="成功" value="true" />
              <el-option label="失败" value="false" />
            </el-select>
            <el-date-picker v-model="dateRange" type="daterange" value-format="YYYY-MM-DD" range-separator="至"
              start-placeholder="开始日期" end-placeholder="结束日期" style="width: 240px" @change="search" />
            <el-button type="primary" @click="search"><el-icon><Search /></el-icon>查询</el-button>
            <el-button @click="reset">重置</el-button>
            <div class="page-toolbar__spacer" />
            <el-button :loading="verifying" @click="onVerify">校验哈希链</el-button>
            <el-button type="danger" plain @click="onClean">
              <el-icon><Delete /></el-icon>清理历史日志
            </el-button>
          </div>

          <el-table v-loading="loading" :data="list" empty-text="暂无日志">
            <el-table-column prop="createdAt" label="时间" width="170" />
            <el-table-column prop="username" label="操作人" width="120">
              <template #default="{ row }">{{ row.username || '-' }}</template>
            </el-table-column>
            <el-table-column prop="action" label="操作" min-width="180" />
            <el-table-column label="请求" min-width="260" show-overflow-tooltip>
              <template #default="{ row }">
                <el-tag size="small" :type="methodTag(row.method)">{{ row.method }}</el-tag>
                <span class="path">{{ row.path }}</span>
              </template>
            </el-table-column>
            <el-table-column prop="ip" label="IP" width="130" />
            <el-table-column label="耗时" width="90" align="right">
              <template #default="{ row }">{{ row.duration }}ms</template>
            </el-table-column>
            <el-table-column label="结果" width="90" align="center">
              <template #default="{ row }">
                <el-tag :type="row.success ? 'success' : 'danger'" size="small">
                  {{ row.success ? '成功' : '失败' }}
                </el-tag>
              </template>
            </el-table-column>
            <el-table-column label="详情" width="80" fixed="right">
              <template #default="{ row }">
                <el-button link type="primary" @click="showDetail(row)">查看</el-button>
              </template>
            </el-table-column>
          </el-table>

          <AppPagination
            v-model:page="query.page"
            v-model:page-size="query.pageSize"
            :page-sizes="[20, 50, 100]"
            :total="total"
            @change="load"
            @size-change="reset"
          />
        </el-tab-pane>

        <!-- AU-06：登录日志 ============ -->
        <el-tab-pane label="登录日志" name="login">
          <div class="page-toolbar">
            <el-input v-model="loginQuery.username" placeholder="用户名" clearable style="width: 180px"
              @keyup.enter="searchLogin" @clear="searchLogin" />
            <el-select v-model="loginQuery.event" placeholder="事件" clearable style="width: 180px" @change="searchLogin">
              <el-option label="登录成功" value="login" />
              <el-option label="登录失败" value="login-failed" />
              <el-option label="退出登录" value="logout" />
              <el-option label="修改密码" value="change-password" />
              <el-option label="修改密码失败" value="change-password-failed" />
            </el-select>
            <el-select v-model="loginQuery.success" placeholder="结果" clearable style="width: 110px" @change="searchLogin">
              <el-option label="成功" value="true" />
              <el-option label="失败" value="false" />
            </el-select>
            <el-button type="primary" @click="searchLogin"><el-icon><Search /></el-icon>查询</el-button>
            <el-button @click="resetLogin">重置</el-button>
          </div>
          <el-table v-loading="loginLoading" :data="loginList" empty-text="暂无登录日志">
            <el-table-column prop="createdAt" label="时间" width="170" />
            <el-table-column prop="username" label="用户名" width="130" />
            <el-table-column label="事件" width="130">
              <template #default="{ row }">{{ eventLabel(row.event) }}</template>
            </el-table-column>
            <el-table-column label="结果" width="90" align="center">
              <template #default="{ row }">
                <el-tag :type="row.success ? 'success' : 'danger'" size="small">
                  {{ row.success ? '成功' : '失败' }}
                </el-tag>
              </template>
            </el-table-column>
            <el-table-column prop="failReason" label="失败原因" width="130">
              <template #default="{ row }">{{ row.failReason || '-' }}</template>
            </el-table-column>
            <el-table-column prop="ip" label="IP" width="140" />
            <el-table-column prop="userAgent" label="User-Agent" min-width="240" show-overflow-tooltip>
              <template #default="{ row }">{{ row.userAgent || '-' }}</template>
            </el-table-column>
          </el-table>
          <AppPagination
            v-model:page="loginQuery.page"
            v-model:page-size="loginQuery.pageSize"
            :page-sizes="[20, 50, 100]"
            :total="loginTotal"
            @change="loadLogin"
            @size-change="searchLogin"
          />
        </el-tab-pane>
      </el-tabs>
    </div>

    <el-drawer v-model="detailVisible" title="日志详情" size="560px">
      <el-descriptions v-if="current" :column="1" border>
        <el-descriptions-item label="时间">{{ current.createdAt }}</el-descriptions-item>
        <el-descriptions-item label="操作人">{{ current.username || '-' }}</el-descriptions-item>
        <el-descriptions-item label="操作">{{ current.action }}</el-descriptions-item>
        <el-descriptions-item label="模块">{{ current.module || '-' }}</el-descriptions-item>
        <el-descriptions-item v-if="current.entityType" label="实体类型">{{ current.entityType }}</el-descriptions-item>
        <el-descriptions-item v-if="current.recordId" label="记录 ID">{{ current.recordId }}</el-descriptions-item>
        <el-descriptions-item label="请求">
          {{ current.method }} {{ current.path }}
        </el-descriptions-item>
        <el-descriptions-item label="IP">{{ current.ip || '-' }}</el-descriptions-item>
        <el-descriptions-item label="耗时">{{ current.duration }} ms</el-descriptions-item>
        <el-descriptions-item label="结果">{{ current.success ? '成功' : '失败' }}</el-descriptions-item>
        <el-descriptions-item v-if="current.beforeValue" label="变更前">
          <pre class="params">{{ pretty(current.beforeValue) }}</pre>
        </el-descriptions-item>
        <el-descriptions-item v-if="current.afterValue" label="变更后">
          <pre class="params">{{ pretty(current.afterValue) }}</pre>
        </el-descriptions-item>
        <el-descriptions-item label="请求参数">
          <pre class="params">{{ prettyParams }}</pre>
        </el-descriptions-item>
        <el-descriptions-item v-if="current.errorMsg" label="错误信息">
          <span class="error">{{ current.errorMsg }}</span>
        </el-descriptions-item>
        <el-descriptions-item label="User-Agent">
          <span class="ua">{{ current.userAgent || '-' }}</span>
        </el-descriptions-item>
      </el-descriptions>
    </el-drawer>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { ElMessageBox } from 'element-plus'
import { Search, Delete } from '@element-plus/icons-vue'
import { systemApi } from '@/api'
import { ok, usePagedList } from '@/composables/useList'
import AppPagination from '@/components/common/AppPagination.vue'

const METHODS: Record<string, any> = { GET: 'success', POST: 'primary', PUT: 'warning', DELETE: 'danger' }
const methodTag = (m: string) => METHODS[m] ?? 'info'
const EVENT_LABELS: Record<string, string> = {
  login: '登录成功',
  'login-failed': '登录失败',
  logout: '退出登录',
  'change-password': '修改密码',
  'change-password-failed': '修改密码失败',
}
const eventLabel = (e: string) => EVENT_LABELS[e] ?? e

const activeTab = ref<'operation' | 'login'>('operation')
const dateRange = ref<[string, string] | null>(null)
const query = reactive<Record<string, any>>({ page: 1, pageSize: 20, keyword: '', success: '' })

const { list, total, loading, load, search, reset } = usePagedList({
  fetcher: (params) => {
    if (dateRange.value?.length === 2) {
      params.startDate = dateRange.value[0]
      params.endDate = dateRange.value[1]
    }
    return systemApi.logs(params)
  },
})

// AU-06 登录日志列表
const loginQuery = reactive<Record<string, any>>({ page: 1, pageSize: 20, username: '', success: '', event: '' })
const loginList = ref<any[]>([])
const loginTotal = ref(0)
const loginLoading = ref(false)
async function loadLogin() {
  loginLoading.value = true
  try {
    const data = await systemApi.loginLogs(loginQuery)
    loginList.value = data?.list ?? []
    loginTotal.value = data?.total ?? 0
  } finally {
    loginLoading.value = false
  }
}
function searchLogin() {
  loginQuery.page = 1
  loadLogin()
}
function resetLogin() {
  loginQuery.username = ''
  loginQuery.success = ''
  loginQuery.event = ''
  searchLogin()
}
function onTabChange() {
  if (activeTab.value === 'login') loadLogin()
}

const detailVisible = ref(false)
const current = ref<any>(null)

function pretty(v: string) {
  if (!v) return '-'
  try {
    return JSON.stringify(JSON.parse(v), null, 2)
  } catch {
    return v
  }
}
const prettyParams = computed(() => pretty(current.value?.params))

function showDetail(row: any) {
  current.value = row
  detailVisible.value = true
}

const verifying = ref(false)
async function onVerify() {
  verifying.value = true
  try {
    const res = await systemApi.verifyLogs()
    if (res?.valid) ok(`日志哈希链校验通过，共 ${res.total} 条`)
    else
      ElMessageBox.alert(
        `校验失败：共 ${res?.total ?? 0} 条，首条异常记录 ${res?.firstBrokenId || '-'}${res?.brokenReason ? '（' + res.brokenReason + '）' : ''}`,
        '哈希链校验失败',
        { type: 'error' },
      )
  } finally {
    verifying.value = false
  }
}

async function onClean() {
  try {
    const res = await ElMessageBox.prompt(
      '将归档后删除 N 天前的历史日志，至少保留 7 天。请填写保留天数：',
      '清理日志',
      {
        inputValue: '30',
        inputPattern: /^(?:[7-9]|[1-9]\d+)$/,
        inputErrorMessage: '请输入不小于 7 的整数',
      },
    )
    const keepDays = Number(res.value)
    await ElMessageBox.prompt(
      `确认归档并删除 ${keepDays} 天前的历史日志？归档文件与哈希清单将保留，删除后不可从界面恢复。请输入「清理」确认：`,
      '二次确认',
      { confirmButtonText: '确认清理', inputPattern: /^清理$/, inputErrorMessage: '请输入「清理」确认' },
    )
    const data = await systemApi.cleanLogs({ keepDays })
    if (data) {
      ok(
        `${data.message ?? '清理完成'}：归档 ${data.archivedCount} 条，删除 ${data.deletedCount} 条` +
          (data.archiveFile ? `；归档文件 ${data.archiveFile}` : ''),
      )
    }
    load()
  } catch {
    /* 取消或失败 */
  }
}

onMounted(load)
</script>

<style scoped lang="scss">
.path {
  margin-left: 6px;
  font-size: 12px;
  color: #4b5563;
}

.params {
  margin: 0;
  max-height: 240px;
  overflow: auto;
  font-size: 12px;
  white-space: pre-wrap;
  word-break: break-all;
}

.error {
  color: #dc2626;
}

.ua {
  font-size: 12px;
  color: #6b7280;
  word-break: break-all;
}
</style>