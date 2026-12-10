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
- 威胁模型 ATK-019 至 ATK-041（26adfc9、493e0cb、e087e37）；
- ACP 驱动试验 `kernel/docs/spikes/acp-driver.md`（ab35995）；
- kernel-dev 的 CHALLENGE #900 和 #902；
- 插件切换点清单 `kernel/docs/phase3-switch-inventory.md`（P3-2）。

SPEC 正文在人类决定 §10 之后编写。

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
- **终止：** 终止会撤销会话 epoch，该成员收发的待投递消息标为 `failed`，原因为 `member_terminated`；正在派发的消息按 SPEC §8 的 `uncertain` 规则处理。
- **会话绑定：** `session.bind` 接受策略或族谱中的成员，与终止在同一事务里串行。
- **准入期限：** 获批的成员先处于 `admitted` 状态，第一次绑定会话后变为 `active`。`admitted` 成员不能收发消息。15 分钟内没有绑定的，以 `never_bound` 终止。细节见 SPEC。
- **预留：** 族谱记录预留 `origin_node` 字段。
- **切换前不可用：** off 和 shadow Swarm 上调用 `member.*` 返回 `conflict`，每个 Swarm 同一时间只有一个权威。

### 4. 权威判断与 shadow 完全分离（#900）

- **不复用 shadow 逻辑：** shadow 比较器的代码路径和输入，一律不用于权威判断。下面这些必须改用 kernel 自己的状态，各有对应测试：
  - terminate 的 remove 和 stop_all 不检查主体；
  - 审批只看提案是否存在；
  - drain 用插件上报的上限、运行数和排位；
  - 过期用插件上报的时间。
- **数据隔离：** shadow 表和权威表互不读取。Observer 主体不能影响任何授权状态。
- **成员状态：** 成员状态只来自 kernel 自己的策略、族谱，以及已认证驱动的 `session.bind`（第二阶段的遗留项）。
  - 收件人必须是策略成员或 `active` 族谱成员；终止对象必须是未终止的族谱成员。
  - 没有当前会话的收件人照常排队，等待租约。
  - `driver.occupancy` 只用于并发控制，不用来判断成员状态。
- **信息不全即拒绝：** shadow 中的 `facts_missing`、`lineage_unknown`、`proposal_missing`，在权威判断中一律对应拒绝（deny 或 `forbidden`）。

### 5. 驱动

第三阶段的驱动是 Paseo 插件，作为经过认证的 Driver 主体（ADR 261208-034152 §1）：
- 领取投递租约后调用 `agents.ref(id).send(...)`，回报 `handed_off`、`refused` 或 `uncertain`；
- 上报占用状态和会话生命周期；
- 重连时必须对账。

规则（ATK-029 至 ATK-032、ATK-042）：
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
- 策略里的所有生成成员，在一个需要门控的新策略版本下导入族谱：有当前会话的导入为 `active`，没有的导入为 `admitted`，并开始计算 `never_bound` 期限；切换审阅逐个列出这些成员；
- 切换审阅列出该 Swarm 在 shadow 中出现过的"预期差异"代码，它们切换后都会成为实际行为变化，由人类逐项确认。

各插件路径在切换前后的具体行为，见 `kernel/docs/phase3-switch-inventory.md`（P3-2）。据此决定如下。

**6.1 栅栏记录。** 每个 Swarm 有一条持久的切换记录，同时写入主机本地控制存储和 kernel。记录内容：
- 新旧权威、操作 ID；
- 预期的模式、worker 和 placement 版本；
- 准入屏障；
- 每个待处理项目的结清结果。

只有这些都持久化之后，才报告栅栏完成。

插件里所有会产生效果的入口，都必须在对外产生效果之前，立即重新检查当前权威：
- 直接发送、立即 drain、回调和定时器；
- 会话打开、回合结束、归档；
- Feed 和 status 读取。

现在的 Project 锁、队列锁和 feed 锁都只在单个进程内有效，挡不住另一个或过时的 worker。所以切换时，必须撤销旧 worker 及其租约（含驱动 epoch）。如果主机无法证明过时的 worker 已经停止或被隔离，切换保持未完成，新操作继续被挡住。

**6.2 切换恢复。**
- **崩溃：** 在本地栅栏和 kernel 提交之间崩溃时，准入保持封锁，直到按原操作 ID 对账完成。
- **记录缺失或损坏：** 一个曾经受保护的 Swarm，如果控制记录缺失或损坏，保持封锁或 primary 状态，绝不当作首次 off 处理。
- **不重放：** 结果不明的工作永不重放，也绝不导入 shadow 的模拟状态。

