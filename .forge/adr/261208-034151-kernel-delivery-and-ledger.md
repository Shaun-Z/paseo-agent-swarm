---
author: Shaun-Z
status: accepted
decided: 2026-12-08 04:30
---
# 通信 kernel：投递语义、账本与发件箱

依据：P0-1 的“Structured messaging and delivery”一节、P0-3 §5、威胁模型中的 ATK-006/007/008/010/015/016，以及对 kernel-dev CHALLENGE（#19）的裁决 R1 到 R4。

## 背景

现在的状态 `accepted` / `delivered` 只表示 Paseo 接收了消息。不受并发上限约束的发送没有发件箱可以恢复，每次调用都会生成新 ID。`feed.jsonl` 和 provider 发件箱是两个文件，各写各的：feed 追加时不 fsync，发件箱是整个 JSON 文件重写，崩溃之后两者可能不一致（P0-3 §5.1 已核实）。

## 决定

本节已按 P0-4r 的评审意见修订（kernel-dev #31 的 C1–C3、C7、C8，integration-dev #32 的第 2、3、5 条）。

### 1. 消息身份与幂等

- **消息 ID** 是三元组 `(swarm_id, origin_node, origin_seq)`。序号空间按 (swarm, 来源节点) 划分，用整数检查溢出。
- **只在 admit 事务里分配序号**。被拒绝的请求不消耗序号，所以单节点上每个 Swarm 的序号是连续的，与今天每个 Team 的 `#N` 一致。
- **切换衔接**：切换到 kernel-primary 时，序号从旧 `feed.jsonl` 里最大的 `seq` 加 1 开始，避免与历史上的 `#N` 冲突。
- **提交幂等键**：发送方必须带一个 `idempotency_key`，作用域是 (swarm, 发送成员)，去重窗口的长度写在 SPEC 里。
  - 窗口内用同一个键、同样的内容重试，返回原来的结果。
  - 同一个键配上不同内容（按请求指纹判断）返回冲突错误。
  - TypeScript 客户端在传输层重试时必须沿用同一个键。

### 2. 顺序（R2、R3）

- 不设全局排序器，每个 (swarm, 来源) 有自己的序号空间。
- **FIFO 的范围是 (发送成员, 接收成员)**，用成员而不是会话，所以会话重置后 FIFO 关系不变。FIFO 约束的是派发顺序：同一对成员之间，前一条消息 m1 还处于 `queued` 或 `dispatching` 时，后一条 m2 不会被派发；m1 进入终态或 `uncertain` 之后，m2 继续派发。这样不会永久阻塞后续消息，也不需要按 thread 设屏障。
- `threadId` 只是一个属性。
- **派发前的权限复核按成员进行**（2026-12-09 人类确认，SPEC §7.1，规则 e2f9a6e）：只检查发送成员仍在当前策略里、它的授权仍允许发给接收成员、生成成员的祖先链仍然有效；不要求发送方当前有会话，也不要求 admit 时的会话 epoch 仍然有效。会话重置不会让已 admit 的消息过期。今天的插件在成员被重新绑定到另一个 agent 后会让排队消息过期；这是有意的差异，在 shadow 比较中列为预期差异。
- `reply_to` 只能引用发送方有权看到的、更早的消息，不能前向引用。跨 thread 引用是允许的。
- 策略、成员关系和 spawn 预算由唯一一个权威方管理，用 fencing epoch 防止旧权威继续生效。多设备时权威方放在哪里、预算如何分租给各设备，等多设备阶段排期再定。

### 3. 状态机

| 状态 | 含义 | 可以迁移到 |
|------|------|------------|
| `admitted` | 已校验、已授权、已持久提交。只有写入成功后才回复发送方 | `queued` |
| `queued` | 等待并发配额、接收方空闲或 FIFO 前序完成 | `dispatching`、`expired`（仅当 `outcome_unknown` 为假）、`uncertain`（仅当 `outcome_unknown` 为真） |
| `dispatching` | 已发出带 `lease_epoch` 的租约 | `handed_off`、`queued`（可重试的拒绝，或者驱动声明了幂等后重新租出）、`failed`、`uncertain` |
| `handed_off` | 驱动确认已交给 harness（例如 Paseo 已接收）。**不代表**模型已经读到 | 终态（`consumed` 预留） |
| `uncertain` | 不知道驱动那边发生了什么 | 对账证据 → `handed_off` 或 `failed`；Operator 操作 → `failed`（放弃）或 `queued` |
| `failed` | 驱动明确拒绝，且不可重试 | 终态 |
| `expired` | 在 `queued` 阶段超时，或在派发前授权已失效 | 终态 |
| `consumed` | 预留状态，v1 中不可达（R4） | — |

