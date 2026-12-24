<template>
  <div class="login">
    <div class="login__card">
      <div class="login__brand">
        <img class="login__logo" src="/boki-mark.svg" alt="BOKI" />
        <h1 class="login__title">BOKI</h1>
        <p class="login__subtitle">开放式AI财务软件 · 复式记账 · 凭证管理 · 账簿报表</p>
      </div>

      <el-form
        ref="formRef"
        :model="form"
        :rules="rules"
        size="large"
        @keyup.enter="onSubmit"
      >
        <template v-if="!totpStep">
          <el-form-item prop="username">
            <el-input v-model="form.username" placeholder="请输入用户名" clearable>
              <template #prefix><el-icon><User /></el-icon></template>
            </el-input>
          </el-form-item>

          <el-form-item prop="password">
            <el-input v-model="form.password" type="password" placeholder="请输入密码" show-password clearable>
              <template #prefix><el-icon><Lock /></el-icon></template>
            </el-input>
          </el-form-item>
        </template>

        <template v-else>
          <el-alert
            type="info"
            :closable="false"
            show-icon
            title="该账号已启用两步验证，请输入身份验证器中的 6 位动态验证码"
            class="login__totp-tip"
          />
          <el-form-item prop="code">
            <el-input
              v-model="form.code"
              placeholder="6 位动态验证码"
              maxlength="6"
              clearable
              autocomplete="one-time-code"
            >
              <template #prefix><el-icon><Key /></el-icon></template>
            </el-input>
          </el-form-item>
          <p v-if="totpExpiresIn" class="login__totp-expiry">验证有效期：{{ totpExpiresIn }}</p>
        </template>

        <el-form-item>
          <el-button type="primary" class="login__submit" :loading="loading" @click="onSubmit">
            {{ totpStep ? '验证并登录' : '登 录' }}
          </el-button>
        </el-form-item>
        <div v-if="totpStep" class="login__back">
          <el-button link type="primary" @click="onBackToPassword">返回账号密码登录</el-button>
        </div>
      </el-form>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessage, type FormInstance, type FormRules } from 'element-plus'
import { User, Lock, Key } from '@element-plus/icons-vue'
import { useUserStore } from '@/stores/user'
import { mountBusinessRoutes, firstAccessiblePath } from '@/router'
import { ensurePluginsLoaded } from '@/plugins/runtime'

const route = useRoute()
const router = useRouter()
const userStore = useUserStore()

const formRef = ref<FormInstance>()
const loading = ref(false)
/** SE-04：两步验证挑战令牌只保存在本页内存，不写入 localStorage */
const totpToken = ref('')
const totpExpiresIn = ref('')
const totpStep = computed(() => !!totpToken.value)

const form = reactive({
  username: '',
  password: '',
  code: '',
})

const rules: FormRules = {
  username: [{ required: true, message: '请输入用户名', trigger: 'blur' }],
  // IC-07：登录不阻断旧弱密码，仅要求必填（弱密码登录后由后端强制改密）
  password: [{ required: true, message: '请输入密码', trigger: 'blur' }],
  code: [
    { required: true, message: '请输入 6 位动态验证码', trigger: 'blur' },
    { pattern: /^\d{6}$/, message: '动态验证码为 6 位数字', trigger: 'blur' },
  ],
}

async function onSubmit() {
  const valid = await formRef.value?.validate().catch(() => false)
  if (!valid) return

  loading.value = true
  try {
    if (totpStep.value) {
      const result = await userStore.verifyTotpLogin(totpToken.value, form.code.trim())
      totpToken.value = ''
      totpExpiresIn.value = ''
      form.code = ''
      await finishLogin(result)
      return
    }
    const result = await userStore.login(form.username, form.password)
    // SE-04：启用 TOTP 时仅返回挑战令牌，不落业务 token，进入第二步验证
    if (result?.requireTotp && result.totpToken) {
      totpToken.value = result.totpToken
      totpExpiresIn.value = result.expiresIn ? String(result.expiresIn) : ''
      form.code = ''
      formRef.value?.clearValidate()
      ElMessage.info('请输入 6 位动态验证码')
      return
    }
    await finishLogin(result)
  } catch {
    // 错误提示已在拦截器中统一处理；两步验证失败时停留在验证码步骤允许重试
  } finally {
    loading.value = false
  }
}

/** SE-04：两步验证通过后复用强制改密与登录后跳转流程 */
async function finishLogin(result: any) {
  if (result?.loginWarning) {
    ElMessage.warning(result.loginWarning)
  }
  // IC-07：首次登录/弱密码必须先在独立改密页修改密码，不加载插件与业务路由
  if (result?.mustChangePassword) {
    ElMessage.warning('首次登录或密码已过期，请先修改密码')
    await router.replace('/change-password')
    return
  }
    // 先加载插件（携带插件路由/菜单/插槽），再挂载业务路由；
    // 否则插件贡献的工作台、语音助手等要到刷新后才出现
  await ensurePluginsLoaded()
  mountBusinessRoutes()
  ElMessage.success('登录成功')

  const redirect = (route.query.redirect as string) || ''
  if (redirect && redirect.startsWith('/')) {
    await router.replace(redirect)
  } else {
    await router.replace(firstAccessiblePath(userStore.profile?.permissions ?? []))
  }
}

function onBackToPassword() {
  totpToken.value = ''
  totpExpiresIn.value = ''
  form.code = ''
  formRef.value?.clearValidate()
}
</script>

<style scoped lang="scss">
.login {
  height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  background: linear-gradient(135deg, #312e81 0%, #4f46e5 55%, #0ea5e9 100%);
}

.login__card {
  width: 380px;
  background: #fff;
  border-radius: 10px;
  padding: 32px 34px 26px;
  box-shadow: 0 18px 48px rgba(15, 23, 42, 0.28);
}

.login__brand {
  text-align: center;
  margin-bottom: 22px;
}

.login__logo {
  width: 52px;
  height: 52px;
  margin: 0 auto 12px;
  display: block;
}

.login__title {
  margin: 0 0 6px;
  font-size: 20px;
  color: #111827;
}

.login__subtitle {
  margin: 0;
  font-size: 12px;
  color: var(--app-text-secondary);
}

.login__submit {
  width: 100%;
}
.login__totp-tip {
  margin-bottom: 14px;
}
.login__totp-expiry {
  margin: -8px 0 10px;
  font-size: 12px;
  color: var(--app-text-secondary);
}
.login__back {
  text-align: center;
  margin-top: -8px;
}
</style>
