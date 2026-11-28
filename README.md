# 乳品合作社分舱交收台

合作社演练资料为模拟奶站、交奶量、分舱取样和乳厂签收。无真实产地、化验方法或企业地址。

## 本地运行

运行环境使用 Node.js 22.23.4。程序只使用 Node.js 标准库（无第三方依赖）。

```shell
npm ci --offline --ignore-scripts --no-audit --no-fund
npm test

# 来源资料检索（原始 JSON）
npm run records -- lab LR-2

# 用来源资料重放完整业务场景后的查询视图
npm run trace -- batch LD-8
npm run trace -- compartment CP-4
npm run trace -- board
npm run trace -- finance

# HTTP 服务（BOOTSTRAP_FIXTURES=1 时用 fixtures 预载演练数据）
BOOTSTRAP_FIXTURES=1 npm start
```

## 架构

事件溯源 + 领域分层，全部代码在 `lib/`：

| 模块 | 职责 |
| --- | --- |
| `domain/quantities.mjs` | 重量整数克、金额整数分；按源重量比例分摊（余数按源批号顺序补足）、合同金额分摊 |
| `domain/store.mjs` | 只追加事件存储（内存或 JSONL 文件），持续演进读模型，`commandId` 幂等 |
| `domain/model.mjs` | 事件折叠为状态；改判链/回执更正链的有效结论派生查询 |
| `domain/service.mjs` | 业务命令与全部不变量（称重、装舱、质检、签收、定责、开账） |
| `domain/views.mjs` | 牧场批次追溯、装运可交舱、单舱视图、财务四桶清分 |
| `bootstrap.mjs` | 把五份来源资料按当天时序重放为命令事件 |
| `server.mjs` / `main.mjs` | 标准库 HTTP 服务与入口 |
| `trace.mjs` | 命令行追溯工具 |

所有事实只追加不改写：称重修正、复检改判（`revises`）、回执更正（`corrects`）都保留完整轨迹，
当前有效结论由改判链末端得出。

## 业务规则与落点

- **稳定批号 + 合同识别**：`registerBatch` 校验供应合同与等级；无合同或等级不符拒绝。
- **一个场分两舱**：舱记录每个源批份额与实际混合范围；入舱累计不得超过站点称重。
- **称重不完整/映射不清**：只暂停受影响舱（`CompartmentDispatchBlocked`），
  零份额、找不到源批直接拒绝；系统不接受用发车单总量替代称重。
- **称重修正留痕**：`WeightCorrected` 保留 from/to；未离站舱暂停，已离站舱发复核通知，重量不抹掉。
- **源样 vs 混合样**：源样有效不合格影响含该批的所有舱（未离站暂停、已离站复核）；
  混合样结论只约束该舱，不给单一牧场定责；复检改判必须同取样范围、同批次、同取样时刻。
- **工厂分舱签收**：签收量不得超过确认装载量；「待复检」不得携带重量、不作零重量验收，
  须以后续回执改判；短收无单独证据时按各源重量比例分摊，克重守恒，余数按源批号顺序补足。
- **责任调整**：整舱损耗定责给单一源批必须有专门复检依据且对应实际签收，同舱同批禁止重复扣款；
  多源头未厘清标 `joint-review` 共同待核查，绝不均摊成已定责任。
- **财务四桶**：周转款、厂端已可结算、扣留追查参考额、开账后差额严格分立；
  开账快照冻结，后续更正只进差额袋，不覆盖原账、不跨舱重复扣。

## HTTP 接口

查询（GET）：

- `GET /health`
- `GET /batches/:batchId` 牧场批次追溯
- `GET /compartments` 装运方可交舱看板
- `GET /compartments/:id` 单舱组成/检测/回执/短收分摊
- `GET /finance` 全部供应商财务清分
- `GET /finance/:supplier` 单供应商财务四桶
- `GET /events` 原始事件流（对账）

命令（POST `/commands/<名称>`，body 必须带唯一 `commandId`，重复提交返回 422）：

`register-contract`、`register-batch`、`correct-weight`、`flag-incomplete-weighment`、
`pay-advance`、`register-compartment`、`confirm-compartment`、`dispatch-compartment`、
`record-lab-decision`、`record-factory-receipt`、`assign-loss-liability`、
`mark-joint-loss`、`mark-invoice`。

领域不变量失败返回 `422` 与错误码（如 `RECEIVED_EXCEEDS_LOADED`、`REVISE_SCOPE_MISMATCH`）。

## 量值约定

- 重量内部一律整数 **克**（来源资料的千克在命令入口换算），金额一律整数 **分**。
- 批号顺序按数字段数值比较（LD-8 在 LD-10 前），用于分摊余数补足与稳定排序。
- 比例分摊先按比例取整，余数按小数部分大者优先、相同按批号顺序，每个源至多补 1 克，合计严格守恒。

[来源资料字段](docs/records.md)