- `dispatching` 永远不会变成 `expired`。处于派发中的消息超时会变成 `uncertain`，与今天插件里 `sending` 状态的处理一致。
- **`outcome_unknown` 标记**（P0-4r C10，修订于 2026-12-08）：投递记录上持久保存这个标记。
  - **置位**：投递离开 `dispatching`，但既不是因为 `handed_off`，也不是因为驱动明确拒绝。典型情况是 kernel 重启后宽限期已过，于是带着同一个 `delivery_id` 回到 `queued`。
  - **清除**（修订于 2026-12-09，人类确认）：只有持有该租约、并在领取租约时声明了 `idempotent_deliver` 的驱动，明确给出可重试的拒绝时，才清除标记。只有这时才能确定之前各次租约都没有把消息交出去：驱动按 `delivery_id` 去重，重复的交付会被它识别。没有声明 `idempotent_deliver` 的驱动给出可重试拒绝时，标记保留，因为更早的某次租约可能已经交出了消息。判断依据是租约记录下来的能力，驱动重连后改变声明不影响已有租约（SPEC §7.1、§8，规则 39b6938、4523b0d）。原文是“驱动明确给出可重试的拒绝就清除”，verifier 指出那样会把可能已交出的消息标为 `expired`。
  - **效果**：带这个标记的 `queued` 投递，如果超时或授权失效，进入 `uncertain`，不能进入 `expired`。`expired` 只表示“确定从未交出”。
- **从 Operator 操作回到 `queued`**：如果驱动没有声明 `idempotent_deliver`，这个操作必须显式标为“接受可能的重复投递”，并写入审计记录。
- `handed_off`、`failed` 和 `expired` 是终态。
- 过期只是让 kernel 停止重试，不会撤回已经交出去的消息。
- 被拒绝的请求不成为消息，只写一条审计事件。

### 4. 过期、时钟、背压与并发

- **过期时间**：`expires_at` 以 UTC 墙上时钟存盘，默认 30 分钟，与现在一致。
  - 修订于 2026-12-14（人类决定，ADR 261214-014600 Q2）：收件成员无法工作期间暂停计时，kernel 因此会改写 `expires_at`，最晚到接收后 24 小时；策略允许更长时，以策略为准。
- **两种时钟**：单调时钟只用于进程内的计时器和租约，因为它的基准在进程重启后会重置，而且在 Linux 上机器休眠时它会停走。
- **时钟跳变**：
  - 时钟往回跳不会延长已经记录的截止时间。
  - 时钟往前跳可能让消息提前过期，这种情况会写进日志。
- **测试**：`Clock` 接口同时提供两种时钟，测试可以分别驱动它们。
- **背压**：每个发送方、每个接收方以及全局的队列都有上限。超过上限时返回 `busy` 和 `retry_after`（ATK-010）。
- **按 provider 的并发上限**：作为策略的一部分。驱动报告会话的占用情况，包括正在运行、等待权限、正在初始化。现在 `server/provider-queue.ts` 里的语义迁移到 kernel。

### 5. 账本、租约与崩溃恢复

- **存储**：SQLite（ADR 261208-014704），开启 WAL 和 `synchronous=FULL`，macOS 上用 `fullfsync`。数据库放在 kernel home 里，不在 checkout 中。
- **事务**：`events` 表只追加不修改；`deliveries` 表由它派生。两者在同一个事务里更新（transactional outbox）。
- **接口**：所有访问都经过 `LedgerStore` / `OutboxStore`。
- **损坏**：返回明确的错误，不会静默跳过（ATK-008）。
- **租约**（P0-4r C1、integration-dev 第 5 条）：
  1. 租约是二元组 `(delivery_id, lease_epoch)`。`lease_epoch` 持久保存，每次重新租出时加 1。
  2. 驱动交给 harness 的投递键始终是同一个 `delivery_id`，在多次租约之间也不变。Paseo 已经按这个 ID 去重。
  3. 驱动的回报只认当前的 `lease_epoch`。迟到的回报，只要属于当前 epoch 就接受，即使中间 kernel 重启过；属于更旧 epoch 的回报一律拒绝（fencing）。
  4. kernel 重启后不会立刻重新租出 `dispatching` 的投递，先给驱动一个宽限期，让它重连并报告结果。宽限期过后：
     - 驱动声明了 `idempotent_deliver` 的，回到 `queued`，沿用同一个 `delivery_id`；
     - 否则进入 `uncertain`，不自动重试。
  5. 结果不明的投递只能按 `delivery_id` 对账，或者保持 `uncertain`，绝不盲目重放。

