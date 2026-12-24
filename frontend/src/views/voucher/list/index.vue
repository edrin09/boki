<template>
  <div class="page">
    <div class="page-card">
      <div class="page-toolbar">
        <PeriodPicker v-model="period" width="150px" />
        <el-select v-model="query.status" placeholder="凭证状态" clearable style="width: 120px" @change="search">
          <el-option label="未审核" value="draft" />
          <el-option label="已审核(待记账)" value="approved" />
          <el-option label="已入账" value="posted" />
          <el-option label="已作废" value="cancelled" />
        </el-select>
        <!-- 凭证字筛选：期末结转凭证用「转」字独立号段，可按凭证字单独查看 -->
        <el-select v-model="query.word" placeholder="凭证字" clearable style="width: 110px" @change="search">
          <el-option v-for="w in VOUCHER_WORDS" :key="w.value" :label="w.label" :value="w.value" />
        </el-select>
        <!-- AU-07 未打印筛选：只列出尚无打印日志的凭证 -->
        <el-select v-model="query.unprinted" placeholder="打印状态" clearable style="width: 110px" @change="onUnprintedChange">
          <el-option label="未打印" :value="true" />
        </el-select>
        <el-input
          v-model="query.keyword"
          placeholder="搜索摘要 / 科目 / 备注"
          clearable
          style="width: 200px"
          @keyup.enter="search"
          @clear="search"
        />
        <el-button type="primary" @click="search"><el-icon><Search /></el-icon>查询</el-button>
        <el-button @click="onReset">重置</el-button>
        <div class="page-toolbar__spacer" />
        <el-button v-permission="'voucher:create'" type="primary" @click="router.push('/voucher/create')">
          <el-icon><Plus /></el-icon>新增凭证
        </el-button>
        <el-button v-permission="'voucher:list'" @click="onExport"><el-icon><Download /></el-icon>导出</el-button>
        <el-button v-permission="'voucher:list'" @click="onPrint"><el-icon><Printer /></el-icon>打印</el-button>
        <el-button v-permission="'voucher:list'" :loading="printingPdf" @click="onPrintPdf"><el-icon><Printer /></el-icon>打印 PDF</el-button>
        <el-button v-permission="'voucher:list'" @click="onNumberCheck">
          <el-icon><Tickets /></el-icon>断号检查
        </el-button>
        <el-button v-permission="'voucher:list'" @click="onPrintStats">
          <el-icon><DataAnalysis /></el-icon>打印统计
        </el-button>
        <el-button v-permission="'voucher:list'" @click="onVerifyAttachments">
          <el-icon><CircleCheck /></el-icon>附件校验
        </el-button>
      </div>

      <!-- VO-09 批量记账 / 取消记账：逐张处理，部分失败不影响已成功凭证 -->
      <div v-if="selectedIds.length > 0" class="page-toolbar batch-bar">
        <span class="batch-bar__tip">已选 {{ selectedIds.length }} 张凭证</span>
        <el-button
          v-permission="'voucher:approve'"
          type="primary"
          size="small"
          :loading="batchLoading"
          @click="onBatchApprove"
        >
          批量审核
        </el-button>
        <el-button
          v-permission="'voucher:approve'"
          type="success"
          size="small"
          :loading="batchLoading"
          @click="onBatchPost"
        >
          批量记账
        </el-button>
        <el-button
          v-permission="'voucher:unapprove'"
          type="warning"
          size="small"
          :loading="batchLoading"
          @click="onBatchUnpost"
        >
          批量取消记账
        </el-button>
        <el-button link size="small" @click="selectedIds = []">清空选择</el-button>
        <el-alert
          v-if="batchResult"
          :type="batchResult.failed.length ? 'warning' : 'success'"
          :closable="false"
          show-icon
          class="batch-bar__result"
          :title="batchResultTitle"
        >
          <template v-if="batchResult.failed.length">
            <div v-for="f in batchResult.failed" :key="f.id">{{ f.no || f.id }}：{{ f.message }}</div>
          </template>
        </el-alert>
      </div>

      <!-- 凭证列表（按凭证分组展示分录） -->
      <div v-loading="loading">
        <el-empty v-if="!loading && list.length === 0" description="暂无凭证数据" />

        <div
          v-for="voucher in list"
          :key="voucher.id"
          :id="'voucher-card-' + voucher.id"
          class="voucher-card"
          :class="{ 'voucher-card--highlight': highlightVoucherId === voucher.id }"
        >
          <div class="voucher-card__head">
            <div class="voucher-card__no">
              <el-checkbox
                :model-value="selectedIds.includes(voucher.id)"
                @change="(val: any) => toggleSelect(voucher.id, Boolean(val))"
              />
              <el-tag v-if="voucher.isReversal" type="danger" size="small">红冲</el-tag>
              <el-tag :type="voucherStatusMeta(voucher.status).type" size="small">
                {{ voucherStatusMeta(voucher.status).label }}
              </el-tag>
              <!-- 制单人与审核人为同一人时提示：内控上该凭证未经第二人复核 -->
              <el-tooltip
                v-if="voucher.selfApproved"
                content="该凭证由制单人本人审核，未经第二人复核"
                placement="top"
              >
                <el-tag type="warning" size="small" effect="plain">未经独立审核</el-tag>
              </el-tooltip>
              <span class="voucher-card__word">{{ voucher.word }}</span>
              <span class="voucher-card__no-text">
                第 {{ pad(voucher.voucherNo) }} 号
              </span>
              <span class="voucher-card__date">{{ formatDate(voucher.voucherDate) }}</span>
              <!-- AU-07 打印状态：已打印显示次数与最近打印信息，未打印单独标记 -->
              <el-tooltip
                v-if="voucher.printCount > 0"
                :content="`最近打印：${formatPrintTime(voucher.lastPrintedAt)} ${voucher.lastPrintedBy || ''}`"
                placement="top"
              >
                <el-tag type="info" size="small" effect="plain">已打印 {{ voucher.printCount }} 次</el-tag>
              </el-tooltip>
              <el-tag v-else type="warning" size="small" effect="plain">未打印</el-tag>
              <el-button link type="info" size="small" @click="openPrintLogs(voucher)">打印记录</el-button>
            </div>
            <div class="voucher-card__actions">
              <el-button v-permission="'voucher:list'" link type="info" @click="openAudit(voucher)">
                流转/操作记录
              </el-button>
              <el-button
                v-if="canReverse(voucher)"
                v-permission="'voucher:reverse'"
                link
                type="danger"
                @click="onReverse(voucher)"
              >
                红冲
              </el-button>
              <el-button
                v-if="voucher.reversedById"
                link
                type="info"
                disabled
              >
                已红冲
              </el-button>
              <el-button v-permission="'voucher:copy'" link type="primary" @click="onCopy(voucher)">
                复制
              </el-button>
              <el-button
                v-if="voucher.status === 'draft'"
                v-permission="'voucher:approve'"
                link
                type="success"
                @click="onApprove(voucher)"
              >
                审核
              </el-button>
              <el-button
                v-if="voucher.status === 'approved'"
                v-permission="'voucher:approve'"
                link
                type="success"
                @click="onPost(voucher)"
              >
                记账
              </el-button>
              <el-button
                v-if="voucher.status === 'posted'"
                v-permission="'voucher:unapprove'"
                link
                type="warning"
                @click="onUnpost(voucher)"
              >
                取消记账
              </el-button>
              <el-button
                v-if="voucher.status === 'approved'"
                v-permission="'voucher:unapprove'"
                link
                type="info"
                @click="onUnapprove(voucher)"
              >
                反审核
              </el-button>
              <el-button
                v-if="voucher.status === 'draft'"
                v-permission="'voucher:list'"
                link
                type="info"
                @click="onRevisions(voucher)"
              >
                修改记录
              </el-button>
              <el-button
                v-if="voucher.status === 'draft'"
                v-permission="'voucher:cancel'"
                link
                type="info"
                @click="onCancel(voucher)"
              >
                作废
              </el-button>
              <el-button
                v-if="voucher.status === 'draft'"
                v-permission="'voucher:update'"
                link
                type="primary"
                @click="onEdit(voucher)"
              >
                修改
              </el-button>
              <el-button
                v-if="voucher.status === 'draft'"
                v-permission="'voucher:delete'"
                link
                type="danger"
                @click="onRemove(voucher)"
              >
                删除
              </el-button>
            </div>
          </div>

          <el-table :data="voucher.entries ?? []" size="small" class="voucher-card__table">
            <el-table-column type="index" label="#" width="50" align="center" />
            <el-table-column prop="summary" label="摘要" min-width="180" />
            <el-table-column label="会计科目" min-width="200">
              <template #default="{ row }">
                {{ row.accountCode }} {{ row.accountName }}
              </template>
            </el-table-column>
            <el-table-column label="辅助核算" min-width="150">
              <template #default="{ row }">
                <span v-if="!auxItems(row).length">-</span>
                <template v-for="it in auxItems(row)" :key="it.code">
                  <el-tooltip v-if="it.link" :content="it.tip" placement="top">
                    <el-tag
                      size="small"
                      :type="it.type"
                      class="aux-tag aux-tag--link"
                      @click="openAux(it.code, it.valueId, it.name)"
                    >
                      {{ it.name }}
                    </el-tag>
                  </el-tooltip>
                  <el-tag v-else size="small" :type="it.type" class="aux-tag">{{ it.name }}</el-tag>
                </template>
              </template>
            </el-table-column>
            <el-table-column label="借方金额" width="140" align="right">
              <template #default="{ row }">
                <span class="amount amount--debit">{{ row.debit ? formatAmount(row.debit) : '' }}</span>
              </template>
            </el-table-column>
            <el-table-column label="贷方金额" width="140" align="right">
              <template #default="{ row }">
                <span class="amount amount--credit">{{ row.credit ? formatAmount(row.credit) : '' }}</span>
              </template>
            </el-table-column>
          </el-table>

          <div class="voucher-card__foot">
            <span>制单：{{ voucher.createdByName || '-' }}</span>
            <span v-if="voucher.approvedByName">审核：{{ voucher.approvedByName }}</span>
            <span v-if="voucher.postedByName">记账：{{ voucher.postedByName }}</span>
            <span v-if="voucher.remark" class="voucher-card__remark">备注：{{ voucher.remark }}</span>
            <!-- VO-07 单据：附件数 / 关联票据数实时统计 + 最小上传、关联入口 -->
            <span class="voucher-card__evidence">
              <el-icon><Paperclip /></el-icon>
              <span>附件 {{ voucher.attachments ?? 0 }} 张</span>
              <span>票据 {{ voucher.receiptCount ?? 0 }} 张</span>
              <el-upload
                v-permission="'voucher:update'"
                :show-file-list="false"
                :http-request="(opt: any) => onUploadEvidence(voucher, opt.file)"
                :disabled="uploadingId === voucher.id"
              >
                <el-button link type="primary" size="small" :loading="uploadingId === voucher.id">上传附件</el-button>
              </el-upload>
              <el-button
                v-if="voucher.status === 'draft'"
                v-permission="'voucher:list'"
                link
                type="info"
                size="small"
                @click="onRevisions(voucher)"
              >
                修改记录
              </el-button>
            </span>
            <span>
              <el-button
                v-permission="'voucher:update'"
                link
                type="primary"
                size="small"
                @click="openEvidence(voucher)"
              >
                关联/查看单据（{{ voucher.receiptCount ?? 0 }}）
              </el-button>
            </span>
            <div class="voucher-card__totals">
              <span>借方合计 <b class="amount amount--debit">{{ formatAmount(voucher.debitTotal) }}</b></span>
              <span>贷方合计 <b class="amount amount--credit">{{ formatAmount(voucher.creditTotal) }}</b></span>
            </div>
          </div>
        </div>
      </div>

      <AppPagination
        v-if="list.length > 0"
        v-model:page="query.page"
        v-model:page-size="query.pageSize"
        :total="total"
        :page-sizes="[10, 20, 50]"
        layout="total, sizes, prev, pager, next"
        @change="load"
        @size-change="handleSize"
      />
    </div>

    <!-- 红字冲销：可指定红冲日期（默认原凭证期间末日）；跨期红冲必须填写原因 -->
    <el-dialog v-model="reversal.visible" title="红字冲销" width="480px" destroy-on-close>
      <el-form label-width="90px">
        <el-form-item label="原凭证">{{ reversal.label }}</el-form-item>
        <el-form-item label="红冲日期">
          <el-date-picker
            v-model="reversal.date"
            type="date"
            value-format="YYYY-MM-DD"
            placeholder="默认原凭证期间末日"
            style="width: 100%"
          />
        </el-form-item>
        <el-form-item label="冲销原因">
          <el-input
            v-model="reversal.reason"
            type="textarea"
            :rows="3"
            maxlength="200"
            show-word-limit
            :placeholder="reversalCrossPeriod ? '跨期红冲必须填写原因（至少 2 个字）' : '如：金额录入错误（跨期红冲时必填）'"
          />
        </el-form-item>
        <el-alert
          v-if="reversalCrossPeriod"
          type="warning"
          :closable="false"
          show-icon
          title="跨期红冲：冲销凭证将落在所选日期所在期间，必须填写冲销原因"
        />
      </el-form>
      <template #footer>
        <el-button @click="reversal.visible = false">取消</el-button>
        <el-button type="danger" :loading="reversal.loading" @click="submitReverse">确认红冲</el-button>
      </template>
    </el-dialog>

    <!-- VO-07 单据：关联票据 / 查看附件（最小可用交互） -->
    <el-dialog v-model="evidence.visible" :title="`单据管理 · ${evidence.label}`" width="720px" destroy-on-close>
      <div v-loading="evidence.loading">
        <div class="evidence-section__title">已关联票据（{{ evidence.linkedReceipts.length }}）</div>
        <el-table :data="evidence.linkedReceipts" size="small" empty-text="尚未关联票据">
          <el-table-column prop="fileName" label="票据文件" min-width="220" show-overflow-tooltip />
          <el-table-column prop="receiptTypeName" label="票据类型" width="120" />
          <el-table-column label="操作" width="190" align="center">
            <template #default="{ row }">
              <el-button link type="primary" :disabled="!isPreviewable(row)" @click="onPreviewReceiptFile(row)">预览</el-button>
              <el-button link type="primary" @click="viewReceipt(row)">查看票据</el-button>
              <el-button link type="danger" @click="onDetachReceipt(row)">取消关联</el-button>
            </template>
          </el-table-column>
        </el-table>
        <div class="evidence-section__title">可关联票据</div>
        <el-table :data="evidence.candidates" size="small" max-height="220" empty-text="暂无可关联的票据">
          <el-table-column prop="fileName" label="票据文件" min-width="220" show-overflow-tooltip />
          <el-table-column prop="receiptTypeName" label="票据类型" width="120" />
          <el-table-column label="操作" width="150" align="center">
            <template #default="{ row }">
              <el-button link type="primary" :disabled="!isPreviewable(row)" @click="onPreviewReceiptFile(row)">预览</el-button>
              <el-button
                v-if="!row.linked && !row.occupied"
                link
                type="primary"
                @click="onAttachReceipt(row)"
              >
                关联
              </el-button>
              <span v-else class="evidence-muted">{{ row.linked ? '已关联' : '其他凭证占用' }}</span>
            </template>
          </el-table-column>
        </el-table>
        <div class="evidence-section__title">已上传附件（{{ evidence.files.length }}）</div>
        <el-table :data="evidence.files" size="small" empty-text="尚未上传附件">
          <el-table-column prop="fileName" label="附件文件名" min-width="220" show-overflow-tooltip />
          <el-table-column label="大小" width="100" align="right">
            <template #default="{ row }">{{ formatBytes(row.fileSize) }}</template>
          </el-table-column>
          <el-table-column label="操作" width="190" align="center">
            <template #default="{ row }">
              <el-button link type="primary" :disabled="!row.previewable" @click="onPreviewAttachment(row)">预览</el-button>
              <el-button link type="primary" @click="onDownloadAttachment(row)">下载</el-button>
              <el-button link type="danger" @click="onRemoveAttachment(row)">移除</el-button>
            </template>
          </el-table-column>
        </el-table>
      </div>
    </el-dialog>

    <!-- VO-06 修改历史：按修订序号倒序展示每次修改前的分录快照 -->
    <el-dialog v-model="history.visible" :title="`修改记录 · ${history.label}`" width="760px" destroy-on-close>
      <div v-loading="history.loading">
        <el-empty v-if="!history.loading && history.rows.length === 0" description="暂无修改记录" />
        <div v-for="rev in history.rows" :key="rev.id" class="revision-block">
          <div class="revision-block__head">
            <b>第 {{ rev.revNo }} 次修改前</b>
            <span class="evidence-muted">操作人：{{ rev.operatorName || '-' }} · {{ formatDate(rev.createdAt) }}</span>
            <span>借 {{ formatAmount(rev.debitTotal) }} / 贷 {{ formatAmount(rev.creditTotal) }}</span>
          </div>
          <el-table :data="rev.entries" size="small">
            <el-table-column label="摘要" min-width="160" show-overflow-tooltip>
              <template #default="{ row }">{{ row.summary || '-' }}</template>
            </el-table-column>
            <el-table-column label="会计科目" min-width="180">
              <template #default="{ row }">{{ row.accountCode }} {{ row.accountName }}</template>
            </el-table-column>
            <el-table-column label="借方" width="110" align="right">
              <template #default="{ row }">{{ row.debit ? formatAmount(row.debit) : '' }}</template>
            </el-table-column>
            <el-table-column label="贷方" width="110" align="right">
              <template #default="{ row }">{{ row.credit ? formatAmount(row.credit) : '' }}</template>
            </el-table-column>
          </el-table>
        </div>
      </div>
    </el-dialog>
    <!-- AU-04 / AU-03 流转与操作记录：状态时间轴 + 结构化操作日志 -->
    <el-dialog v-model="audit.visible" :title="`流转与操作记录 · ${audit.label}`" width="860px" destroy-on-close>
      <div v-loading="audit.loading">
        <el-tabs v-model="audit.tab">
          <el-tab-pane label="状态时间轴" name="status">
            <el-empty v-if="!audit.loading && audit.statusLogs.length === 0" description="暂无状态流转记录（升级前无记录）" />
            <el-timeline v-else class="audit-timeline">
              <el-timeline-item
                v-for="log in audit.statusLogs"
                :key="log.id"
                :timestamp="formatDate(log.createdAt)"
                placement="top"
              >
                <div class="audit-line">
                  <b>{{ statusText(log.fromStatus) }} → {{ statusText(log.toStatus) }}</b>
                  <span class="evidence-muted">操作人：{{ log.operatorName || '-' }}</span>
                </div>
                <div v-if="log.reason" class="evidence-muted">原因：{{ log.reason }}</div>
              </el-timeline-item>
            </el-timeline>
          </el-tab-pane>
          <el-tab-pane label="操作记录" name="logs">
            <el-table :data="audit.logs" size="small" empty-text="暂无操作记录">
              <el-table-column prop="createdAt" label="时间" width="165" />
              <el-table-column prop="username" label="操作人" width="110">
                <template #default="{ row }">{{ row.username || '-' }}</template>
              </el-table-column>
              <el-table-column prop="action" label="动作" min-width="140" show-overflow-tooltip />
              <el-table-column label="变更前" min-width="160" show-overflow-tooltip>
                <template #default="{ row }">{{ summarizeValue(row.beforeValue) }}</template>
              </el-table-column>
              <el-table-column label="变更后" min-width="160" show-overflow-tooltip>
                <template #default="{ row }">{{ summarizeValue(row.afterValue) }}</template>
              </el-table-column>
              <el-table-column label="结果" width="80" align="center">
                <template #default="{ row }">
                  <el-tag :type="row.success ? 'success' : 'danger'" size="small">
                    {{ row.success ? '成功' : '失败' }}
                  </el-tag>
                </template>
              </el-table-column>
            </el-table>
          </el-tab-pane>
        </el-tabs>
      </div>
    </el-dialog>
    <!-- 附件/单据预览（PDF 用 iframe，图片用 el-image） -->
    <el-dialog v-model="receiptVisible" :title="receiptName" width="720px" destroy-on-close @closed="onReceiptClosed">
      <iframe v-if="receiptIsPdf && receiptUrl" :src="receiptUrl" style="width: 100%; height: 70vh; border: none" />
      <el-image
        v-else-if="receiptUrl"
        :src="receiptUrl"
        fit="contain"
        style="width: 100%; max-height: 70vh"
        :preview-src-list="[receiptUrl]"
      />
    </el-dialog>

    <!-- 辅助核算档案抽屉：点分录上的往来单位 / 项目 / 员工标签进入 -->
    <el-drawer v-model="auxDrawer.visible" :title="auxTitle" size="820px" destroy-on-close>
      <div v-loading="auxDrawer.loading" class="aux-drawer__body">
        <!-- 往来单位（公司）档案 -->
        <template v-if="auxDrawer.kind === 'partner' && auxDrawer.data">
          <el-descriptions :column="1" border size="small">
            <el-descriptions-item label="编码">{{ auxDrawer.data.code || '-' }}</el-descriptions-item>
            <el-descriptions-item label="名称">{{ auxDrawer.data.name || '-' }}</el-descriptions-item>
            <el-descriptions-item label="类型">{{ partnerTypeLabel(auxDrawer.data.type) }}</el-descriptions-item>
            <el-descriptions-item v-if="auxDrawer.data.taxNo" label="税号">{{ auxDrawer.data.taxNo }}</el-descriptions-item>
            <el-descriptions-item v-if="auxDrawer.data.legalPerson" label="法定代表人">{{ auxDrawer.data.legalPerson }}</el-descriptions-item>
            <el-descriptions-item v-if="auxDrawer.data.contact" label="联系人">{{ auxDrawer.data.contact }}</el-descriptions-item>
            <el-descriptions-item v-if="auxDrawer.data.phone" label="电话">{{ auxDrawer.data.phone }}</el-descriptions-item>
            <el-descriptions-item v-if="auxDrawer.data.email" label="邮箱">{{ auxDrawer.data.email }}</el-descriptions-item>
            <el-descriptions-item v-if="auxDrawer.data.address" label="地址">{{ auxDrawer.data.address }}</el-descriptions-item>
            <el-descriptions-item v-if="auxDrawer.data.bankName || auxDrawer.data.bankAccount" label="开户行 / 账号">
              {{ [auxDrawer.data.bankName, auxDrawer.data.bankAccount].filter(Boolean).join(' / ') || '-' }}
            </el-descriptions-item>
            <el-descriptions-item v-if="auxDrawer.data.remark" label="备注">{{ auxDrawer.data.remark }}</el-descriptions-item>
          </el-descriptions>
          <div class="aux-drawer__hint">往来单位信息在「基础资料 - 往来单位」中维护</div>
        </template>

        <!-- 员工档案 -->
        <template v-if="auxDrawer.kind === 'employee' && auxDrawer.data">
          <el-descriptions :column="1" border size="small">
            <el-descriptions-item label="工号">{{ auxDrawer.data.code || '-' }}</el-descriptions-item>
            <el-descriptions-item label="姓名">{{ auxDrawer.data.name || '-' }}</el-descriptions-item>
            <el-descriptions-item v-if="auxDrawer.data.position" label="岗位">{{ auxDrawer.data.position }}</el-descriptions-item>
            <el-descriptions-item v-if="auxDrawer.data.departmentName" label="部门">{{ auxDrawer.data.departmentName }}</el-descriptions-item>
            <el-descriptions-item v-if="auxDrawer.data.phone" label="电话">{{ auxDrawer.data.phone }}</el-descriptions-item>
            <el-descriptions-item v-if="auxDrawer.data.hireDate" label="入职日期">{{ auxDrawer.data.hireDate }}</el-descriptions-item>
            <el-descriptions-item v-if="auxDrawer.data.leaveDate" label="离职日期">{{ auxDrawer.data.leaveDate }}</el-descriptions-item>
            <el-descriptions-item v-if="auxDrawer.data.baseSalary" label="基本工资（月）">{{ formatAmount(auxDrawer.data.baseSalary) }}</el-descriptions-item>
            <el-descriptions-item v-if="auxDrawer.data.bankName || auxDrawer.data.bankAccount" label="开户行 / 卡号">
              {{ [auxDrawer.data.bankName, auxDrawer.data.bankAccount].filter(Boolean).join(' / ') || '-' }}
            </el-descriptions-item>
          </el-descriptions>
          <div class="aux-drawer__hint">员工信息在「人事」插件中维护</div>
        </template>

        <!-- 项目档案 + 关联合同 -->
        <template v-if="auxDrawer.kind === 'project' && auxDrawer.data">
          <el-descriptions :column="1" border size="small">
            <el-descriptions-item label="编码">{{ auxDrawer.data.code || '-' }}</el-descriptions-item>
            <el-descriptions-item label="名称">{{ auxDrawer.data.name || '-' }}</el-descriptions-item>
            <el-descriptions-item v-if="auxDrawer.partnerName" label="客户">
              <el-link type="primary" :underline="false" @click="openAux('partner', auxDrawer.data.partnerId, auxDrawer.partnerName)">
                {{ auxDrawer.partnerName }}
              </el-link>
            </el-descriptions-item>
            <el-descriptions-item v-if="auxDrawer.data.manager" label="负责人">{{ auxDrawer.data.manager }}</el-descriptions-item>
            <el-descriptions-item v-if="auxDrawer.data.contractNo" label="合同编号">{{ auxDrawer.data.contractNo }}</el-descriptions-item>
            <el-descriptions-item v-if="auxDrawer.data.contractAmount" label="合同金额">{{ formatAmount(auxDrawer.data.contractAmount) }}</el-descriptions-item>
            <el-descriptions-item v-if="auxDrawer.data.startDate || auxDrawer.data.endDate" label="项目周期">
              {{ [auxDrawer.data.startDate, auxDrawer.data.endDate].filter(Boolean).join(' ~ ') }}
            </el-descriptions-item>
            <el-descriptions-item v-if="auxDrawer.data.remark" label="备注">{{ auxDrawer.data.remark }}</el-descriptions-item>
          </el-descriptions>

          <div class="aux-drawer__section-title">
            关联合同
            <span class="aux-drawer__section-sub">合同关联项目、项目关联账目</span>
          </div>
          <div v-if="auxDrawer.contractsState === 'loading'" v-loading="true" class="aux-drawer__loading" />
          <template v-else-if="auxDrawer.contractsState === 'ok'">
            <el-empty
              v-if="auxDrawer.contracts.length === 0"
              description="该项目暂无登记的合同"
              :image-size="60"
            />
            <el-table v-else :data="auxPage(auxDrawer.contracts, 'contracts')" size="small" border>
              <el-table-column prop="code" label="编码" width="80" />
              <el-table-column prop="name" label="合同名称" min-width="140" show-overflow-tooltip />
              <el-table-column label="合同金额" width="100" align="right">
                <template #default="{ row }">{{ formatAmount(row.contractAmount) }}</template>
              </el-table-column>
              <el-table-column label="预收/应收" width="120" align="right">
                <template #default="{ row }">
                  <span v-if="row.summary">
                    预收 {{ formatAmount(row.summary.advanceReceived) }} / 应收 {{ formatAmount(row.summary.receivable) }}
                  </span>
                  <span v-else>-</span>
                </template>
              </el-table-column>
              <el-table-column label="原件" width="90" align="center">
                <template #default="{ row }">
                  <el-button v-if="row.hasFile" link type="primary" size="small" @click="onAuxContractPreview(row)">预览</el-button>
                  <span v-else class="aux-drawer__muted">未上传</span>
                </template>
              </el-table-column>
            </el-table>
            <AppPagination
              v-model:page="auxPager.contracts.page"
              v-model:page-size="auxPager.contracts.pageSize"
              :total="auxDrawer.contracts.length"
              :page-sizes="AUX_PAGE_SIZES"
              layout="total, sizes, prev, pager, next"
              size="small"
              align="left"
              hide-on-single-page
              class="aux-pager"
            />
          </template>
          <div v-else-if="auxDrawer.contractsState === 'denied'" class="aux-drawer__hint">
            当前角色无合同管理权限或未安装合同插件，无法显示关联合同
          </div>
        </template>

        <!-- ===== 历史业务：光看档案没用，要看这家单位 / 这个人发生过什么 ===== -->
        <div v-if="auxDrawer.kind" class="aux-history">
          <div class="aux-drawer__section-title">
            往来汇总
            <span class="aux-drawer__section-sub">与本档案相关的全部业务单据</span>
          </div>
          <div class="aux-summary">
            <span class="aux-summary__item">
              相关凭证 <b>{{ auxDrawer.history.vouchers.length }}</b> 张
              <em>借 {{ formatAmount(auxDrawer.history.totals.debit) }} / 贷 {{ formatAmount(auxDrawer.history.totals.credit) }}</em>
            </span>
            <span v-if="auxDrawer.kind !== 'employee'" class="aux-summary__item">
              收款 <b>{{ formatAmount(auxFlowTotals.receipt) }}</b>
              <em>{{ auxFlowTotals.receiptCount }} 笔</em>
            </span>
            <span v-if="auxDrawer.kind !== 'employee'" class="aux-summary__item">
              付款 <b>{{ formatAmount(auxFlowTotals.payment) }}</b>
              <em>{{ auxFlowTotals.paymentCount }} 笔</em>
            </span>
            <span v-if="auxDrawer.kind === 'employee'" class="aux-summary__item">
              借款 <b>{{ formatAmount(auxLoanTotals.amount) }}</b>
              <em>未还 {{ formatAmount(auxLoanTotals.outstanding) }}</em>
            </span>
            <span v-if="auxDrawer.kind === 'employee'" class="aux-summary__item">
              报销 <b>{{ formatAmount(auxClaimTotal) }}</b>
              <em>{{ auxDrawer.history.claims.length }} 笔</em>
            </span>
          </div>

          <!-- 收付款单（往来单位 / 项目） -->
          <template v-if="auxDrawer.kind !== 'employee'">
            <div class="aux-drawer__section-title">收付款单 <span class="aux-drawer__section-sub">来自「现金银行」，点金额看摘要</span></div>
            <el-empty v-if="auxDrawer.history.cashFlows.length === 0" description="暂无收付款单据" :image-size="52" />
            <el-table v-else :data="auxPage(auxDrawer.history.cashFlows, 'cashFlows')" size="small" border>
              <el-table-column prop="bizDate" label="日期" width="100" />
              <el-table-column label="类型" width="86">
                <template #default="{ row }">
                  <el-tag :type="AUX_BIZ_TAG[row.bizType] ?? 'info'" size="small">
                    {{ AUX_BIZ_TYPES[row.bizType] ?? row.bizType }}
                  </el-tag>
                </template>
              </el-table-column>
              <el-table-column label="金额" width="110" align="right">
                <template #default="{ row }">{{ formatAmount(row.amount) }}</template>
              </el-table-column>
              <el-table-column prop="summary" label="摘要" min-width="150" show-overflow-tooltip />
              <el-table-column prop="bankAccountName" label="资金账户" min-width="110" show-overflow-tooltip />
              <el-table-column label="凭证" width="72" align="center">
                <template #default="{ row }">
                  <el-tag v-if="row.voucherId" type="success" size="small">已生成</el-tag>
                  <span v-else class="aux-drawer__muted">-</span>
                </template>
              </el-table-column>
            </el-table>
            <AppPagination
              v-if="auxDrawer.history.cashFlows.length > 0"
              v-model:page="auxPager.cashFlows.page"
              v-model:page-size="auxPager.cashFlows.pageSize"
              :total="auxDrawer.history.cashFlows.length"
              :page-sizes="AUX_PAGE_SIZES"
              layout="total, sizes, prev, pager, next"
              size="small"
              align="left"
              hide-on-single-page
              class="aux-pager"
            />
          </template>

          <!-- 借款单（员工） -->
          <template v-if="auxDrawer.kind === 'employee'">
            <div class="aux-drawer__section-title">借款单 <span class="aux-drawer__section-sub">备用金 / 差旅费借款</span></div>
            <el-empty v-if="auxDrawer.history.loans.length === 0" description="暂无借款单" :image-size="52" />
            <el-table v-else :data="auxPage(auxDrawer.history.loans, 'loans')" size="small" border>
              <el-table-column prop="loanNo" label="单号" width="110" />
              <el-table-column prop="loanDate" label="日期" width="100" />
              <el-table-column label="借款金额" width="100" align="right">
                <template #default="{ row }">{{ formatAmount(row.amount) }}</template>
              </el-table-column>
              <el-table-column label="已还 / 未还" width="130" align="right">
                <template #default="{ row }">
                  {{ formatAmount(row.repaidAmount) }} / <b>{{ formatAmount(row.outstanding) }}</b>
                </template>
              </el-table-column>
              <el-table-column prop="reason" label="事由" min-width="120" show-overflow-tooltip />
              <el-table-column label="状态" width="80" align="center">
                <template #default="{ row }">
                  <el-tag size="small" :type="AUX_STATUS_TAG[row.status] ?? 'info'">
                    {{ AUX_LOAN_STATUS[row.status] ?? row.status }}
                  </el-tag>
                </template>
              </el-table-column>
            </el-table>
            <AppPagination
              v-if="auxDrawer.history.loans.length > 0"
              v-model:page="auxPager.loans.page"
              v-model:page-size="auxPager.loans.pageSize"
              :total="auxDrawer.history.loans.length"
              :page-sizes="AUX_PAGE_SIZES"
              layout="total, sizes, prev, pager, next"
              size="small"
              align="left"
              hide-on-single-page
              class="aux-pager"
            />
          </template>

          <!-- 报销单（员工） -->
          <template v-if="auxDrawer.kind === 'employee'">
            <div class="aux-drawer__section-title">报销单 <span class="aux-drawer__section-sub">含冲抵借款的报销</span></div>
            <el-empty v-if="auxDrawer.history.claims.length === 0" description="暂无报销单" :image-size="52" />
            <el-table v-else :data="auxPage(auxDrawer.history.claims, 'claims')" size="small" border>
              <el-table-column prop="claimNo" label="单号" width="110" />
              <el-table-column prop="claimDate" label="日期" width="100" />
              <el-table-column label="金额" width="100" align="right">
                <template #default="{ row }">{{ formatAmount(row.amount) }}</template>
              </el-table-column>
              <el-table-column label="方式" width="130" show-overflow-tooltip>
                <template #default="{ row }">
                  {{ row.claimType === 'loan_offset' ? `冲抵借款${row.loanNo ? ` ${row.loanNo}` : ''}` : '直接付款' }}
                </template>
              </el-table-column>
              <el-table-column prop="remark" label="备注" min-width="120" show-overflow-tooltip />
              <el-table-column label="状态" width="80" align="center">
                <template #default="{ row }">
                  <el-tag size="small" :type="AUX_STATUS_TAG[row.status] ?? 'info'">
                    {{ AUX_CLAIM_STATUS[row.status] ?? row.status }}
                  </el-tag>
                </template>
              </el-table-column>
            </el-table>
            <AppPagination
              v-if="auxDrawer.history.claims.length > 0"
              v-model:page="auxPager.claims.page"
              v-model:page-size="auxPager.claims.pageSize"
              :total="auxDrawer.history.claims.length"
              :page-sizes="AUX_PAGE_SIZES"
              layout="total, sizes, prev, pager, next"
              size="small"
              align="left"
              hide-on-single-page
              class="aux-pager"
            />
          </template>

          <!-- 工资发放（员工） -->
          <template v-if="auxDrawer.kind === 'employee' && auxDrawer.history.payrolls.length > 0">
            <div class="aux-drawer__section-title">工资发放 <span class="aux-drawer__section-sub">应发 / 实发</span></div>
            <el-table :data="auxPage(auxDrawer.history.payrolls, 'payrolls')" size="small" border>
              <el-table-column label="工资期间" width="100">
                <template #default="{ row }">{{ periodLabel(row.period) }}</template>
              </el-table-column>
              <el-table-column prop="payDate" label="发放日期" width="100" />
              <el-table-column label="应发" width="100" align="right">
                <template #default="{ row }">{{ formatAmount(row.gross) }}</template>
              </el-table-column>
              <el-table-column label="借款扣回" width="100" align="right">
                <template #default="{ row }">{{ formatAmount(row.loanDeduct) }}</template>
              </el-table-column>
              <el-table-column label="实发" width="110" align="right">
                <template #default="{ row }"><b>{{ formatAmount(row.net) }}</b></template>
              </el-table-column>
              <el-table-column label="状态" width="80" align="center">
                <template #default="{ row }">
                  <el-tag size="small" :type="AUX_STATUS_TAG[row.status] ?? 'info'">
                    {{ AUX_PAYROLL_STATUS[row.status] ?? row.status }}
                  </el-tag>
                </template>
              </el-table-column>
            </el-table>
            <AppPagination
              v-model:page="auxPager.payrolls.page"
              v-model:page-size="auxPager.payrolls.pageSize"
              :total="auxDrawer.history.payrolls.length"
              :page-sizes="AUX_PAGE_SIZES"
              layout="total, sizes, prev, pager, next"
              size="small"
              align="left"
              hide-on-single-page
              class="aux-pager"
            />
          </template>

          <!-- 相关凭证（展开看分录） -->
          <div class="aux-drawer__section-title">
            相关凭证
            <span class="aux-drawer__section-sub">点行首箭头展开该凭证的全部分录</span>
          </div>
          <el-empty v-if="auxDrawer.history.vouchers.length === 0" description="暂无相关凭证" :image-size="52" />
          <el-table
            v-else
            :data="auxPage(auxDrawer.history.vouchers, 'vouchers')"
            row-key="id"
            size="small"
            border
          >
            <el-table-column type="expand">
              <template #default="{ row }">
                <div class="aux-voucher-entries">
                  <div
                    v-for="(e, i) in row.entries"
                    :key="i"
                    :class="['aux-voucher-entries__line', { 'is-other': e.related === false }]"
                  >
                    <span class="aux-voucher-entries__summary">{{ e.summary || '-' }}</span>
                    <span class="aux-voucher-entries__account">{{ e.accountCode }} {{ e.accountName }}</span>
                    <span class="aux-voucher-entries__amount">
                      <em v-if="e.debit">借 {{ formatAmount(e.debit) }}</em>
                      <em v-if="e.credit">贷 {{ formatAmount(e.credit) }}</em>
                    </span>
                  </div>
                </div>
              </template>
            </el-table-column>
            <el-table-column prop="voucherDate" label="日期" width="100" />
            <el-table-column label="凭证号" width="150">
              <template #default="{ row }">
                <span>{{ row.word }}-{{ pad(row.voucherNo) }}</span>
                <el-tag v-if="row.isReversal" type="danger" size="small" class="aux-reversal-tag">红冲</el-tag>
              </template>
            </el-table-column>
            <el-table-column label="摘要" min-width="150" show-overflow-tooltip>
              <template #default="{ row }">{{ row.entries[0]?.summary || row.remark || '-' }}</template>
            </el-table-column>
            <el-table-column label="借方" width="105" align="right">
              <template #default="{ row }">{{ row.debit ? formatAmount(row.debit) : '' }}</template>
            </el-table-column>
            <el-table-column label="贷方" width="105" align="right">
              <template #default="{ row }">{{ row.credit ? formatAmount(row.credit) : '' }}</template>
            </el-table-column>
            <el-table-column label="状态" width="76" align="center">
              <template #default="{ row }">
                <el-tag size="small" :type="voucherStatusMeta(row.status).type">
                  {{ voucherStatusMeta(row.status).label }}
                </el-tag>
              </template>
            </el-table-column>
          </el-table>
          <AppPagination
            v-if="auxDrawer.history.vouchers.length > 0"
            v-model:page="auxPager.vouchers.page"
            v-model:page-size="auxPager.vouchers.pageSize"
            :total="auxDrawer.history.vouchers.length"
            :page-sizes="AUX_PAGE_SIZES"
            layout="total, sizes, prev, pager, next"
            size="small"
            align="left"
            hide-on-single-page
            class="aux-pager"
          />

          <div v-if="auxDrawer.historyState === 'denied'" class="aux-drawer__hint">
            历史单据加载失败（可能是权限不足），档案信息仍可查看
          </div>
        </div>
      </div>
    </el-drawer>

    <!-- 关联合同原件预览（同票据预览：PDF iframe / 图片直显） -->
    <el-dialog v-model="contractPreview.visible" :title="contractPreview.title" width="860px" top="4vh" destroy-on-close @closed="onContractPreviewClosed">
      <div v-loading="contractPreview.loading" class="aux-contract-preview__body">
        <iframe v-if="contractPreview.url && contractPreview.isPdf" :src="contractPreview.url" style="width: 100%; height: 70vh; border: none" />
        <el-image
          v-else-if="contractPreview.url"
          :src="contractPreview.url"
          fit="contain"
          style="width: 100%; max-height: 70vh"
          :preview-src-list="[contractPreview.url]"
        />
      </div>
    </el-dialog>

    <!-- AU-07 打印次数统计 -->
    <el-dialog v-model="printStats.visible" title="凭证打印统计" width="780px">
      <div v-loading="printStats.loading" class="print-stats">
        <el-descriptions v-if="printStats.data" :column="4" border size="small">
          <el-descriptions-item label="凭证总数">{{ printStats.data.total }}</el-descriptions-item>
          <el-descriptions-item label="已打印">{{ printStats.data.printed }}</el-descriptions-item>
          <el-descriptions-item label="未打印">{{ printStats.data.unprinted }}</el-descriptions-item>
          <el-descriptions-item label="累计打印次数">{{ printStats.data.totalPrintCount }}</el-descriptions-item>
        </el-descriptions>
        <el-table :data="printStatsRows" size="small" border style="margin-top: 12px" max-height="420">
          <el-table-column prop="word" label="凭证字" width="70" />
          <el-table-column label="凭证号" width="90">
            <template #default="{ row }">{{ pad(row.voucherNo) }}</template>
          </el-table-column>
          <el-table-column label="日期" width="110">
            <template #default="{ row }">{{ formatDate(row.voucherDate) }}</template>
          </el-table-column>
          <el-table-column prop="printCount" label="打印次数" width="90" align="right" />
          <el-table-column label="最近打印时间" width="170">
            <template #default="{ row }">{{ formatPrintTime(row.lastPrintedAt) }}</template>
          </el-table-column>
          <el-table-column prop="lastOperatorName" label="最近打印人" min-width="100" />
          <el-table-column prop="lastTemplate" label="模板" width="90" />
        </el-table>
      </div>
    </el-dialog>

    <!-- AU-07 单张凭证打印日志 -->
    <el-dialog v-model="printLogs.visible" :title="printLogs.title" width="680px">
      <el-table :data="printLogs.list" size="small" border max-height="420">
        <el-table-column label="打印时间" width="180">
          <template #default="{ row }">{{ formatPrintTime(row.printedAt) }}</template>
        </el-table-column>
        <el-table-column prop="operatorName" label="操作人" width="120" />
        <el-table-column prop="template" label="模板" min-width="120" />
      </el-table>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Plus, Search, Download, Paperclip, Tickets, Printer, DataAnalysis, CircleCheck } from '@element-plus/icons-vue'
