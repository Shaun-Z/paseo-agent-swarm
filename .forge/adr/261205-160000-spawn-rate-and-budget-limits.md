---
author: Shaun-Z
status: accepted
decided: 2026-12-05 16:30
---
# 自动 spawn 的速率上限：按时间窗口计次，超限转待审批，按 Swarm 计算

本文在 ADR 261203-053435 T4 第 4 版（额度内自动批准）的基础上，补充"在一段时间内能自动 spawn 多少次"的限制。

**人类决定（2026-12-05）：** Q1 选 A，Q2 选 A，Q3 选 A。成本点数（Q1-B）留作以后可选的扩展。

## 背景

当前 `spawnPolicy`（`shared/spawn-policy.ts`）只有四个检查：

- `autoApprove`：是否开启自动批准；
- `maxGeneratedMembers`：同时存活的生成成员数上限；
- `maxDepth`：生成深度上限；
- `allowedProviders`：允许的 provider。

存在的缺口：

- **数量限制不算历史。** 上限只按"同时存活"计数。成员 terminate 后名额就释放，因此 spawn → terminate → spawn 可以无限循环，每次都会创建新会话，并可能触发昂贵模型的调用。
- **不考虑成本。** 一个 Opus 成员和一个免费 OpenCode 路由成员在计数上完全一样。
- **并发上限管不到这些。** TASK-051 的 per-provider 并发上限只限制消息投递，不限制 spawn 的次数和总成本。

可用的成本信号：

- **模型指南的相对成本。** `.agents/swarm-knowledge/models.yaml` 给每条路由标了 `costTier`，包括路由级覆盖，提议估算已经在用（`member-proposal-v2.ts`）。这个值是相对值，大多数是推断出来的，不是美元金额。
- **会话的实际用量。** 会话快照里只有 token 用量（`lastUsage`），而且是 spawn 之后才有；spawn 时还拿不到。
- **没有美元预算。** 插件拿不到各 provider 的账单，无法得知实际花了多少钱。

## 需要人类决定的三点

### Q1：限额怎么计算

| 选项 | 含义 | 优点 | 缺点 |
|---|---|---|---|
| A. 时间窗口内的次数 | 例如每小时最多自动 spawn N 次，按批准记录（receipt）的时间计算 | 简单、确定、可测试；能直接挡住 spawn/terminate 循环 | 不区分贵和便宜的模型 |
| B. 时间窗口内的成本点数 | 每次 spawn 消耗该路由的 `costTier` 点数，窗口内总点数有上限 | 贵模型更快达到上限 | `costTier` 是相对值，多数是推断的；指南里缺失的路由需要一个默认点数 |
| C. A + B | 两个上限同时生效，任意一个超出就触发 | 覆盖最全 | 配置项最多 |

**建议：** 先做 A。B 可以作为可选字段在之后加上，不会破坏兼容性。

### Q2：超出限额后怎么处理

| 选项 | 含义 |
|---|---|
| A. 转为待审批 | 与现有的 count/depth/provider 超限一致：生成一条 pending spawn proposal，由人在面板里批准 |
| B. 直接拒绝 | 工具返回错误，提示 agent 去请求人类 |

**建议：** A。这与现有超限行为一致；重复的相同请求已经会去重（TASK-039/041）。

### Q3：限额的作用范围

| 选项 | 含义 |
|---|---|
| A. 每个 Swarm 单独计算 | 配置保存在该 Swarm 的 `spawnPolicy` 里 |
| B. 整个 Project 共用 | 同一 Project 下所有 Swarm 合计 |

**建议：** A。`spawnPolicy` 本来就是按 Swarm 保存的，计数可以在已有的 Project 锁内完成，和现有的存活数检查一样。

## 决定的方案

- `spawnPolicy` 增加可选字段 `rate: { windowMinutes, maxSpawns }`。缺省时不限制，与现在行为一致，旧定义无需修改。
- 计数依据宿主机上的批准记录（receipt）里的 `approvedAt`：统计窗口内的自动批准次数。人工批准不计入，restore 也不计入。
- 超出时增加新原因 `rate`，转为 pending proposal。原因文字和面板文案提供四种语言。
- 面板 General 的 spawn 策略区显示"窗口内已用 / 上限"。
- Stop All 的行为保持不变：关闭 autoApprove。

## 非目标

- 真实美元预算，以及与 provider 账单的对接。
- 对 provider 原生子 agent（例如 Claude Agent 工具）的限制。插件看不到这些子 agent。
- 对人类手动批准设限。