### 6. feed 字段迁移

| 现有字段 | kernel 中对应 |
|----------|---------------|
| `seq`（`#N`） | 内部一律使用完整的消息 ID。单节点时，`origin_seq` 就是每个 Swarm 的 `#N`，信封格式 `[#N \| thread: …]` 不变 |
| 历史 `#N` | 放在单独的“旧编号”命名空间里，标明来源 `legacy`；只能在对应 Swarm 内解析，旧引用仍可查到 |
| `threadId`、`threadTitle`、`summary`、`tag`、`body` | 原样保留 |
| 端点（发送方、接收方） | 逻辑成员地址；驱动侧的链接（如 Paseo agentId）作为可选的附加信息 |
| 时间戳 | admit 时间（UTC） |
| `replyTo` / `replyToSeq` | `reply_to`，即完整的消息 ID |
| `deliveryId` | 投递记录里的 `delivery_id` |
| `deliveryStatus` | 第 3 节的状态 |

UI 用完整 ID 做去重和引用解析。在 off 和 shadow 模式下，`feed.jsonl` 不变。到了 kernel-primary，插件的 feed RPC 改为读 kernel。kernel 可以导出 `feed.jsonl` 格式的投影，但它不再是事实来源。

### 7. 谁能读哪些记录（ATK-015）

| 读者 | 可读范围 |
|------|----------|
| Operator | 自己有权管理的 Swarm 的全部消息 |
| 成员 | 自己发出或收到的消息，以及引用链上它有权看到的消息。kernel 对其他消息返回不泄露信息的“不存在” |
| Driver | 只能看到它被分配去投递的内容。Driver 凭据不能代替查看者的身份 |

- Orchestrator 默认没有额外的读权限。
- **在服务端执行**：插件 RPC 必须先在服务端认证查看者是谁（依赖 Operator 路径，见 ADR 261208-034149），再返回经过权限过滤的结果。只把 feed RPC 改成查询 kernel 是不够的。
- **原生时间线**：Paseo 原生的会话历史单独标注为 legacy 来源，不能用来补全权威账本。对查看者无权看到的消息 ID，不给出引用提示。
- **导出**：带正文的导出只能写到有访问控制的位置，绝不能把全部正文镜像到 checkout 里。

## 需要人类决定

**人类决定（2026-12-08）：** Q2 选 A（每个来源各自编号，再加因果引用）；Q3 选 A（只有当事人和 Operator 可读，Orchestrator 需要显式 grant）。

**Q2. 多设备时消息如何排序（R2）？**

| 选项 | 优点 | 缺点 |
|------|------|------|
| **A. 每个来源各自编号，再加因果引用（推荐）** | 某台设备离线时，其他设备之间仍然可以通信；单设备时行为与全局编号完全一样 | 多设备时没有“全局第 N 条”，显示编号需要按观察者重新生成 |
| B. 全局唯一排序器 | 全局顺序简单 | 排序器所在设备一离线，所有通信都停止，与“Agent A 和 B 在不同设备上协作”的目标相悖 |

**Q3. 账本读权限？**

| 选项 | 说明 |
|------|------|
| **A. 只有当事人和 Operator 可读，Orchestrator 可通过显式 grant 获得观察权限（推荐）** | 最小权限，也为跨设备留出空间 |
| B. 全体成员可读 | 等同于今天的事实状态（`feed.jsonl` 在 checkout 里，人人可读），但会把这种泄露带进新设计 |
| C. 当事人可读，Orchestrator 默认可读全部 | 便于调度，但权限更大 |

## 未采用的方案

- **在 kernel 层按 thread 编号，或设置 thread 屏障：** 造成队头阻塞，还会改变跨 thread 引用的现有行为（R3）。
- **继续使用 JSONL 加整文件 JSON：** 无法做原子更新，崩溃后两份文件会不一致。
- **精确一次（exactly-once）投递：** 驱动无法提供可撤回或确认消费的信号。现实做法是至少一次投递，再用 ID 去重。

参考：transactional outbox 模式（Richardson）、NATS JetStream 的去重窗口、A2A 的任务状态、Matrix 的因果 DAG（P0-3 §8）。
