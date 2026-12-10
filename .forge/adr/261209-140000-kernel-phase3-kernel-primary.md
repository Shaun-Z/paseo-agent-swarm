---
author: Shaun-Z
status: proposed
decided: —
---
# 通信 kernel：第三阶段（kernel-primary）

依据：
- 路线图 ADR 261208-034153 中的第三阶段和 §1 切换栅栏；
- 会话驱动 ADR 261208-034152 §1；
- Operator 认证 ADR 261208-201500 第三阶段的口令方案；
- 第二阶段收尾报告 `kernel/docs/verification/phase2-closing.md`（人类于 2026-12-09 接受）；
- 口令设计 `kernel/docs/phase3-operator-passphrase.md`（16c3ef1、16fa6b7）；
- 成员生命周期草案 `kernel/docs/phase3-member-lifecycle.md`（a0a7113）；
- 威胁模型 ATK-019 至 ATK-036（26adfc9、493e0cb）；
- ACP 驱动试验 `kernel/docs/spikes/acp-driver.md`（ab35995）；
- kernel-dev 的 CHALLENGE #900 和 #902。

插件切换点清单（P3-2）完成后补入 §6，SPEC 正文在人类决定 §10 之后编写。

## 背景

第二阶段证明：在 shadow 模式下，kernel 对 17 类操作的判断可以和 Paseo 原生路径逐项对齐，kernel 出问题时原生投递不受影响。第三阶段要把**决定权**交给 kernel，投递仍由 Paseo 执行：插件作为经过认证的驱动，按 kernel 的决定投递。

这是 kernel 第一次拥有真正的权威，所以 Operator 冒充和输入伪造从"污染对比数据"变成了"真实越权"。

## 决定

### 1. 范围

对一个切换到 `kernel_primary` 的 Swarm，下面这些操作由 kernel 授权、记账并排队，插件只按 kernel 的结果执行：
- 插件的 `team_send_message`；
- 发件箱的并发和过期；
- spawn、审批和终止；
- Apply 的策略提交。

`feed.jsonl` 退化为 kernel 账本的投影。其他 Swarm 保持原来的模式（off 或 shadow），互不影响。

不在范围内：
- kernel 自己的会话驱动（第四阶段）；
- 多设备（第五阶段）；
- 隐藏原生 `send_agent_prompt`（需要 Paseo 配合，见 §8）。

### 2. Operator 认证：终端口令

按 `phase3-operator-passphrase.md` 的定稿执行（16c3ef1 §7、16fa6b7 §9，以及 #761 补充）：

- **存储：** kernel home 里只保存 Argon2id 慢哈希，参数 m=128 MiB、t=3、p=1。口令由 CLI 在终端不回显地读取，非 Unix 平台一律拒绝。
- **单次授权：** 每输入一次口令，只为一个具体请求签发一次性授权。授权绑定规范化 `{method, params}` 的 SHA-256，有效期不超过 900 秒。签发时间在未来的授权一律拒绝。
- **先作废再执行：** 授权在操作执行前就在独立事务里作废，操作失败也不恢复。重放已提交的 `operation_id` 只返回已存的结果，不需要授权。
- **防猜测：** 全 kernel 共用一个失败计数，前 3 次不延迟，之后指数退避，上限 60 秒，没有永久锁定。找回码保存在主机之外。
- **审计：** 每个受门控的事件和提交记录都带 `auth_method`（`token` 或 `token+passphrase`）。只有 `token+passphrase` 才算第三阶段证据。
- **门控范围：** 模式切换，以及 `kernel_primary` Swarm 上所有 Operator 操作（策略提交、`member.approve`、`member.terminate` 的 remove 和 stop_all、requeue 等）。只读授权的方法集合是封闭的，永远不包括写操作。
- **剩余风险（R1）：** 没有沙箱的同用户进程仍可以直接改写授权表或 kernel 二进制。OS 隔离是可选加固，不是门槛。

说明：ADR 261208-201500 原文写的是"短期 operator 会话"，定稿设计改为单次请求授权，没有会话。以本 ADR 为准。

### 3. 成员生命周期由 kernel 掌管

按 `phase3-member-lifecycle.md`（a0a7113）及其 §8 裁定执行：

