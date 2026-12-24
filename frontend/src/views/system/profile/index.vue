<template>
  <div class="page">
    <el-row :gutter="12">
      <el-col :xs="24" :md="10">
        <el-card shadow="never" header="个人信息">
          <el-descriptions :column="1" border>
            <el-descriptions-item label="登录账号">{{ profile?.username }}</el-descriptions-item>
            <el-descriptions-item label="姓名">{{ profile?.nickname }}</el-descriptions-item>
            <el-descriptions-item label="角色">
              <el-tag v-for="r in profile?.roleNames ?? []" :key="r" size="small" class="tag">
                {{ r }}
              </el-tag>
            </el-descriptions-item>
            <el-descriptions-item label="权限数">{{ profile?.permissions?.length ?? 0 }}</el-descriptions-item>
            <el-descriptions-item label="上次登录">
              {{ formatDateTime(profile?.lastLoginAt) || '-' }}
            </el-descriptions-item>
          </el-descriptions>
        </el-card>
      </el-col>

      <el-col :xs="24" :md="14">
        <el-card shadow="never" header="修改密码">
          <el-alert
            type="info"
            :closable="false"
            show-icon
            :title="'密码要求：' + PASSWORD_RULE_TIP"
            class="tip"
          />
          <el-form ref="formRef" :model="form" :rules="rules" label-width="90px" style="max-width: 460px">
            <el-form-item label="原密码" prop="oldPassword">
              <el-input v-model="form.oldPassword" type="password" show-password />
            </el-form-item>
            <el-form-item label="新密码" prop="newPassword">
              <el-input v-model="form.newPassword" type="password" show-password />
            </el-form-item>
            <el-form-item label="确认密码" prop="confirmPassword">
              <el-input v-model="form.confirmPassword" type="password" show-password />
            </el-form-item>
            <el-form-item>
              <el-button type="primary" :loading="loading" @click="onSubmit">保存修改</el-button>
              <el-button @click="reset">重置</el-button>
            </el-form-item>
          </el-form>
        </el-card>
      </el-col>
    </el-row>

    <el-card v-if="canManageTotp && !profile?.mustChangePassword" shadow="never" class="totp-card">
      <template #header>
        <div class="totp-card__header">
          <span>两步验证（TOTP）</span>
          <el-tag :type="totpState.enabled ? 'success' : 'info'" size="small">
            {{ totpState.enabled ? '已启用' : '未启用' }}
          </el-tag>
        </div>
      </template>
      <el-alert
        type="info"
        :closable="false"
        show-icon
        title="管理员 / 会计账号从非本机 IP 登录前必须启用两步验证。启用后登录需要密码 + 身份验证器中的 6 位动态验证码。"
        class="tip"
      />
      <p v-if="totpState.confirmedAt" class="totp-card__time">
        启用时间：{{ formatDateTime(totpState.confirmedAt) }}
      </p>

      <template v-if="!totpState.enabled">
        <div v-if="!totpSetupData">
          <el-button type="primary" :loading="totpLoading" @click="onTotpSetup">
            生成密钥并开始设置
          </el-button>
        </div>
        <el-form v-else label-width="110px" style="max-width: 720px">
          <el-form-item label="密钥 Secret">
            <el-input :model-value="totpSetupData.secret" readonly>
              <template #append>
                <el-button @click="copyText(totpSetupData.secret, '密钥')">复制</el-button>
              </template>
            </el-input>
          </el-form-item>
          <el-form-item label="otpauth URI">
            <el-input
              :model-value="totpSetupData.otpauthUri"
              type="textarea"
              :rows="3"
              readonly
            />
            <el-button class="totp-card__copy-uri" @click="copyText(totpSetupData.otpauthUri, 'otpauth URI')">
              复制 URI
            </el-button>
          </el-form-item>
          <el-form-item label="动态验证码">
            <el-input
              v-model="totpConfirmCode"
              placeholder="6 位数字"
              maxlength="6"
              clearable
              style="width: 200px"
              autocomplete="one-time-code"
            />
          </el-form-item>
          <el-form-item>
            <el-button type="primary" :loading="totpLoading" @click="onTotpConfirm">确认启用</el-button>
            <el-button @click="cancelTotpSetup">取消</el-button>
          </el-form-item>
        </el-form>
      </template>

      <el-form v-else label-width="110px" style="max-width: 480px">
        <el-form-item label="登录密码">
          <el-input v-model="totpDisableForm.password" type="password" show-password placeholder="请输入当前登录密码" />
        </el-form-item>
        <el-form-item label="动态验证码">
          <el-input
            v-model="totpDisableForm.code"
            placeholder="6 位数字"
            maxlength="6"
            clearable
            autocomplete="one-time-code"
          />
        </el-form-item>
        <el-form-item>
          <el-button type="danger" :loading="totpLoading" @click="onTotpDisable">关闭两步验证</el-button>
        </el-form-item>
      </el-form>
    </el-card>
    <el-card v-else-if="canManageTotp && profile?.mustChangePassword" shadow="never" class="totp-card" header="两步验证（TOTP）">
      <el-alert
        type="warning"
        :closable="false"
        show-icon
        title="当前处于强制修改密码状态，请先修改初始密码后再设置两步验证。"
      />
    </el-card>

    <el-card shadow="never" class="records">
      <template #header>
        <div class="records__header">
          <span>我的登录记录</span>
          <div class="records__filters">
            <el-select v-model="query.event" placeholder="全部事件" clearable size="small" style="width: 140px" @change="onSearch">
              <el-option v-for="opt in eventOptions" :key="opt.value" :label="opt.label" :value="opt.value" />
            </el-select>
            <el-button size="small" @click="loadRecords">刷新</el-button>
          </div>
        </div>
      </template>
      <el-table :data="records" v-loading="recordsLoading" size="small" stripe>
        <el-table-column label="时间" width="170">
          <template #default="{ row }">{{ formatDateTime(row.createdAt) || '-' }}</template>
        </el-table-column>
        <el-table-column label="事件" width="110">
          <template #default="{ row }">{{ eventLabel(row.event) }}</template>
        </el-table-column>
        <el-table-column label="结果" width="80">
          <template #default="{ row }">
            <el-tag :type="row.success ? 'success' : 'danger'" size="small">
              {{ row.success ? '成功' : '失败' }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column label="IP" width="140" prop="ip" show-overflow-tooltip>
          <template #default="{ row }">{{ row.ip || '-' }}</template>
        </el-table-column>
        <el-table-column label="设备" prop="userAgent" min-width="200" show-overflow-tooltip>
          <template #default="{ row }">{{ row.userAgent || '-' }}</template>
        </el-table-column>
        <el-table-column label="说明" prop="failReason" min-width="150" show-overflow-tooltip>
          <template #default="{ row }">{{ row.failReason || '-' }}</template>
        </el-table-column>
      </el-table>
      <div class="records__pager">
        <el-pagination
          v-model:current-page="query.page"
          v-model:page-size="query.pageSize"
          :total="total"
          :page-sizes="[10, 20, 50]"
          layout="total, sizes, prev, pager, next"
          small
          @current-change="loadRecords"
          @size-change="onSearch"
        />
      </div>
    </el-card>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { ElMessage, type FormInstance, type FormRules } from 'element-plus'
import { authApi, type LoginRecordItem, type TotpSetupResult } from '@/api'
import { useUserStore } from '@/stores/user'
import { formatDateTime } from '@/utils/format'
import { PASSWORD_RULE_TIP, validatePasswordStrength } from '@/utils/password-policy'

const userStore = useUserStore()

const formRef = ref<FormInstance>()
const loading = ref(false)
const profile = ref(userStore.profile)
const canManageTotp = computed(() => {
  const roles = profile.value?.roles ?? []
  return roles.includes('admin') || roles.includes('accountant')
})

const form = reactive({
  oldPassword: '',
  newPassword: '',
  confirmPassword: '',
})

const rules: FormRules = {
  oldPassword: [{ required: true, message: '请输入原密码', trigger: 'blur' }],
  newPassword: [
    { required: true, message: '请输入新密码', trigger: 'blur' },
    {
      validator: (_r, value: string, cb) => {
        const error = validatePasswordStrength(value, profile.value?.username)
        if (error) cb(new Error(error))
        else cb()
      },
      trigger: 'blur',
    },
  ],
  confirmPassword: [
    { required: true, message: '请再次输入新密码', trigger: 'blur' },
    {
      validator: (_r, value: string, cb) => {
        if (value !== form.newPassword) cb(new Error('两次输入的密码不一致'))
        else cb()
      },
      trigger: 'blur',
    },
  ],
}

function reset() {
  form.oldPassword = ''
  form.newPassword = ''
  form.confirmPassword = ''
  formRef.value?.clearValidate()
}

async function onSubmit() {
  const valid = await formRef.value?.validate().catch(() => false)
  if (!valid) return

  loading.value = true
  try {
    await userStore.changePassword(form.oldPassword, form.newPassword)
    ElMessage.success('密码修改成功，请重新登录')
    window.location.href = '/login'
  } finally {
    loading.value = false
  }
}

// ============ SE-04：两步验证（TOTP）============
const totpLoading = ref(false)
const totpState = reactive<{ enabled: boolean; confirmedAt: string | null }>({
  enabled: false,
  confirmedAt: null,
})
const totpSetupData = ref<TotpSetupResult | null>(null)
const totpConfirmCode = ref('')
const totpDisableForm = reactive({ password: '', code: '' })

async function loadTotpStatus() {
  if (!canManageTotp.value) return
  try {
    const res = await authApi.totpStatus()
    totpState.enabled = !!res.enabled
    totpState.confirmedAt = res.confirmedAt ?? null
    userStore.totpEnabled = totpState.enabled
    if (userStore.profile) userStore.profile.totpEnabled = totpState.enabled
  } catch {
    // 错误提示已在拦截器中统一处理
  }
}

async function onTotpSetup() {
  totpLoading.value = true
  try {
    totpSetupData.value = await authApi.totpSetup()
    totpConfirmCode.value = ''
    ElMessage.success('密钥已生成，请在身份验证器中添加后输入动态验证码确认')
  } catch {
    // 错误提示已在拦截器中统一处理
  } finally {
    totpLoading.value = false
  }
}

function cancelTotpSetup() {
  totpSetupData.value = null
  totpConfirmCode.value = ''
}

async function onTotpConfirm() {
  const code = totpConfirmCode.value.trim()
  if (!/^\d{6}$/.test(code)) {
    ElMessage.warning('请输入 6 位动态验证码')
    return
  }
  totpLoading.value = true
  try {
    await authApi.totpConfirm({ code })
    ElMessage.success('两步验证已启用，下次登录需输入动态验证码')
    cancelTotpSetup()
    await loadTotpStatus()
  } catch {
    // 错误提示已在拦截器中统一处理
  } finally {
    totpLoading.value = false
  }
}

async function onTotpDisable() {
  if (!totpDisableForm.password) {
    ElMessage.warning('请输入当前登录密码')
    return
  }
  if (!/^\d{6}$/.test(totpDisableForm.code.trim())) {
    ElMessage.warning('请输入 6 位动态验证码')
    return
  }
  totpLoading.value = true
  try {
    await authApi.totpDisable({
      password: totpDisableForm.password,
      code: totpDisableForm.code.trim(),
    })
    ElMessage.success('两步验证已关闭')
    totpDisableForm.password = ''
    totpDisableForm.code = ''
    await loadTotpStatus()
  } catch {
    // 错误提示已在拦截器中统一处理
  } finally {
    totpLoading.value = false
  }
}

/** 复制文本：优先 Clipboard API，非安全上下文降级 execCommand */
async function copyText(text: string, label: string) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
    } else {
      const textarea = document.createElement('textarea')
      textarea.value = text
      textarea.style.position = 'fixed'
      textarea.style.opacity = '0'
      document.body.appendChild(textarea)
      textarea.select()
      document.execCommand('copy')
      document.body.removeChild(textarea)
    }
    ElMessage.success(label + '已复制')
  } catch {
    ElMessage.error('复制失败，请手动选择文本复制')
  }
}