import { voucherApi, partnerApi, employeeApi, projectApi, pluginApi, get, download as downloadFile, fileStamp } from '@/api'
import { recordFileUrl } from '@/api/voice'
import service from '@/api/http'
import { ok, usePagedList } from '@/composables/useList'
import { currentPeriod, formatAmount, formatDate, voucherStatusMeta, VOUCHER_WORDS } from '@/utils/format'
import { useUserStore } from '@/stores/user'
import { useBasicStore } from '@/stores/basic'
import AppPagination from '@/components/common/AppPagination.vue'
import PeriodPicker from '@/components/common/PeriodPicker.vue'

const router = useRouter()
const route = useRoute()
const userStore = useUserStore()
const basicStore = useBasicStore()

/** 旧四维兼容字段映射：后端新凭证已镜像到 aux/auxNames，这里仍兜底历史行 */
const LEGACY_AUX_FIELDS: Record<string, { id: string; name: string }> = {
  partner: { id: 'partnerId', name: 'partnerName' },
  department: { id: 'departmentId', name: 'departmentName' },
  project: { id: 'projectId', name: 'projectName' },
  employee: { id: 'employeeId', name: 'employeeName' },
}
const LINKABLE_AUX_TIPS: Record<string, string> = {
  partner: '点击查看往来单位档案',
  project: '点击查看项目档案与关联合同',
  employee: '点击查看员工档案',
}

