---
author: Shaun-Z
status: accepted
decided: 2026-12-08 04:30
---
# 通信 kernel：迁移模式与分阶段路线图

依据：P0-8 的 `kernel/docs/migration-seams.md`（各模式的接入点、shadow 下如何比较、shadow 所需的最小 API、每个模式消除了哪些妥协）；P0-1 的“Enforcement boundaries”；威胁模型第 4 节的闭合矩阵。

## 决定

### 1. 模式

模式按 Swarm 设置，只能由人类改变。成员和 checkout 里的文件都不能选择模式。

| 模式 | 行为 | kernel 不可达时 |
|------|------|-----------------|
| off（默认） | 今天的行为：Paseo 原生路径加插件 | 不涉及 |
| shadow | kernel 异步记录和授权，并与插件的决定做比较；投递仍走插件和 Paseo，行为不变 | 照常运行，只记一条“缺失观测” |
| kernel-primary | kernel 做决定并保存账本，Paseo 作为投递驱动 | 拒绝新操作，绝不退回 off |
| kernel-only | kernel 有自己的驱动，Paseo 只作 UI | 同上 |

模式记录保存在宿主机上受保护的控制记录里，kernel 宕机时也能读取（P0-8 发现 3）。切换到权威模式需要一个“切换栅栏”：先停止旧路径接收新请求，再结清或显式作废旧路径上待处理的项目。旧路径上状态不明的工作永远不经 kernel 重放（P0-8 发现 1）。

### 2. 阶段

| 阶段 | 内容 | 验收标准 | 消除的妥协 | 仍然依赖 Paseo、harness 或 OS |
|------|------|----------|------------|-------------------------------|
| **0 设计**（现在） | 盘点、威胁模型、技术调研、IPC 试验、ADR、规范骨架 | 人类批准本组 ADR | — | — |
| **1 独立 kernel（不接 Paseo）** | Rust kernel：握手、token、策略快照、授权、按来源编号与按发送方/接收方对的 FIFO、状态机、SQLite 账本加发件箱、测试驱动、CLI。TypeScript 客户端库。`kernel/protocol/` 下的规范、schema 和一致性向量 | Rust 和 TS 两端都通过各自适用的一致性向量；超长、畸形帧和版本失败都按规范拒绝；先证明 kernel 再交出 token 的握手顺序有测试。崩溃恢复：(1) 状态从不倒退；(2) 一条消息永远不会以两个不同的投递键派发，崩溃后的重新派发只在驱动声明 `idempotent_deliver` 时进行且沿用同一个键，否则停在 `uncertain`；(3) 已 admit 的消息不丢，序号不重复使用；(4) 测试方法是在每次持久写入和每次驱动调用的前后设置故障点，进程内确定性地运行，另加少量对子进程 kernel 的真实 SIGKILL 测试；(5) 断电下的持久性依赖 SQLite FULL 同步，写进文档，不做测试。fmt、clippy（`-D warnings`）和 test 全部通过；平台证据按 `kernel/AGENTS.md` 的等级标注 | 尚未接入插件，不消除任何妥协 | — |
| **2 Shadow** | 插件里加入模式开关，默认 off。shadow 下异步观测 P0-8 列出的各个接入点，比较记录存放在 kernel 里，不写进 `feed.jsonl` | **门槛：** 人类已经决定 Operator 认证方案（ADR 261208-201500，2026-12-09 决定：第二阶段用插件持有的 operator token）。启用 kernel、提交 Apply 基线、读取诊断都经过 Operator 路径；不是经这条路径提交的基线，标记为“不可信”，不计入第三阶段的门槛证据。off 模式下现有测试全部不变。kernel 处于以下任一情况时，原生的结果和投递都不变，而且 kernel 永远不进入投递的关键路径：可达但拒绝、很慢、不存在、版本不匹配、观测队列已满。报告必须对每类关键操作都给出非零的成对覆盖，并分别列出缺失、迟到和过期的阶段；“0 次比较里 0 个不一致”不算证据。OVERVIEW 和 README Limitations 已更新 | 得到放在 checkout 之外的独立审计证据，各种偏差可以被观测到 | 投递、原生旁路和旧会话问题全部维持原样（ATK-002/003/005/014） |
| **3 Kernel-primary** | 插件的 `team_send_message` 和发件箱改由 kernel 决定，Paseo 作为驱动；`feed.jsonl` 退化为投影；Apply 提交策略快照 | **门槛：** 人类批准切换某个具体的 Swarm；Operator 认证已升级为口令方案或 OS 隔离（ADR 261208-201500 Q2）；shadow 报告中没有无法解释的不一致，覆盖率满足第二阶段的要求；切换栅栏通过测试。Apply、reset、spawn、terminate 对会话的修改都经过 kernel 意图和驱动执行，或在该 Swarm 上禁用（见 ADR 261208-034152 §1）。另需以下证据（修订于 2026-12-08，人类已于 2026-12-09 确认）：ATK-011，socket 和发现文件仅属主可访问，不监听任何 TCP 端口；ATK-015，账本读权限由 kernel 执行，插件的 feed RPC 经 Operator 路径认证查看者后只返回过滤结果；ATK-016，kernel-primary 配置下的崩溃恢复测试（故障点加 SIGKILL）全部通过 | checkout 中的 YAML 和 labels 不再有权威；有界队列、幂等、FIFO 和版本锁定在 kernel 边界生效（ATK-004 到 ATK-010、ATK-012 到 ATK-014） | 原生 `send_agent_prompt`、生命周期工具、回调和 MCP 调用方未绑定身份的问题仍然存在；仍需 Paseo 提供会话级凭据、对原生路由的管控，以及确认消费或撤回的信号 |
| **4 Kernel-only** | kernel 自己的会话驱动（kernel 提供的 MCP 或 ACP），成员自持 token，Paseo 只作 UI | 参与这个 Swarm 的 harness 都有经过认证的 kernel 路由；对这些会话的原生路径已经关闭或受到管控 | Paseo 不再参与投递和生命周期的权威判断，也不再需要从时间线推断消息 | 需要 Paseo 隐藏或管控原生工具，harness 也要配合。是否以及如何向 Paseo 提出需求，由人类决定 |
| **5 多设备**（未排期） | 节点之间的传输、委托凭据、Project 文件服务 | 另立 ADR | ATK-017、ATK-018 | 中继或网络方案需要人类批准 |

