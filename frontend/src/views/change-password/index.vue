<template>
  <div class="change-password">
    <div class="change-password__card">
      <div class="change-password__brand">
        <img class="change-password__logo" src="/boki-mark.svg" alt="BOKI" />
        <h1 class="change-password__title">修改密码</h1>
        <p class="change-password__subtitle">
          {{ isForced ? '首次登录或密码已过期，请先修改密码后再使用系统' : '定期修改密码有助于保护账号安全' }}
        </p>
      </div>

      <el-alert
        v-if="isForced"
        type="warning"
        :closable="false"
        show-icon
        title="为保障账号安全，修改密码前无法访问其他业务功能"
        class="change-password__alert"
      />

      <el-form
        ref="formRef"
        :model="form"
        :rules="rules"
        label-position="top"
        size="large"
        @keyup.enter="onSubmit"
      >
        <el-form-item label="原密码" prop="oldPassword">
          <el-input v-model="form.oldPassword" type="password" placeholder="请输入当前密码" show-password />
        </el-form-item>
        <el-form-item label="新密码" prop="newPassword">
          <el-input v-model="form.newPassword" type="password" placeholder="请输入新密码" show-password />
        </el-form-item>
        <el-form-item label="确认新密码" prop="confirmPassword">
          <el-input v-model="form.confirmPassword" type="password" placeholder="请再次输入新密码" show-password />
        </el-form-item>

        <div class="change-password__rules">
          <div class="change-password__rules-title">密码强度要求</div>
          <ul>
            <li :class="{ ok: ruleState.length }">长度 8–64 位</li>
            <li :class="{ ok: ruleState.classes }">至少包含大写字母、小写字母、数字、特殊字符中的 3 类</li>
            <li :class="{ ok: ruleState.weak }">不能是常见弱密码（如 123456、password 等）</li>
            <li :class="{ ok: ruleState.username }">不能与用户名相同或包含用户名</li>
            <li :class="{ ok: ruleState.confirm }">两次输入的新密码一致</li>
          </ul>
        </div>

        <el-form-item>
          <el-button type="primary" class="change-password__submit" :loading="loading" @click="onSubmit">
            确认修改
          </el-button>
          <el-button v-if="!isForced" :disabled="loading" @click="onBack">返回</el-button>
          <el-button v-else :loading="loading" @click="onLogout">退出登录</el-button>
        </el-form-item>
      </el-form>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage, type FormInstance, type FormRules } from 'element-plus'
import { useUserStore } from '@/stores/user'
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_CHAR_CLASSES,
  PASSWORD_MIN_LENGTH,
  validatePasswordStrength,
} from '@/utils/password-policy'

const router = useRouter()
const userStore = useUserStore()

const formRef = ref<FormInstance>()
const loading = ref(false)

const form = reactive({
  oldPassword: '',
  newPassword: '',
  confirmPassword: '',
})

const isForced = computed(() => !!userStore.profile?.mustChangePassword)
const username = computed(() => userStore.profile?.username ?? '')

const ruleState = computed(() => {
  const pwd = form.newPassword
  const classes = [
    /[A-Z]/.test(pwd),
    /[a-z]/.test(pwd),
    /[0-9]/.test(pwd),
    /[^A-Za-z0-9]/.test(pwd),
  ].filter(Boolean).length
  const lengthOk = pwd.length >= PASSWORD_MIN_LENGTH && pwd.length <= PASSWORD_MAX_LENGTH
  const classesOk = classes >= PASSWORD_MIN_CHAR_CLASSES
  const usernameOk = !username.value || !pwd.toLowerCase().includes(username.value.toLowerCase())
  const weakOk = classesOk && lengthOk && usernameOk && validatePasswordStrength(pwd, username.value) === null
  return {
    length: lengthOk,
    classes: classesOk,
    weak: weakOk,
    username: !!pwd && usernameOk,
    confirm: !!form.confirmPassword && form.confirmPassword === pwd,
  }
})

const rules: FormRules = {
  oldPassword: [{ required: true, message: '请输入原密码', trigger: 'blur' }],
  newPassword: [
    { required: true, message: '请输入新密码', trigger: 'blur' },
    {
      validator: (_r, value: string, cb) => {
        const error = validatePasswordStrength(value, username.value)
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

async function onSubmit() {
  const valid = await formRef.value?.validate().catch(() => false)
  if (!valid) return
  if (form.newPassword === form.oldPassword) {
    ElMessage.warning('新密码不能与原密码相同')
    return
  }
  loading.value = true
  try {
    // 后端成功后已撤销全部会话（旧 token 立即失效），store 会清理双 token
    await userStore.changePassword(form.oldPassword, form.newPassword)
    ElMessage.success('密码修改成功，请重新登录')
    await router.replace('/login')
  } catch {
    // 错误提示已在拦截器中统一处理
  } finally {
    loading.value = false
  }
}

async function onLogout() {
  loading.value = true
  try {
    await userStore.logout()
  } finally {
    loading.value = false
  }
  await router.replace('/login')
}

function onBack() {
  router.back()
}

onMounted(async () => {
  if (!userStore.profile) {
    try {
      await userStore.fetchProfile()
    } catch {
      /* 守卫会处理跳转 */
    }
  }
})

</script>

<style scoped lang="scss">
.change-password {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  background: linear-gradient(135deg, #312e81 0%, #4f46e5 55%, #0ea5e9 100%);
  padding: 24px;
}
.change-password__card {
  width: 460px;
  background: #fff;
  border-radius: 10px;
  padding: 28px 32px 22px;
  box-shadow: 0 18px 48px rgba(15, 23, 42, 0.28);
}
.change-password__brand {
  text-align: center;
  margin-bottom: 16px;
}
.change-password__logo {
  width: 48px;
  height: 48px;
  margin: 0 auto 10px;
  display: block;
}
.change-password__title {
  margin: 0 0 6px;
  font-size: 20px;
  color: #111827;
}
.change-password__subtitle {
  margin: 0;
  font-size: 13px;
  color: var(--app-text-secondary);
}
.change-password__alert {
  margin-bottom: 14px;
}
.change-password__rules {
  background: #f8fafc;
  border-radius: 6px;
  padding: 10px 14px;
  margin-bottom: 16px;
  font-size: 12px;
  color: #64748b;
}
.change-password__rules-title {
  font-weight: 600;
  color: #334155;
  margin-bottom: 6px;
}
.change-password__rules ul {
  margin: 0;
  padding-left: 18px;
  line-height: 1.9;
}
.change-password__rules li.ok {
  color: #16a34a;
}
.change-password__submit {
  width: 100%;
}
</style>