interface AuxTagItem {
  code: string
  valueId: string
  name: string
  link: boolean
  tip: string
  type?: 'warning'
}

/** 凭证分录的辅助核算标签：维度来自定义 + 行内历史维度，不写死枚举 */
function auxItems(row: any): AuxTagItem[] {
  const codes: string[] = basicStore.auxDimensions.map((d) => d.code)
  for (const code of [...Object.keys(row?.aux ?? {}), ...Object.keys(row?.auxNames ?? {})]) {
    if (!codes.includes(code)) codes.push(code)
  }
  const items: AuxTagItem[] = []
  for (const code of codes) {
    const legacy = LEGACY_AUX_FIELDS[code]
    const valueId = row?.aux?.[code] ?? (legacy ? row?.[legacy.id] : undefined)
    if (!valueId) continue
    const name =
      row?.auxNames?.[code] ?? (legacy ? row?.[legacy.name] : undefined) ?? valueId
    const link = code in LINKABLE_AUX_TIPS
    items.push({
      code,
      valueId: String(valueId),
      name: code === 'employee' && !name ? '员工' : String(name),
      link,
      tip: LINKABLE_AUX_TIPS[code] ?? '',
      type: code === 'employee' ? 'warning' : undefined,
    })
  }
  return items
}

/**
 * 支持外部带筛选跳进来（如语音助手执行完「查看草稿凭证」）：
 * `/voucher/list?status=draft&period=202611`
 */