- **方法：**
  - `member.spawn`：驱动证明父成员的会话；
  - `member.approve`：Operator；
  - `member.reject`：Operator，不门控；
  - `member.terminate`：`one` 由驱动证明发起者的会话；`remove` 和 `stop_all` 需要 Operator 加门控。
  - 另有 `lineage.get` 和 `member.proposals` 两个只读方法。
- **族谱：** 族谱单独持久化，有自己的版本号，按（swarm、node）计。自动 spawn 不改动人工审阅过的策略版本。
- **权限：** 生成成员的权限挂在成员本身（`MemberOrigin::Generated { parent, grants }`），授权时沿父链逐级收窄。
- **spawn 限制：** `spawn_policy` 写进已提交的策略，由 kernel 用自己的时钟和记录执行。命中限制的请求转为提案；超过硬上限的请求直接拒绝。
- **提案：** 提案 ID 由 kernel 分配，审批时绑定提案摘要。
- **终止：** 终止会撤销会话 epoch，该成员收发的待投递消息标为 `failed`，原因为 `member_terminated`；正在派发的消息按 §8 的 `uncertain` 规则处理。
- **会话绑定：** `session.bind` 接受策略或族谱中的成员，与终止在同一事务里串行。
- **预留：** 族谱记录预留 `origin_node` 字段。
- **切换前不可用：** off 和 shadow Swarm 上调用 `member.*` 返回 `conflict`，每个 Swarm 同一时间只有一个权威。

### 4. 权威判断与 shadow 完全分离（#900）

- **不复用 shadow 逻辑：** shadow 比较器的代码路径和输入，一律不用于权威判断。下面这些必须改用 kernel 自己的状态，各有对应测试：
  - terminate 的 remove 和 stop_all 不检查主体；
  - 审批只看提案是否存在；
  - drain 用插件上报的上限、运行数和排位；
  - 过期用插件上报的时间。
- **数据隔离：** shadow 表和权威表互不读取。Observer 主体不能影响任何授权状态。
- **存活状态：** 成员是否在运行，只看已认证驱动的 `session.bind` 和 `driver.occupancy`。收件人和终止对象都要检查是否仍在运行（第二阶段的遗留项）。
- **信息不全即拒绝：** shadow 中的 `facts_missing`、`lineage_unknown`、`proposal_missing`，在权威判断中一律对应拒绝（deny 或 `forbidden`）。

### 5. 驱动

第三阶段的驱动是 Paseo 插件，作为经过认证的 Driver 主体（ADR 261208-034152 §1）：
- 领取投递租约后调用 `agents.ref(id).send(...)`，回报 `handed_off`、`refused` 或 `uncertain`；
- 上报占用状态和会话生命周期；
- 重连时必须对账。

规则（ATK-029 至 ATK-032）：
- **租约：** 单次使用，并绑定会话 epoch。
- **投递含义：** `handed_off` 只表示 Paseo 接受了这次投递，不表示 Agent 已经读到。
- **已读：** 驱动不声明 `consumed`，kernel 就永远不标记已读。
- **对账：** 重连后未结清的投递保持 `uncertain`，不盲目重投。

**剩余风险（写入 README Limitations）：**
- kernel 信任驱动上报的 running 和 awaiting_permission 状态（并发上限内的旁路），也信任驱动证明的发送方身份。插件有缺陷或被攻破时，可以越过上限或冒充成员（R1/A4）。

**ACP 驱动（P3-1 结论）：** 不经 Paseo 投递是可行的，但 ACP 1 适配器缺少早期插入回执和持久的幂等保证。ACP 驱动推迟到第四阶段，先只支持一个固定的适配器。`consumed`、`idempotent_deliver` 和单条 `withdraw` 对 ACP 1 适配器不声明。

### 6. 切换点与切换栅栏

按路线图 §1 执行：
- 模式按 Swarm 设置，只能由人类改变，每次切换都需要口令授权；
- 切换时先让旧路径停止接收新请求，再把旧路径上待处理的项目结清或显式作废；
- 状态不明的旧路径工作永远不经 kernel 重放（ATK-026 至 ATK-028）。

切换的前提条件：
- 不存在仍在运行、却没有父成员的早期生成成员（要么终止，要么带父成员重新审批）；
- 当前在运行的生成成员，在一个需要门控的新策略版本下导入族谱；
- 切换审阅列出该 Swarm 在 shadow 中出现过的"预期差异"代码，它们切换后都会成为实际行为变化，由人类逐项确认。