// ============ 我的登录记录 ============
const eventOptions = [
  { value: 'login', label: '登录成功' },
  { value: 'login-failed', label: '登录失败' },
  { value: 'logout', label: '退出登录' },
  { value: 'change-password', label: '修改密码' },
  { value: 'change-password-failed', label: '修改密码失败' },
  { value: 'force-logout', label: '被强制下线' },
]

function eventLabel(event: string): string {
  const found = eventOptions.find((o) => o.value === event)
  return found ? found.label : event || '-'
}

const query = reactive({ page: 1, pageSize: 20, event: '' as string })
const records = ref<LoginRecordItem[]>([])
const total = ref(0)
const recordsLoading = ref(false)

async function loadRecords() {
  recordsLoading.value = true
  try {
    const res = await authApi.loginRecords({
      page: query.page,
      pageSize: query.pageSize,
      event: query.event || undefined,
    })
    records.value = res.items ?? []
    total.value = res.total ?? 0
  } catch {
    // 错误提示已在拦截器中统一处理
  } finally {
    recordsLoading.value = false
  }
}

function onSearch() {
  query.page = 1
  loadRecords()
}

onMounted(async () => {
  if (!userStore.profile) {
    profile.value = await userStore.fetchProfile()
  } else {
    profile.value = userStore.profile
  }
  loadTotpStatus()
  loadRecords()
})
</script>

<style scoped lang="scss">
.tag {
  margin-right: 6px;
}
.tip {
  margin-bottom: 14px;
}
.records {
  margin-top: 12px;
}
.records__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.totp-card {
  margin-top: 12px;
}
.totp-card__header {
  display: flex;
  align-items: center;
  gap: 10px;
}
.totp-card__time {
  margin: 0 0 12px;
  font-size: 12px;
  color: var(--app-text-secondary);
}
.totp-card__copy-uri {
  margin-top: 8px;
}
.records__filters {
  display: flex;
  gap: 8px;
  align-items: center;
}
.records__pager {
  display: flex;
  justify-content: flex-end;
  margin-top: 12px;
}
</style>