function queryPeriod(): number | undefined {
  const raw = route.query.period
  if (!raw) return undefined
  const n = Number(raw)
  return Number.isInteger(n) && n >= 190001 && n <= 999912 ? n : undefined
}

function queryStatus(): string {
  const raw = String(route.query.status ?? '')
  return ['draft', 'approved', 'posted', 'cancelled'].includes(raw) ? raw : ''
}

/** 凭证字筛选：只接受系统内置凭证字，避免脏参数打到后端 */
function queryWord(): string {
  const raw = String(route.query.word ?? '')
  return VOUCHER_WORDS.some((w) => w.value === raw) ? raw : ''
}

const period = ref<number>(queryPeriod() ?? currentPeriod())

const { list, total, loading, query, load, search, handleSize, reset } = usePagedList({
  // 注意：keyword 走后端 keyword（摘要/科目/备注模糊匹配），不要映射成 word，
  // word 是「凭证字」（记/收/付）精确等值，映射过去会让搜索永远查不到数据
  fetcher: (params) => voucherApi.list({ ...params, period: period.value }),
  defaultParams: {
    page: 1,
    pageSize: 20,
    status: queryStatus(),
    word: queryWord(),
    keyword: String(route.query.keyword ?? ''),
  },
})

function pad(n: number): string {
  return String(n ?? 0).padStart(4, '0')
}

