## 17. 修复路线与实施顺序

本节把 §2–§16 的问题按「改动是否触及表结构」与「是否阻塞其他修复」两个维度重排，给出一条可以真正执行下去的路线。**顺序不能随意调整**：本系统没有数据库迁移机制（PL-03），任何表结构改动在存量账套上都不会生效，因此迁移机制必须先于一切改表的修复。

### 17.1 批次划分与依赖关系

```text
第 0 批  迁移机制（PL-03）                      ← 一切改表修复的前置
   │
   ├─ 第 1 批  纯计算错误修正（不动表）          ← 立即可做，收益最大
   │            BK-01 / BK-02 / BK-03 / BK-04 / BK-06 / BK-05
   │            RP-01 / RP-02 / RP-05 / CL-03
   │
   ├─ 第 2 批  期间与结账（改表：fin_period）    ← 依赖第 0 批
   │            CL-01 / CL-02 / CL-04 / CL-06 / CL-07
   │            IB-01 / IB-02 / IB-03 / IB-04 / IB-07 / PL-05
   │
   ├─ 第 3 批  内控与审计（改表：状态历史、附件、日志字段）
   │            VO-01 / VO-02 / VO-03 / VO-04 / VO-05 / VO-07 / VO-08 / VO-09
   │            IC-01 / IC-02 / IC-03 / IC-04 / IC-05 / IC-08 / IC-09
   │            AU-01 / AU-02 / AU-03 / AU-04 / AU-06
   │            RC-01 / RC-02 / RC-05
   │
   ├─ 第 4 批  报表与档案（依赖第 1、2 批取数正确）
   │            RP-03 / RP-04 / RP-08 / GAP-10 / GAP-16 / GAP-18
   │
   └─ 第 5 批  插件边界与部署安全（可与第 4 批并行）
                PL-01 / PL-02 / PL-04 / PL-06 / PL-07
                SE-01 / SE-03 / SE-05 / SE-06 / IC-07
```

**【推断】为什么是这个顺序**：第 1 批全是「算错了但数据结构够用」的问题，改动集中在 `books.service.ts` 与报表插件的取数函数，不动表、不动接口契约，风险最低而直接消除「正在产出错误数字」的 6 条；第 2 批引入 `fin_period` 是全局性的结构变更，一旦落地，第 3 批的「期间锁」「反审核」「结转回滚」才有地方挂状态；第 3 批的审计与内控改动会新增表（状态历史、凭证附件），因此必须排在迁移机制之后；第 4 批的报表在取数修正完成前做没有意义——报表错是因为账簿错。

### 17.2 各批次的具体动作