### 2a. shadow 证据规则（人类决定，2026-12-09）

shadow 比较中，kernel 的判断逻辑独立于插件，但输入事实全部来自插件上报，同一 OS 用户、没有沙箱的成员可以伪造或隐藏它们（SPEC §13.5）。因此：

- 比较窗口可以作为切换到第三阶段的证据，但每个窗口必须带主机可信度标签（主机隔离状况、成员是否全部沙箱运行、基线是否经 Operator 批准）以及 kernel 计算的 `baseline_trusted`、`control_rollback` 和采集摘要。
- 基线不可信、发生控制记录回滚、或包含已丢弃窗口的时段，一律不计入证据。
- 每次批准某个 Swarm 切换时，由人类查看这些标签和绕过流量（原生 `send_agent_prompt`）的统计后决定；不设自动通过的数字门槛。
- Feed 和状态查询两类比较器实现之前，任何窗口都不能支持第三阶段切换。

### 3. 不变的约束

- 在人类批准某个 Swarm 切换之前，Paseo 原生路径始终是默认。
- 每个阶段都满足完成定义（Definition of Done）：验证者给出 Passed 报告、Lead 批准、所有检查通过、文档和状态已更新。
- 插件行为发生变化的阶段（第二阶段起），同步更新 OVERVIEW 和 README Limitations。

## 需要人类决定

**人类决定（2026-12-08）：** 批准本组 ADR（034149–034153，已按 P0-4r 评审修订）和第一阶段的范围及验收标准。另开一条 main 修复线，修复威胁模型第 6 节列出的、不需要写权限即可利用的缺陷（DEF-01、04、05、06）。修复在单独的 git worktree 里进行，只提交到本地。

- 批准第一阶段的范围和验收标准（上表）。
- Operator 认证方案必须在第二阶段开始前决定，不能拖到第三阶段（P0-4r integration-dev 第 3、7 条）。第一阶段不受影响。

## 未采用的方案

- **跳过 shadow，直接上 kernel-primary：** 没有证据证明两边的决定一致，回滚风险高。
- **kernel 不可达时自动退回 off：** 这就是 ATK-013 描述的降级攻击，在权威模式下不允许。
