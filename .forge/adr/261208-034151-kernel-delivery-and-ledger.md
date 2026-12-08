---
author: Shaun-Z
status: proposed
decided:
---
# 通信 kernel：投递语义、账本与发件箱

依据：P0-1 的“Structured messaging and delivery”一节、P0-3 §5、威胁模型中的 ATK-006/007/008/010/015/016，以及对 kernel-dev CHALLENGE（#19）的裁决 R1 到 R4。

## 背景

现在的状态 `accepted` / `delivered` 只表示 Paseo 接收了消息。不受并发上限约束的发送没有发件箱可以恢复，每次调用都会生成新 ID。`feed.jsonl` 和 provider 发件箱是两个文件，各写各的：feed 追加时不 fsync，发件箱是整个 JSON 文件重写，崩溃之后两者可能不一致（P0-3 §5.1 已核实）。

## 决定

### 1. 消息身份与幂等

- 消息 ID 由“来源节点 + 来源序号”组成，即 `(origin_node, origin_seq)`。`origin_seq` 在每个节点上单调递增，用整数检查溢出。
- 发送方可以带一个 `idempotency_key`，作用域是这个发送方。kernel 在去重窗口内对相同的 key 返回原来的结果（类似 NATS 的 `Msg-Id`）。

### 2. 顺序（R2、R3）

- 不设全局排序器。每个来源一个序号空间。
- 同一对 (发送方, 接收方) 之间保证 FIFO。
- `threadId` 只是一个属性，不作为排序范围。
- `reply_to` 只能引用发送方有权看到的、更早的消息，不允许前向引用。允许跨 thread 引用，这与现有行为一致。
- 策略、成员关系和 spawn 预算由唯一一个权威方用带 fencing epoch 的方式管理。多设备时这个权威方在哪里、预算如何分租给各设备，等多设备阶段排期再定。

### 3. 状态机

| 状态 | 含义 |
|------|------|
| `admitted` | 已校验、已授权、已持久提交。kernel 只在写入成功之后才把这个状态回复给发送方，所以 admitted 一定已经落盘 |
| `queued` | 在等待并发配额或接收方空闲 |
| `dispatching` | 已把带 epoch 的租约（lease）交给驱动 |
| `handed_off` | 驱动确认已经交给会话所在的 harness，例如 Paseo 已接收。**不代表**模型已经读到 |
| `uncertain` | 驱动报告结果未知 |
| `expired` | 在交出去之前就超时了，或者授权已经失效 |
| `failed` | 驱动明确拒绝 |
| `consumed` | 预留状态。v1 中不可达（R4） |

被拒绝的请求不会成为消息，只写一条审计事件。

状态只能向前迁移，具体迁移表写在 `SPEC.md` 里。`handed_off` 永远不会变成 `expired`。过期只是让 kernel 停止重试，不会撤回已经交出去的消息。

### 4. 过期、背压与并发

- 默认过期时间 30 分钟，与现在一致。用单调时钟计时，墙上时钟只用于显示。
- 每个发送方、每个接收方以及全局的队列都有上限。超过上限时返回 `busy` 和 `retry_after`，不会无限累积（ATK-010）。
- 按 provider 的并发上限作为策略的一部分。驱动报告各会话的占用情况，由 kernel 决定何时调度。现在 `server/provider-queue.ts` 里的语义迁移到 kernel，包括：
  - 已在运行的接收方可以继续接收；
  - 正在初始化的会话也占用一个名额。

### 5. 账本与存储

- SQLite（ADR 261208-014704），开启 WAL 和 `synchronous=FULL`，macOS 上加 `fullfsync`。数据库放在 kernel 私有的数据目录里，不在 checkout 中。
- `events` 表只追加不修改，`deliveries` 表由它派生。两者在同一个事务里更新，即 transactional outbox 模式。
- 驱动通过带 epoch fencing 的租约领取投递任务。崩溃后，未完成的租约按 `uncertain` 或可重试的规则恢复，规则写在 `SPEC.md` 里。
- 所有访问都经过 `LedgerStore` / `OutboxStore` 接口，以后可以换成其他存储。
- 损坏时返回明确的错误，不会静默跳过坏行（ATK-008）。

### 6. feed 字段迁移

| 现有字段 | kernel 中对应 |
|----------|---------------|
| `seq`（`#N`） | `origin_seq`。单节点时就是 `#N`，现有信封格式 `[#N \| thread: …]` 不变。多设备时 `#N` 改为按观察者生成的显示编号 |
| `threadId`、`summary`、`tag`、`body` | 原样保留为字段 |
| `replyTo` / `replyToSeq` | `reply_to`，即被引用消息的 ID |
| `deliveryId` | 改由消息 ID 加投递记录表示 |
| `deliveryStatus` | 第 3 节的状态 |

在 off 和 shadow 模式下，`feed.jsonl` 不变。到了 kernel-primary，插件的 feed RPC 改为读 kernel。需要时 kernel 可以导出一份 `feed.jsonl` 格式的投影，但它不再作为事实来源。

### 7. 谁能读哪些记录（ATK-015）

| 读者 | 可读范围 |
|------|----------|
| Operator | 全部 |
| 成员 | 自己发出或收到的消息，以及引用链上它有权看到的消息。kernel 对其他消息返回不泄露信息的“不存在”，不提示其存在 |
| Driver | 只能看到它被分配去投递的内容 |

Orchestrator 默认没有额外的读权限（见 Q3）。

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