| 批次 | 关键动作 | 触及文件（示例） | 完成后可关闭的问题 |
| --- | --- | --- | --- |
| 第 0 批 | 新增 `sys_schema_version` 表与有序迁移脚本目录；`shouldSynchronize()` 改为只在空库时同步；启动时按版本号顺序执行迁移 | `backend/src/config/database.config.ts:29-40`、新增 `backend/src/db/migrations/` | PL-03 |
| 第 1 批 | 修正明细账贷方科目运行余额的双重取负；合计行只累加一级科目；跨年查询按 period 分段取数；方向标签改用 `closingDirection`；前端合计列 key 对齐后端；资产负债表不平即报错；利润表补上期列 | `books.service.ts:392-454`、`:545-567`、`:228-283`、`views/books/balance/index.vue:87-97`、`report-pack/server/.../reports.service.ts` | BK-01～BK-06、RP-01、RP-02、RP-05、CL-03 |
| 第 2 批 | 建 `fin_period` 表（companyId/year/month/status/closedBy/closedAt/closedVoucherId，唯一键三列）；`assertPeriodOpen` 改查期间表；结转只取本期间发生额；取消 12 月结转时回收次年期初；期初增 `sourceType` 与 `sourceYear`；首个凭证生成后锁定期初 | `vouchers.service.ts:828-838`、`closing.service.ts:216-296`、`:516-636`、`initial-balance.service.ts:76-150`、新增 `period.entity.ts` | CL-01、CL-02、CL-04、CL-06、CL-07、IB-01、IB-02、IB-04、IB-07、PL-05 |
| 第 3 批 | 移除 `approveNow` 一键自审；审核校验制单人≠审核人；`createFromSystem` 默认 `autoApprove=false`；反审核保留原审核人并写反审记录；凭证逻辑删除；新增凭证附件实体；作废改红冲；新增状态流转历史表；日志增 `entityType/recordId/beforeValue/afterValue`；Guard 改 fail-closed；角色拆制单/审核/记账；金额分级审批 | `vouchers.service.ts:575-770`、`:807-853`、`permissions.guard.ts:20-33`、`permission.seed.ts`、`sys-log.entity.ts`、`log.interceptor.ts:80-92` | VO-01～VO-09、IC-01～IC-05、IC-08、IC-09、AU-01～AU-04、AU-06、RC-01、RC-02、RC-05 |
| 第 4 批 | 报表科目映射改配置驱动；现金流量表按现金流量项目分类；三大主表下沉内核；补凭证/账簿打印端点与 PDF 模板；补科目汇总表 | `report-pack/server/.../reports.service.ts`、`books.controller.ts`、`frontend/src/utils/print.ts` | RP-03、RP-04、RP-08、GAP-10、GAP-16、GAP-18 |
| 第 5 批 | 内核引入 `VoucherSourceProvider` 注册表替代直接依赖插件实体；基础数据加载按「内核必需/插件可选」分离；监听改 `127.0.0.1`；移除 JWT 开发默认密钥；加登录失败锁定与限流；权限每次查库或短 TTL | `vouchers.module.ts:9-10,24-29`、`vouchers.service.ts:296-460`、`stores/basic.ts`、`main.ts:88-104`、`jwt.config.ts:8-24`、`auth.service.ts:140-164` | PL-01、PL-02、PL-04、SE-01、SE-03、SE-05、SE-06、IC-07 |

### 17.3 不建议现在做的事

- **不要先做「补齐 15 章所有缺口」**。GAP-01（数量核算）、GAP-02（外币）、GAP-03（存货成本）、GAP-04（固定资产）都需要在 `voucher_entry` 上加字段或新建一批表，而这些改动在迁移机制（第 0 批）落地前无法安全下发；同时它们是否属于产品范围尚未确认（§19 Q1、Q2）。

- **不要为了「让报表跑通」去改报表插件**。RP-01/RP-02 的根因在 `books.service.ts` 的取数（BK-01～BK-04），改报表只会把错误换个地方出现。

- **不要在 `closing.service.ts` 里继续加 `if`**。该文件已同时承担「判已结账/生成结转凭证/生成年末凭证/写次年期初」四件事（§6.7），第 2 批应顺带把期间状态判定拆成 `PeriodService`。

### 17.4 工作量粗估

| 批次 | 改动规模 | 主要风险 |
| --- | --- | --- |
| 第 0 批 | 小（1 个表 + 1 个执行器 + 空库判定） | 存量库首次升级时迁移脚本要能识别「已经是新结构」的情况 |
| 第 1 批 | 小（6 个函数 + 1 个前端文件） | 修正后历史报表数字会变，需向使用者说明「以前看到的数是错的」 |
| 第 2 批 | 中（1 张新表 + 4 个服务改造） | 期间表与「结转凭证是否存在」的旧判定要兼容，存量账套要回填已结账期间 |
| 第 3 批 | 大（3 张新表 + 权限模型调整 + 前端按钮权限重排） | 移除 `approveNow` 会改变现有操作习惯；角色拆分要迁移已有用户角色 |
| 第 4 批 | 中（报表映射配置 + 打印模板） | 打印模板涉及版式与签字栏，需财务确认 |
| 第 5 批 | 中（内核与插件边界重构） | 插件市场里已发布的插件要同步升级，存在版本兼容窗口 |

> 以上工作量为【推断】，依据是改动点数量与涉及的表数量，未经实际开发验证。

<!--CONT-->