/** AU-07 未打印筛选切换：清除时复位为 false，避免把空值带给后端 */
function onUnprintedChange(v: any) {
  query.value.unprinted = v === true
  search()
}

function onReset() {
  query.value.status = ''
  query.value.word = ''
  query.value.keyword = ''
  query.value.unprinted = false
  reset()
}

watch(period, () => {
  query.value.page = 1
  load()
})

/** 已经在凭证列表页时再次带参数跳进来（只改 query），同步筛选条件 */
watch(
  () => route.fullPath,
  async () => {
    const nextPeriod = queryPeriod()
    if (nextPeriod && nextPeriod !== period.value) {
      period.value = nextPeriod
    }
    query.value.status = queryStatus()
    query.value.word = queryWord()
    query.value.page = 1
    await load()
    await handleVoucherIdQuery()
  },
)

async function onApprove(voucher: any) {
  try {
    await ElMessageBox.prompt(
      `确认审核「${voucher.word} 第 ${pad(voucher.voucherNo)} 号」凭证吗？审核后仍需执行「记账」才计入账簿与报表。请输入「审核」确认。`,
      '审核凭证',
      {
        type: 'warning',
        confirmButtonText: '确认审核',
        cancelButtonText: '取消',
        inputPlaceholder: '请输入「审核」',
        inputValidator: (v: string) => (v && v.trim() === '审核' ? true : '请输入「审核」两个字以确认'),
      },
    )
  } catch {
    return
  }
  try {
    await voucherApi.approve(voucher.id)
    ok('审核成功')
    load()
  } catch {
    /* 错误已提示 */
  }
}

/** VO-09 记账 */
async function onPost(voucher: any) {
  try {
    await ElMessageBox.prompt(
      `确认将「${voucher.word} 第 ${pad(voucher.voucherNo)} 号」记账吗？记账后凭证进入账簿、报表与期末结转取数口径，并生成资金单据。请输入「记账」确认。`,
      '凭证记账',
      {
        type: 'warning',
        confirmButtonText: '确认记账',
        cancelButtonText: '取消',
        inputPlaceholder: '请输入「记账」',
        inputValidator: (v: string) => (v && v.trim() === '记账' ? true : '请输入「记账」两个字以确认'),
      },
    )
  } catch {
    return
  }
  try {
    await voucherApi.post(voucher.id)
    ok('记账成功')
    load()
  } catch {
    /* 错误已提示 */
  }
}