各插件路径在切换前后的具体行为、旧路径上各类待处理项目的处理方式，以及界面上的变化，待 P3-2 清单完成后补入本节。

### 7. kernel 不可达

按路线图 §1：`kernel_primary` Swarm 在 kernel 不可达时拒绝新操作，绝不退回原生路径（ATK-033）。界面显示该 Swarm 处于 kernel 不可达状态。回退到 shadow 或 off 只能通过经门控的 Operator 切换完成（见 §10 Q2）。

### 8. 仍然存在的原生旁路

Paseo 注入的原生 `send_agent_prompt`，以及原生生命周期工具，在第三阶段仍对成员可见，可以绕过 kernel（ADR 261203-053435 T2/T3、ATK-035）。插件只做尽力而为的检测，检测结果不计入 kernel 证据。是否向 Paseo 提出隐藏或管控原生工具的需求，见 §10 Q3。

### 9. 第三阶段收尾证据

**路线图规定的部分：**
- 人类批准切换某个具体的 Swarm；
- Operator 认证为 `token+passphrase`；
- shadow 报告中没有无法解释的不一致，覆盖率达到第二阶段的要求；
- 切换栅栏测试通过；
- ATK-011：socket 和发现文件仅属主可访问，不监听任何 TCP 端口；
- ATK-015：账本读权限由 kernel 执行；
- ATK-016：kernel-primary 配置下的崩溃恢复测试（故障点加 SIGKILL）全部通过。

**本 ADR 新增的部分：**
- §4 的分离测试和信息不全即拒绝的测试；
- `member.*` 的一致性向量；
- ATK-020 至 ATK-036 中标为"可测"的条目，各有测试或实测证据；
- 在开发环境用一个一次性 Swarm 完成一轮完整的切换、运行、回退演练。

## 10. 需要人类决定

**Q1. kernel-primary 下，人工审批 spawn（`member.approve`）是否每次都要输入口令？**

| 选项 | 说明 |
|------|------|
| **A. 是，每次审批都需要口令授权（推荐）** | 人工审批正是同用户恶意进程最想伪造的人类授权。代价是每批准一个成员，多一次终端输入 |
| B. 否，审批只需 operator token | 操作更顺手，但同用户进程可以自行批准扩权的成员 |

**Q2. 是否允许从 kernel-primary 回退到 shadow 或 off？**

| 选项 | 说明 |
|------|------|
| **A. 允许，作为需要口令授权的应急通道（推荐）** | kernel 出现缺陷或长时间不可达时有路可退。回退同样经过切换栅栏，kernel 上状态不明的投递不会交给原生路径重放 |
| B. 不允许，切换是单向的 | 更简单，但 kernel 出问题时，这个 Swarm 只能停摆，直到修好 kernel |

**Q3. 原生 `send_agent_prompt` 的旁路怎么处理？**

| 选项 | 说明 |
|------|------|
| **A. 第三阶段只做检测，写明限制；向 Paseo 提需求留到第四阶段之前再定（推荐）** | 不阻塞第三阶段。kernel 管得住插件自己的路径，原生旁路照实写进 Limitations |
| B. 现在就向 Paseo 提出隐藏或管控原生工具的需求，作为第三阶段的门槛 | 旁路更早关闭，但进度取决于 Paseo，而且要对外发布需求 |

**Q4. 切换时旧路径上还没处理完的消息怎么办？**

| 选项 | 说明 |
|------|------|
| **A. 先送完再切：栅栏关闭后等旧路径队列清空，在超时前送不出的项目显式作废，并在界面列出（推荐）** | 正常情况下不丢消息。作废的项目让用户看得见，不会静默丢失 |
| B. 立即切换：所有待处理项目直接作废并列出 | 切换最快，但正在排队的消息需要重新发送 |

## 未采用的方案

- **第三阶段就用 ACP 驱动：** P3-1 证明可行，但 ACP 1 缺少可靠的投递回执和防重复保证，界面接入也需要 Paseo 支持。推迟到第四阶段。
- **生成成员通过 `policy.commit` 加入：** 自动 spawn 会因此需要人类输入口令，也会让人工审阅过的策略随运行时变化（#900）。
- **复用 shadow 比较器做权威判断：** 它的输入来自插件上报，并且含有为对比而做的简化（#900 第 2 条）。
- **kernel 不可达时退回原生路径：** 攻击者可以通过让 kernel 不可达来迫使系统回退，越过授权（ATK-033）。