**6.3 旧路径上待处理项目的结清。**
- **尚未发出的排队项：** 按 §10 Q4 的决定处理。
- **sending、accepted 或 uncertain 的项：** 不交给 kernel。Paseo 已经接受的投递留在原生路径，并保留来源记录。结果不明的保持不明。
- **待审批的 spawn 提案：** 作废，切换后经 `member.spawn` 重新提交。
- **预留但未完成的会话：** 先验证并恢复，或者清理掉，再导入族谱。

**6.4 生命周期意图。** `member.*` 只做决定，不负责对真实会话产生效果。按 ADR 261208-034152 §1，第三阶段新增经 kernel 授权、带栅栏的生命周期意图方法：
- kernel 生成意图；
- 驱动领取，以幂等方式执行，再回报结果；
- 结果不明时按 `uncertain` 对账。

意图覆盖以下操作：
- Apply 对会话的修改；
- reset、restore 和 reconnect 的 placement 变化；
- spawn 获批后的会话创建；
- terminate 和 stop_all 的归档。

`policy.commit` 或普通的 `session.bind` 本身不足以代替意图。`stop_all` 在同一个受门控的事务里，同时关闭该 Swarm 的自动 spawn 准入，以保留今天 Stop All 会关闭原生自动审批的行为。

**6.5 其他插件操作在 kernel_primary 下的处理。**
- **模型指南：** 读取和提议由 kernel 授权，方法是新增一个只读、带审计的 `capability.check`，参数为发起者会话、能力和范围。人类在界面上审阅指南改动，仍由插件的主机本地审批完成，因为这改的是 Project 文件，不是 Swarm 通信。
- **Feed：** 读取由 kernel 执行权限（ATK-015）。插件经 Operator 路径认证查看者，只返回过滤后的结果。
- **status：** 投影由 kernel 依据驱动上报的占用和自己的队列生成。
- **策略设置：** spawnPolicy 和并发设置一律走受门控的 `policy.commit`。
- **Load 和 Git import：** 只写草稿，必须经过 Apply（受门控）才生效。
- **Destroy、成员提升和迁移：** 在 kernel_primary 下禁用，需要先回退。

**6.6 界面。** 分别显示以下几项，所有新文字按 AGENTS.md 规则提供四种语言：
- 模式；
- 切换状态和版本；
- 旧工作的处理结果；
- 驱动连接状态；
- 最后一次核实的状态。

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
  - 故障点除投递外，还覆盖族谱事务：spawn 和准入、审批、带投递失败的终止级联、绑定后转为 active、定时到期。

**本 ADR 新增的部分：**
- §4 的分离测试和信息不全即拒绝的测试；
- `member.*` 的一致性向量；
- ATK-020 至 ATK-041 中标为"可测"的条目，各有测试或实测证据；
- 在开发环境用一个一次性 Swarm 完成一轮完整的切换、运行、回退演练。

## 10. 需要人类决定

以下两点已由人类批准的 ADR 决定，这里不再重复提问：
- kernel 不可达时直接拒绝、不设本地排队（路线图 ADR 261208-034153 §1；ATK-033 中的有界本地队列需要另行做产品决定）；
- 两个切换方向、每次模式切换都需要口令授权（ADR 261208-201500 第三阶段口令方案，以及 16c3ef1 裁定 4）。

**Q1. kernel-primary 下，人工审批 spawn（`member.approve`）是否每次都要输入口令？**

| 选项 | 说明 |
|------|------|
| **A. 是，每次审批都需要口令授权（推荐）** | 人工审批正是同用户恶意进程最想伪造的人类授权。代价是每批准一个成员，多一次终端输入 |
| B. 否，审批只需 operator token | 操作更顺手，但同用户进程可以自行批准扩权的成员 |

**Q2. 是否允许从 kernel-primary 回退到 shadow 或 off？**

| 选项 | 说明 |
|------|------|
| **A. 允许，作为需要口令授权的应急通道（推荐）** | kernel 出现缺陷或长时间不可达时有路可退。回退同样经过切换栅栏，kernel 上状态不明的投递不会交给原生路径重放。kernel 无响应时，由人类先停掉 kernel 进程，再在终端运行离线回退命令：CLI 拿到 kernel home 的单实例锁，以此证明 kernel 已停止；然后核对口令，按 §6.3 结清 kernel 上的待处理项，最后写出回退凭据。插件必须读到这份凭据，才重新启用原生路径 |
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