/** VO-09 取消记账 */
async function onUnpost(voucher: any) {
  try {
    await ElMessageBox.confirm(
      `确认取消「${voucher.word} 第 ${pad(voucher.voucherNo)} 号」的记账吗？取消后凭证回到已审核未入账，退出账簿与报表，并删除由本凭证生成的资金单据。`,
      '取消记账',
      { type: 'warning', confirmButtonText: '确认取消记账', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  try {
    await voucherApi.unpost(voucher.id)
    ok('已取消记账')
    load()
  } catch {
    /* 错误已提示 */
  }
}

// ============ 批量记账 / 批量取消记账（多选卡片） ============
const selectedIds = ref<string[]>([])
const printingPdf = ref(false)
const batchLoading = ref(false)
const batchResult = ref<{ ok: Array<{ id: string; no: string }>; failed: Array<{ id: string; no: string; message: string }> } | null>(null)
const batchResultTitle = computed(() => {
  const r = batchResult.value
  if (!r) return ''
  return `成功 ${r.ok.length} 张，失败 ${r.failed.length} 张`
})
function toggleSelect(id: string, checked: boolean) {
  if (checked) {
    if (!selectedIds.value.includes(id)) selectedIds.value = [...selectedIds.value, id]
  } else {
    selectedIds.value = selectedIds.value.filter((x) => x !== id)
  }
}
async function runBatch(action: 'post' | 'unpost') {
  const ids = [...selectedIds.value]
  if (!ids.length) return
  const label = action === 'post' ? '批量记账' : '批量取消记账'
  try {
    await ElMessageBox.confirm(`确认对已选的 ${ids.length} 张凭证执行「${label}」吗？逐张处理，部分失败不影响其他凭证。`, label, {
      type: 'warning',
      confirmButtonText: '确认执行',
      cancelButtonText: '取消',
    })
  } catch {
    return
  }
  batchLoading.value = true
  try {
    const res = action === 'post' ? await voucherApi.batchPost(ids) : await voucherApi.batchUnpost(ids)
    batchResult.value = res
    selectedIds.value = res.ok.map((x) => x.id)
    if (res.failed.length === 0) ElMessage.success(`${label}成功 ${res.ok.length} 张`)
    else ElMessage.warning(`${label}完成：成功 ${res.ok.length} 张，失败 ${res.failed.length} 张`)
    load()
  } catch {
    /* 错误已提示 */
  } finally {
    batchLoading.value = false
  }
}
function onBatchPost() {
  return runBatch('post')
}
function onBatchUnpost() {
  return runBatch('unpost')
}
/** VO-15 批量审核：逐张复用单张审核校验（自审限制/期间/附件/状态），部分失败列出原因 */
async function onBatchApprove() {
  const ids = [...selectedIds.value]
  if (!ids.length) {
    ElMessage.warning('请先选择要审核的凭证')
    return
  }
  try {
    await ElMessageBox.confirm(`确认对已选的 ${ids.length} 张凭证执行「批量审核」吗？逐张处理，部分失败不影响其他凭证。`, '批量审核', {
      type: 'warning',
      confirmButtonText: '确认执行',
      cancelButtonText: '取消',
    })
  } catch {
    return
  }
  batchLoading.value = true
  try {
    const res = await voucherApi.batchApprove(ids)
    batchResult.value = res
    // 保留失败项为已选，便于查看原因后逐张处理；成功项取消勾选
    selectedIds.value = res.failed.map((x) => x.id)
    if (res.failed.length === 0) ElMessage.success(`批量审核成功 ${res.ok.length} 张`)
    else ElMessage.warning(`批量审核完成：成功 ${res.ok.length} 张，失败 ${res.failed.length} 张`)
    load()
  } catch {
    /* 错误已提示 */
  } finally {
    batchLoading.value = false
  }
}

// ============ VO-07 单据：关联票据 / 上传附件 ============
const uploadingId = ref<string>('')
const evidence = reactive({
  visible: false,
  loading: false,
  label: '',
  voucherId: '',
  linkedReceipts: [] as any[],
  candidates: [] as any[],
  files: [] as any[],
})
function formatBytes(size: number): string {
  const n = Number(size) || 0
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(2)} MB`
}
async function loadEvidence(voucherId: string) {
  evidence.loading = true
  try {
    const res: any = await voucherApi.evidence(voucherId)
    evidence.linkedReceipts = res?.linkedReceipts ?? []
    // 可关联列表：已关联的排前面（显示为「已关联」），其余按原顺序
    evidence.candidates = res?.receipts ?? []
    evidence.files = res?.attachments ?? []
  } catch {
    /* 错误已提示 */
  } finally {
    evidence.loading = false
  }
}
function viewReceipt(row: any) {
  const receiptId = row?.receiptId || row?.id
  if (!receiptId) return
  router.push({ path: '/voucher/receipt-ledger', query: { receiptId } })
}
const highlightVoucherId = ref('')
let lastVoucherQueryId = ''
async function handleVoucherIdQuery() {
  const raw = route.query.voucherId
  const id = Array.isArray(raw) ? String(raw[0] || '') : typeof raw === 'string' ? raw.trim() : ''
  if (!id) {
    highlightVoucherId.value = ''
    lastVoucherQueryId = ''
    return
  }
  if (lastVoucherQueryId === id) return
  lastVoucherQueryId = id
  try {
    const d: any = await voucherApi.detail(id)
    if (d?.period && Number(d.period) !== period.value) {
      period.value = Number(d.period)
    }
    highlightVoucherId.value = id
    await openEvidence(d)
    await nextTick()
    const el = document.getElementById('voucher-card-' + id)
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' })
  } catch {
    lastVoucherQueryId = ''
  }
}
async function openEvidence(voucher: any) {
  evidence.voucherId = voucher.id
  evidence.label = `${voucher.word} 第 ${pad(voucher.voucherNo)} 号`
  evidence.linkedReceipts = []
  evidence.candidates = []
  evidence.files = []
  evidence.visible = true
  await loadEvidence(voucher.id)
}
async function onUploadEvidence(voucher: any, file: any) {
  if (!file) return
  uploadingId.value = voucher.id
  try {
    await voucherApi.uploadAttachment(voucher.id, file)
    ElMessage.success('附件已上传')
    load()
    if (evidence.visible && evidence.voucherId === voucher.id) await loadEvidence(voucher.id)
  } catch {
    /* 错误已提示 */
  } finally {
    uploadingId.value = ''
  }
}
async function onAttachReceipt(row: any) {
  try {
    await voucherApi.attachReceipt(evidence.voucherId, row.id)
    ElMessage.success('票据已关联')
    load()
    await loadEvidence(evidence.voucherId)
  } catch {
    /* 错误已提示 */
  }
}
async function onDetachReceipt(row: any) {
  try {
    await ElMessageBox.confirm(`确认取消关联票据「${row.fileName || ''}」吗？`, '取消关联', { type: 'warning' })
  } catch {
    return
  }
  try {
    await voucherApi.detachReceipt(evidence.voucherId, row.receiptId)
    ElMessage.success('已取消关联')
    load()
    await loadEvidence(evidence.voucherId)
  } catch {
    /* 错误已提示 */
  }
}
async function onDownloadAttachment(row: any) {
  try {
    await voucherApi.downloadAttachment(evidence.voucherId, row.id, row.fileName || 'attachment')
  } catch {
    /* 错误已提示 */
  }
}
function isPreviewable(row: any): boolean {
  const mime = String(row?.mimeType || '')
  const name = String(row?.fileName || '')
  return mime === 'application/pdf' || /^image\//i.test(mime) || /\.(pdf|png|jpe?g|webp|gif|bmp)$/i.test(name)
}
async function onPreviewReceiptFile(row: any) {
  try {
    // 优先按凭证附件读取：VO-07 后附件表存相对 uploads 根的路径，不能假定
    // voice 插件的 fin_receipt.storage_path 一定带 uploads/ 前缀。
    const attachment = evidence.files.find(
      (f: any) => f.id === row?.receiptId || f.id === row?.id || f.fileName === row?.fileName,
    )
    let res: any
    if (attachment) {
      res = await service.get(`/vouchers/${evidence.voucherId}/attachments/${attachment.id}/preview`, {
        responseType: 'blob',
      })
    } else {
      const receiptId = row?.receiptId || row?.id
      if (!receiptId) return
      res = await service.get(recordFileUrl(receiptId), { responseType: 'blob' })
    }
    const blob = res.data instanceof Blob ? res.data : new Blob([res?.data ?? res], { type: row?.mimeType || 'application/pdf' })
    receiptIsPdf.value = blob.type === 'application/pdf' || /\.pdf$/i.test(row.fileName ?? '')
    if (receiptUrl.value) URL.revokeObjectURL(receiptUrl.value)
    receiptUrl.value = URL.createObjectURL(blob)
    receiptName.value = row.fileName || '票据预览'
    receiptVisible.value = true
  } catch {
    ElMessage.error('无法加载票据文件')
  }
}
async function onPreviewAttachment(row: any) {
  if (!evidence.voucherId || !row?.id) return
  try {
    const res: any = await voucherApi.previewAttachment(evidence.voucherId, row.id)
    const blob = res instanceof Blob ? res : new Blob([res], { type: row.mimeType || 'application/octet-stream' })
    receiptIsPdf.value = blob.type === 'application/pdf' || /\.pdf$/i.test(row.fileName ?? '')
    if (receiptUrl.value) URL.revokeObjectURL(receiptUrl.value)
    receiptUrl.value = URL.createObjectURL(blob)
    receiptName.value = row.fileName || '附件预览'
    receiptVisible.value = true
  } catch {
    ElMessage.error('无法加载附件文件')
  }
}
async function onRemoveAttachment(row: any) {
  try {
    await ElMessageBox.confirm(`确认移除附件「${row.fileName || ''}」吗？移除后文件不可恢复。`, '移除附件', { type: 'warning' })
  } catch {
    return
  }
  try {
    await voucherApi.removeAttachment(evidence.voucherId, row.id)
    ElMessage.success('附件已移除')
    load()
    await loadEvidence(evidence.voucherId)
  } catch {
    /* 错误已提示 */
  }
}

// ============ VO-06 修改记录 ============
const history = reactive({
  visible: false,
  loading: false,
  label: '',
  rows: [] as any[],
})
async function onRevisions(voucher: any) {
  history.label = `${voucher.word} 第 ${pad(voucher.voucherNo)} 号`
  history.rows = []
  history.visible = true
  history.loading = true
  try {
    const res: any = await voucherApi.revisions(voucher.id)
    // 最新的修改排最上面，便于先看最近一次改了什么
    history.rows = (Array.isArray(res) ? res : []).slice().sort((a: any, b: any) => Number(b.revNo) - Number(a.revNo))
  } catch {
    /* 错误已提示 */
  } finally {
    history.loading = false
  }
}

// ============ AU-04 / AU-03 状态时间轴与操作记录 ============
const STATUS_TEXT: Record<string, string> = {
  draft: '未审核',
  approved: '已审核',
  posted: '已入账',
  cancelled: '已作废',
  deleted: '已删除',
}
const statusText = (s: string | null) => (s ? STATUS_TEXT[s] ?? s : '新建')
function summarizeValue(v: string | null | undefined) {
  if (!v) return '-'
  try {
    const obj = JSON.parse(v)
    const parts: string[] = []
    for (const key of ['debitTotal', 'creditTotal', 'amount', 'status', 'word', 'voucherNo', 'voucherDate', 'period']) {
      if (obj[key] !== undefined && obj[key] !== null) parts.push(`${key}=${obj[key]}`)
    }
    return parts.length ? parts.join('，') : JSON.stringify(obj).slice(0, 120)
  } catch {
    return String(v).slice(0, 120)
  }
}
const audit = reactive({
  visible: false,
  loading: false,
  label: '',
  tab: 'status',
  statusLogs: [] as any[],
  logs: [] as any[],
})
async function openAudit(voucher: any) {
  audit.label = `${voucher.word} 第 ${pad(voucher.voucherNo)} 号`
  audit.statusLogs = []
  audit.logs = []
  audit.tab = 'status'
  audit.visible = true
  audit.loading = true
  try {
    const [statusLogs, logRes] = await Promise.all([
      voucherApi.statusLogs(voucher.id).catch(() => []),
      voucherApi.logs(voucher.id).catch(() => null),
    ])
    audit.statusLogs = Array.isArray(statusLogs) ? statusLogs : []
    audit.logs = Array.isArray((logRes as any)?.list) ? (logRes as any).list : []
  } finally {
    audit.loading = false
  }
}

async function onUnapprove(voucher: any) {
  let reason = ''
  try {
    const res = await ElMessageBox.prompt(
      `确认反审核「${voucher.word} 第 ${pad(voucher.voucherNo)} 号」吗？反审核后退回未审核，原审核人与审核时间会保留在凭证上。`,
      '反审核',
      {
        type: 'warning',
        confirmButtonText: '确认反审核',
        cancelButtonText: '取消',
        inputPlaceholder: '反审核原因（可选）',
      },
    )
    reason = res.value ?? ''
  } catch {
    return
  }
  try {
    await voucherApi.unapprove(voucher.id, reason.trim() || undefined)
    ok('反审核成功')
    load()
  } catch {
    /* 错误已提示 */
  }
}

async function onCancel(voucher: any) {
  let reason = ''
  try {
    const res = await ElMessageBox.prompt(
      '作废后该凭证不再计入账簿，但凭证号仍保留（不会断号）。请填写作废原因：',
      '作废凭证',
      {
        confirmButtonText: '确认作废',
        cancelButtonText: '取消',
        inputPlaceholder: '如：金额录入错误（至少 2 个字）',
        inputValidator: (v: string) => (v && v.trim().length >= 2 ? true : '请填写作废原因（至少 2 个字）'),
      },
    )
    reason = res.value ?? ''
  } catch {
    return
  }
  try {
    await voucherApi.cancel(voucher.id, reason.trim())
    ok('已作废')
    load()
  } catch {
    /* 错误已提示 */
  }
}

async function onEdit(voucher: any) {
  // 只有草稿可改；模板已按状态收起修改入口，这里再做一次兜底守卫。
  if (voucher.status === 'posted') {
    ElMessage.warning('已入账凭证不可直接修改，请先取消记账并反审核')
    return
  }
  if (voucher.status !== 'draft') {
    ElMessage.warning('仅草稿凭证可以直接修改，已审核凭证请先反审核')
    return
  }
  router.push({ path: '/voucher/create', query: { id: voucher.id } })
}

/** 复制凭证：跳转到录入页并按复制数据预填（作为新凭证） */
function onCopy(voucher: any) {
  router.push({ path: '/voucher/create', query: { copyFrom: voucher.id } })
}

/** 只有「已审核/已入账、未被红冲、且不是红冲凭证本身」才可红冲（作废仍仅草稿） */
function canReverse(voucher: any): boolean {
  return (
    (voucher.status === 'approved' || voucher.status === 'posted') &&
    !voucher.isReversal &&
    !voucher.reversedById
  )
}

/** 红冲弹窗状态：日期可指定，跨期时必须填原因 */
const reversal = reactive({
  visible: false,
  loading: false,
  voucher: null as any,
  label: '',
  date: '',
  reason: '',
  originalPeriod: 0,
})

/** 所选红冲日期是否跨期（跨期红冲要求原因必填） */
const reversalCrossPeriod = computed(() => {
  if (!reversal.visible || !reversal.originalPeriod) return false
  const value = reversal.date || reversalDefaultDate()
  const p = Number(value.replace(/-/g, '').slice(0, 6))
  return p !== reversal.originalPeriod
})

/** 默认红冲日期 = 原凭证期间末日，保证同期红冲时本期发生额自然抵减为 0 */
function reversalDefaultDate(): string {
  const p = reversal.originalPeriod
  if (!p) return ''
  const y = Math.floor(p / 100)
  const m = p % 100
  return new Date(y, m, 0).toISOString().slice(0, 10)
}

function onReverse(voucher: any) {
  reversal.voucher = voucher
  reversal.label = `${voucher.word}-${pad(voucher.voucherNo)}`
  reversal.originalPeriod = Number(voucher.period) || 0
  reversal.date = ''
  reversal.reason = ''
  reversal.visible = true
}

async function submitReverse() {
  const voucher = reversal.voucher
  if (!voucher) return
  const reason = reversal.reason.trim()
  if (reversalCrossPeriod.value && reason.length < 2) {
    ElMessage.warning('跨期红冲必须填写冲销原因（至少 2 个字）')
    return
  }
  reversal.loading = true
  try {
    await voucherApi.reverse(voucher.id, {
      reason: reason || undefined,
      reversalDate: reversal.date || undefined,
    })
    ElMessage.success('红字冲销成功')
    reversal.visible = false
    load()
  } catch {
    /* 错误已提示 */
  } finally {
    reversal.loading = false
  }
}

async function onRemove(voucher: any) {
  try {
    await ElMessageBox.prompt(
      `确认删除「${voucher.word} 第 ${pad(voucher.voucherNo)} 号」凭证吗？仅草稿凭证可删除，删除后凭证号不复用。请输入「删除」确认。`,
      '删除凭证',
      {
        type: 'warning',
        confirmButtonText: '确认删除',
        cancelButtonText: '取消',
        inputPlaceholder: '请输入「删除」',
        inputValidator: (v: string) => (v && v.trim() === '删除' ? true : '请输入「删除」两个字以确认'),
      },
    )
  } catch {
    return
  }
  try {
    await voucherApi.remove(voucher.id)
    ok('删除成功')
    load()
  } catch {
    /* 错误已提示 */
  }
}

// ============ 附件/单据预览弹窗状态 ============
const receiptVisible = ref(false)
const receiptUrl = ref('')
const receiptName = ref('')
const receiptIsPdf = ref(false)

/** 关闭预览时释放 blob URL */
function onReceiptClosed() {
  if (receiptUrl.value) {
    URL.revokeObjectURL(receiptUrl.value)
    receiptUrl.value = ''
  }
}

// ============ 辅助核算档案抽屉：往来单位 / 项目（含关联合同）/ 员工 ============
/** 收付款单类型（与现金银行插件保持一致） */
const AUX_BIZ_TYPES: Record<string, string> = {
  receipt: '收款单',
  payment: '付款单',
  transfer: '转账单',
  expense: '费用报销',
  income: '营业收入',
}
const AUX_BIZ_TAG: Record<string, string> = {
  receipt: 'success',
  payment: 'warning',
  transfer: 'primary',
  expense: 'danger',
  income: 'info',
}
const AUX_STATUS_TAG: Record<string, string> = {
  draft: 'info',
  approved: 'success',
  paid: 'success',
  repaid: 'success',
  rejected: 'danger',
  cancelled: 'danger',
}
const AUX_LOAN_STATUS: Record<string, string> = {
  draft: '草稿',
  approved: '已放款',
  repaid: '已还清',
  rejected: '已驳回',
}
const AUX_CLAIM_STATUS: Record<string, string> = {
  draft: '草稿',
  approved: '已审核',
  paid: '已付款',
  rejected: '已驳回',
}
const AUX_PAYROLL_STATUS: Record<string, string> = {
  draft: '草稿',
  approved: '已计提',
  paid: '已发放',
}

const emptyAuxHistory = () => ({
  totals: { debit: 0, credit: 0, net: 0 },
  vouchers: [] as any[],
  cashFlows: [] as any[],
  loans: [] as any[],
  claims: [] as any[],
  payrolls: [] as any[],
})

const auxDrawer = reactive({
  visible: false,
  kind: '' as 'partner' | 'project' | 'employee' | '',
  id: '',
  name: '',
  loading: false,
  data: null as any,
  /** 项目详情解析出的客户往来单位名 */
  partnerName: '',
  /** 关联合同（contracts 插件） */
  contracts: [] as any[],
  contractsState: 'hidden' as 'hidden' | 'loading' | 'ok' | 'denied',
  /** 历史单据：凭证 / 收付款单 / 借款 / 报销 / 工资 */
  history: emptyAuxHistory() as ReturnType<typeof emptyAuxHistory>,
  historyState: 'hidden' as 'hidden' | 'loading' | 'ok' | 'denied',
})

const periodLabel = (p?: number) => (p ? `${Math.floor(p / 100)}年${p % 100}月` : '-')

/**
 * 抽屉内各列表的本地分页状态。
 *
 * 历史单据是一次性聚合返回的（单档案量级有限），所以在内存里切片，
 * 不额外打接口；每页 10 条，切到别的档案时统一回到第 1 页。
 */
const AUX_PAGE_SIZES = [10, 20, 50]
const auxPager = reactive({
  contracts: { page: 1, pageSize: 10 },
  cashFlows: { page: 1, pageSize: 10 },
  loans: { page: 1, pageSize: 10 },
  claims: { page: 1, pageSize: 10 },
  payrolls: { page: 1, pageSize: 10 },
  vouchers: { page: 1, pageSize: 10 },
})
type AuxPagerKey = keyof typeof auxPager

/** 按当前分页状态切出当前页数据（模板里直接调用） */
function auxPage<T>(list: T[] | undefined, key: AuxPagerKey): T[] {
  const { page, pageSize } = auxPager[key]
  const rows = list ?? []
  const start = (page - 1) * pageSize
  return rows.slice(start, start + pageSize)
}

/** 切换档案 / 重新加载时回到第 1 页，避免停在越界页码上看空白表 */
function resetAuxPager(): void {
  for (const pager of Object.values(auxPager)) pager.page = 1
}

/** 收付款单小计：收款 / 付款分别累计笔数与金额 */
const auxFlowTotals = computed(() => {
  const t = { receipt: 0, payment: 0, receiptCount: 0, paymentCount: 0 }
  for (const f of auxDrawer.history.cashFlows) {
    const amount = Number(f.amount) || 0
    if (f.bizType === 'receipt' || f.bizType === 'income') {
      t.receipt += amount
      t.receiptCount += 1
    } else if (f.bizType === 'payment' || f.bizType === 'expense') {
      t.payment += amount
      t.paymentCount += 1
    }
  }
  return t
})

const auxLoanTotals = computed(() => {
  let amount = 0
  let outstanding = 0
  for (const l of auxDrawer.history.loans) {
    amount += Number(l.amount) || 0
    outstanding += Number(l.outstanding) || 0
  }
  return { amount, outstanding }
})

const auxClaimTotal = computed(() =>
  auxDrawer.history.claims.reduce((s: number, c: any) => s + (Number(c.amount) || 0), 0),
)

const auxTitle = computed(() => {
  const label =
    ({ partner: '往来单位档案', project: '项目档案', employee: '员工档案' } as Record<string, string>)[auxDrawer.kind] ??
    '辅助核算'
  return `${label}${auxDrawer.name ? ` · ${auxDrawer.name}` : ''}`
})

const partnerTypeLabel = (t?: string) =>
  (({ customer: '客户', supplier: '供应商', both: '客户兼供应商' }) as Record<string, string>)[t ?? ''] ?? t ?? '-'

/** 合同插件是否可用（installed + enabled），只检测一次 */
const contractsPluginOk = ref<boolean | null>(null)
async function ensureContractsPlugin(): Promise<boolean> {
  if (contractsPluginOk.value !== null) return contractsPluginOk.value
  try {
    const installed = await pluginApi.installed()
    const c = (installed ?? []).find((p: any) => p.manifest?.id === 'contracts')
    contractsPluginOk.value = Boolean(c && c.enabled !== false && !(c as any).missingDependencies?.length)
  } catch {
    contractsPluginOk.value = false
  }
  return contractsPluginOk.value
}

async function openAux(kind: string, id: string, name?: string) {
  if (!id || !(kind in LINKABLE_AUX_TIPS)) return
  resetAuxPager()
  Object.assign(auxDrawer, {
    visible: true,
    kind: kind as 'partner' | 'project' | 'employee',
    id,
    name: name ?? '',
    loading: true,
    data: null,
    partnerName: '',
    contracts: [],
    contractsState: 'hidden',
    history: emptyAuxHistory(),
    historyState: 'hidden',
  })
  // 档案信息与历史单据互不阻塞：档案先到先看，历史单据并行加载
  const historyTask = loadAuxHistory(kind as 'partner' | 'project' | 'employee', id)
  try {
    if (kind === 'partner') {
      auxDrawer.data = await partnerApi.detail(id)
    } else if (kind === 'employee') {
      auxDrawer.data = await employeeApi.detail(id)
    } else if (kind === 'project') {
      auxDrawer.data = await projectApi.detail(id)
      // 项目客户 → 顺手解析往来单位名，可继续点进去
      if (auxDrawer.data?.partnerId) {
        partnerApi
          .detail(auxDrawer.data.partnerId)
          .then((p: any) => (auxDrawer.partnerName = p?.name ?? ''))
          .catch(() => {})
      }
      // 关联合同（需安装 contracts 插件且有权限；否则降级为提示）
      const pluginOk = await ensureContractsPlugin()
      const permOk = userStore.hasPermission('contracts') || userStore.hasRole('admin')
      if (pluginOk && permOk) {
        auxDrawer.contractsState = 'loading'
        try {
          const res: any = await get('/contracts', { projectId: id, page: 1, pageSize: 50 })
          auxDrawer.contracts = res?.list ?? res?.items ?? []
          auxDrawer.contractsState = 'ok'
        } catch {
          auxDrawer.contractsState = 'denied'
        }
      } else if (pluginOk) {
        auxDrawer.contractsState = 'denied'
      }
    }
  } catch {
    auxDrawer.data = null
    ElMessage.error('档案加载失败')
  } finally {
    auxDrawer.loading = false
  }
  await historyTask
}

/**
 * 历史单据：这个单位 / 这个人 / 这个项目名下发生过的凭证、收付款单、
 * 借款、报销、工资。内核一次聚合返回；失败只降级提示，不影响档案展示。
 */
async function loadAuxHistory(kind: 'partner' | 'project' | 'employee', id: string) {
  auxDrawer.historyState = 'loading'
  try {
    const res: any = await voucherApi.auxHistory(kind, id)
    auxDrawer.history = { ...emptyAuxHistory(), ...(res ?? {}) }
    auxDrawer.historyState = 'ok'
  } catch {
    auxDrawer.history = emptyAuxHistory()
    auxDrawer.historyState = 'denied'
  }
}

// ---- 关联合同原件预览（加密落盘 → 解密流式输出 → blob 内嵌查看） ----
const contractPreview = reactive({
  visible: false,
  loading: false,
  url: '',
  title: '',
  isPdf: false,
})

async function onAuxContractPreview(row: any) {
  if (!row?.hasFile) return
  contractPreview.title = `${row.code} ${row.name}${row.fileName ? ` — ${row.fileName}` : ''}`
  contractPreview.visible = true
  contractPreview.loading = true
  try {
    const res = await service.get(`/contracts/${row.id}/download`, { responseType: 'blob' })
    const blob = res.data instanceof Blob ? res.data : new Blob([res.data])
    const isPdf = blob.type === 'application/pdf' || /\.pdf$/i.test(row.fileName ?? '')
    const isImage = blob.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp)$/i.test(row.fileName ?? '')
    if (!isPdf && !isImage) {
      contractPreview.visible = false
      await downloadFile(`/contracts/${row.id}/download`, undefined, row.fileName || `${row.code}.pdf`)
      ElMessage.info('该格式暂不支持在线预览，已为您下载原件')
      return
    }
    contractPreview.isPdf = isPdf
    contractPreview.url = URL.createObjectURL(blob)
  } catch {
    contractPreview.visible = false
    ElMessage.error('合同原件加载失败')
  } finally {
    contractPreview.loading = false
  }
}

function onContractPreviewClosed() {
  if (contractPreview.url) {
    URL.revokeObjectURL(contractPreview.url)
    contractPreview.url = ''
  }
}

/** 导出/打印选择条件：有勾选按勾选 id，无勾选按当前筛选条件（与列表查询同口径） */
function selectionPayload(): Record<string, any> {
  if (selectedIds.value.length) return { ids: [...selectedIds.value] }
  return {
    period: period.value || undefined,
    word: query.value.word || undefined,
    status: query.value.status || undefined,
    keyword: query.value.keyword?.trim() || undefined,
  }
}
async function onExport() {
  try {
    await voucherApi.exportXlsx(selectionPayload(), `凭证导出_${fileStamp()}.xlsx`)
    ElMessage.success('导出成功')
  } catch {
    /* 错误已提示 */
  }
}
/** GAP-10 服务端 PDF 打印：含抬头/三栏签字/页码，同时写 AU-07 打印日志 */
async function onPrintPdf() {
  printingPdf.value = true
  try {
    await voucherApi.printPdf(selectionPayload(), `凭证打印_${fileStamp()}.pdf`)
    ElMessage.success('PDF 打印完成')
    await search()
  } catch {
    /* 错误已提示 */
  } finally {
    printingPdf.value = false
  }
}
/** VO-15 打印：后端返回每张凭证完整数据，前端按 A4 每张一页排版后调起打印 */
async function onPrint() {
  let data: { list: any[]; total: number }
  try {
    data = await voucherApi.printData(selectionPayload())
  } catch {
    return
  }
  // AU-07 打印成功后刷新列表，更新「已打印次数 / 未打印」标记
  load()
  const rows = data?.list ?? []
  if (!rows.length) {
    ElMessage.warning('没有可打印的凭证')
    return
  }
  const win = window.open('', '_blank', 'width=920,height=1000')
  if (!win) {
    ElMessage.warning('打印窗口被浏览器拦截，请允许本页弹出窗口后重试')
    return
  }
  const esc = (s: any) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)
  const money = (n: any) => (Number(n) || 0).toFixed(2)
  const pages = rows
    .map((v) => {
      const lines = (v.entries ?? [])
        .map(
          (e: any) => `<tr>
            <td>${esc(e.summary)}</td>
            <td>${esc(`${e.accountCode ?? ''} ${e.accountName ?? ''}`.trim())}</td>
            <td class="num">${money(e.debit)}</td>
            <td class="num">${money(e.credit)}</td>
          </tr>`,
        )
        .join('')
      return `<section class="page">
        <h1>记账凭证</h1>
        <div class="meta">
          <span>日期：${esc(String(v.voucherDate ?? '').slice(0, 10))}</span>
          <span>${esc(v.word)} 第 ${pad(v.voucherNo)} 号</span>
          <span>期间：${esc(v.period)}</span>
          <span>状态：${esc(v.statusName)}</span>
        </div>
        <table>
          <thead><tr><th style="width:30%">摘要</th><th style="width:32%">会计科目</th><th style="width:19%">借方金额</th><th style="width:19%">贷方金额</th></tr></thead>
          <tbody>${lines}
            <tr class="total"><td colspan="2">合计</td><td class="num">${money(v.debitTotal)}</td><td class="num">${money(v.creditTotal)}</td></tr>
          </tbody>
        </table>
        <div class="foot">
          <span>制单：${esc(v.createdByName)}</span>
          <span>审核：${esc(v.approvedByName)}</span>
          <span>记账：${esc(v.postedByName)}</span>
        </div>
        ${v.remark ? `<div class="remark">备注：${esc(v.remark)}</div>` : ''}
      </section>`
    })
    .join('')
  win.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8" /><title>凭证打印</title><style>
    @page { size: A4; margin: 14mm; }
    body { font-family: 'Microsoft YaHei', SimSun, sans-serif; color: #111; margin: 0; }
    .page { page-break-after: always; padding: 4mm 0; }
    .page:last-child { page-break-after: auto; }
    h1 { text-align: center; font-size: 20px; letter-spacing: 4px; margin: 0 0 10px; }
    .meta { display: flex; justify-content: space-between; font-size: 12px; margin-bottom: 8px; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { border: 1px solid #333; padding: 5px 6px; vertical-align: top; }
    th { background: #f2f2f2; }
    td.num { text-align: right; font-variant-numeric: tabular-nums; }
    tr.total td { font-weight: bold; }
    .foot { display: flex; justify-content: space-between; font-size: 12px; margin-top: 10px; }
    .remark { font-size: 12px; margin-top: 6px; }
  </style></head><body>${pages}</body></html>`)
  win.document.close()
  win.focus()
  window.setTimeout(() => win.print(), 250)
}

/** AU-07 打印时间展示（本地时区 YYYY-MM-DD HH:mm:ss） */
function formatPrintTime(t: any): string {
  if (!t) return '-'
  const d = new Date(t)
  if (Number.isNaN(d.getTime())) return String(t)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/** AU-07 打印次数统计弹窗 */
const printStats = reactive<{ visible: boolean; loading: boolean; data: any }>({
  visible: false,
  loading: false,
  data: null,
})
const printStatsRows = computed<any[]>(() => printStats.data?.list ?? [])
async function onPrintStats() {
  printStats.visible = true
  printStats.loading = true
  try {
    printStats.data = await voucherApi.printStats({ period: period.value || undefined })
  } catch {
    printStats.data = null
  } finally {
    printStats.loading = false
  }
}

/** AU-07 单张凭证打印日志 */
const printLogs = reactive<{ visible: boolean; title: string; list: any[] }>({
  visible: false,
  title: '打印记录',
  list: [],
})
async function openPrintLogs(voucher: any) {
  try {
    const res = await voucherApi.printLogs(voucher.id)
    printLogs.title = `${voucher.word} 第 ${pad(voucher.voucherNo)} 号 · 打印记录`
    printLogs.list = res?.list ?? []
    printLogs.visible = true
  } catch {
    /* 错误已提示 */
  }
}

/** AU-10 全量校验附件磁盘哈希与登记哈希，异常时告警并列出明细 */
async function onVerifyAttachments() {
  try {
    const res = await voucherApi.verifyAttachments()
    const s = res.summary ?? {}
    const lines = [
      `共校验 ${s.total ?? 0} 个附件：正常 ${s.ok ?? 0}，哈希不一致 ${s.mismatch ?? 0}，磁盘缺失 ${s.missing ?? 0}`,
    ]
    for (const row of (res.abnormal ?? []).slice(0, 10)) {
      lines.push(`${row.fileName || row.attachmentId}：${row.status === 'missing' ? '磁盘文件缺失' : '哈希不一致'}`)
    }
    await ElMessageBox.alert(lines.join('\n'), '凭证附件哈希校验', {
      type: s.passed === false ? 'warning' : 'success',
    })
  } catch {
    /* 错误已提示 */
  }
}

/**
 * 断号检查（VO-05/AU-02）。
 * 凭证号要求连续；软删除会留下「已删号」，与「真断号」区分开：
 * 真断号（missing）说明有号从未落库，通常是外部导入或数据损坏，必须排查。
 */
async function onNumberCheck() {
  try {
    const res = await voucherApi.numberCheck(period.value, query.value.word || '记')
    const parts: string[] = []
    parts.push(`已用 ${res.existing.length} 个号`)
    if (res.deleted.length) parts.push(`已删号 ${res.deleted.map(pad).join('、')}`)
    if (res.missing.length) parts.push(`缺号 ${res.missing.map(pad).join('、')}`)
    if (res.duplicated.length) parts.push(`重号 ${res.duplicated.map(pad).join('、')}`)
    if (!res.missing.length && !res.duplicated.length) parts.push('号段连续')
    const detail = parts.join('；')
    if (res.missing.length || res.duplicated.length) {
      ElMessageBox.alert(detail, '断号检查：发现异常', { type: 'warning' })
    } else {
      ElMessage.success(detail)
    }
  } catch {
    // 错误提示由 http 拦截器统一弹出
  }
}

onMounted(async () => {
  basicStore.loadAuxDimensions()
  await load()
  await handleVoucherIdQuery()
})
</script>

<style scoped lang="scss">
.voucher-card {
  border: 1px solid var(--app-border);
  border-radius: 6px;
  margin-bottom: 12px;
  overflow: hidden;
  background: #fff;

  &--highlight {
    box-shadow: 0 0 0 2px var(--el-color-primary);
  }

  &__head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 12px;
    background: #f8fafc;
    border-bottom: 1px solid var(--app-border);
  }

  &__no {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 13px;
  }

  &__word {
    font-weight: 600;
  }

  &__no-text {
    color: #111827;
    font-weight: 600;
  }

  &__date {
    color: var(--app-text-secondary);
  }

  &__table {
    :deep(.el-table__cell) {
      padding: 5px 0;
    }
  }

  &__foot {
    display: flex;
    align-items: center;
    gap: 16px;
    padding: 6px 12px;
    border-top: 1px solid var(--app-border);
    font-size: 12px;
    color: var(--app-text-secondary);
  }

  &__remark {
    max-width: 260px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  &__totals {
    margin-left: auto;
    display: flex;
    gap: 16px;
  }
}

.aux-tag {
  margin-right: 4px;

  &--link {
    cursor: pointer;
    &:hover {
      opacity: 0.8;
    }
  }
}

// 辅助核算档案抽屉
.aux-drawer__body {
  min-height: 200px;
}
// 抽屉内分页条贴紧所属表格（全局 .page-pagination 默认 12px 间距）
.page-pagination.aux-pager {
  margin-top: 6px;
}
.aux-drawer__section-title {
  margin: 16px 0 8px;
  font-size: 14px;
  font-weight: 600;
  display: flex;
  align-items: baseline;
  gap: 8px;
}
.aux-drawer__section-sub {
  font-size: 12px;
  font-weight: 400;
  color: var(--app-text-secondary);
}
.aux-drawer__loading {
  height: 120px;
}
.aux-drawer__hint {
  margin-top: 12px;
  font-size: 12px;
  color: var(--app-text-secondary);
}
.aux-drawer__muted {
  color: var(--app-text-secondary);
  font-size: 12px;
}

// 历史业务汇总条
.aux-summary {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 20px;
  padding: 8px 12px;
  border: 1px solid var(--app-border);
  border-radius: 4px;
  background: #f8fafc;
  font-size: 12px;
  color: var(--app-text-secondary);

  &__item {
    b {
      color: #111827;
      font-size: 13px;
      margin: 0 2px;
    }

    em {
      font-style: normal;
      color: var(--app-text-secondary);

      // 模板里 </b> 与 <em> 之间的换行会被 Vue 压缩，靠 CSS 补分隔，避免「14,137.604 笔」黏连
      &::before {
        content: '·';
        margin: 0 6px 0 4px;
      }
    }
  }
}

// 展开后的凭证分录
.aux-reversal-tag {
  margin-left: 4px;
}
.aux-voucher-entries {
  padding: 2px 16px 6px 48px;
  background: #fafafa;

  &__line {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 200px 190px;
    gap: 10px;
    align-items: baseline;
    padding: 3px 0;
    font-size: 12px;
    border-bottom: 1px dashed #eef0f3;

    &:last-child {
      border-bottom: none;
    }

    // 本凭证里与该档案无关的分录（税金行、银行存款行等）：展开仍显示，
    // 但压淡呈现，避免和「这条往来实际发生的分录」混淆
    &.is-other {
      .aux-voucher-entries__summary,
      .aux-voucher-entries__account,
      .aux-voucher-entries__amount {
        opacity: 0.5;
      }
    }
  }

  &__summary {
    color: #374151;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  &__account {
    color: var(--app-text-secondary);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  &__amount {
    display: flex;
    justify-content: flex-end;
    gap: 12px;
    font-variant-numeric: tabular-nums;
    color: #1f2937;

    em {
      font-style: normal;
    }
  }
}
.aux-contract-preview__body {
  min-height: 200px;
}
// ============ VO-09 批量记账条 / VO-07 单据 / VO-06 修改记录 ============
.batch-bar {
  margin-top: 8px;
  padding: 8px 12px;
  background: #f0f7ff;
  border: 1px solid #c6e2ff;
  border-radius: 4px;
  &__tip {
    font-size: 13px;
    color: #1f2937;
    margin-right: 8px;
  }
}
.evidence-section__title {
  margin: 14px 0 6px;
  font-size: 14px;
  font-weight: 600;
  &:first-child {
    margin-top: 0;
  }
}
.evidence-muted {
  color: var(--app-text-secondary);
  font-size: 12px;
}
.revision-block {
  margin-bottom: 14px;
  &:last-child {
    margin-bottom: 0;
  }
  &__head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 6px 14px;
    margin-bottom: 6px;
    font-size: 13px;
  }
}
</style>
