---
author: Shaun-Z
status: accepted
decided: 2026-12-08 04:30
---
# 通信 kernel：身份、寻址与授权

依据：`kernel/docs/communication-inventory.md`（P0-1）、`kernel/docs/threat-model.md`（P0-2）、`kernel/docs/tech-survey.md`（P0-3）§2、§4、§8，以及 `kernel/docs/migration-seams.md`（P0-8）。基础约定见 ADR 261208-014704。

## 背景

现在 Swarm 成员的身份来自三样东西：Paseo labels、open 时绑定的工具作用域，以及 Paseo 的 HTTP MCP 调用方选择器。这三样都不可靠：

- labels 可以被原生 `update_agent` 改掉；
- MCP 只校验一个守护进程范围的 token，这个 token 并没有绑定到具体成员（P0-1 发现 2，ATK-002）；
- Role grants 每次都从 checkout 里的 YAML 实时读取，任何有写权限的成员都能改（ATK-005）；
- 插件 RPC 的上下文（`PluginHandlerContext`）里只有 `paseo`，没有经过认证的人类主体（P0-8 发现 3）。

所有 Agent 会话、Paseo 和插件都以同一个 OS 用户运行。因此对端凭据（`SO_PEERCRED` / SID）只能证明“是同一个用户”，不能区分成员（P0-3 发现 1）。

## 决定

### 1. 标识符

所有标识符都不包含文件系统路径，也不假设各方在同一台设备上。

| 标识 | 形式 | 来源与生命周期 |
|------|------|----------------|
| NodeId | 随机 128 位 ID | kernel 首次启动时生成，以后不变。另有一条可轮换的密钥记录，把当前的 Ed25519 公钥绑定到 NodeId（类似 NATS 的身份记录）。私钥以 owner-only 权限存在 kernel home 里。换密钥不会改变 NodeId，因此也不会改变已有的消息 ID。单设备阶段只有一个节点 |
| ProjectId | kernel 分配的 UUID | 附带一条 Project 位置记录：所在节点和一个不透明的 locator（见 ADR 261208-034152） |
| SwarmId | kernel 分配的 UUID | 映射到 `(ProjectId, teamId)`。团队定义里的 `id` 只是显示名 |
| MemberId | Team definition 里的成员 id | 只在所属 Swarm 内唯一 |
| SessionId + epoch | kernel 签发 | 每次 Apply/reset 创建或替换会话时 epoch 加一。Paseo agentId 只作为驱动层绑定（driver binding）保存，不算身份 |

逻辑地址是 `{swarm, member}`。投递到哪个节点、哪个会话由 kernel 根据绑定关系解析。消息和回执里不出现节点本地路径。

### 2. 主体与凭据

主体分四类：

- **Operator**：人类操作者。
- **Driver**：负责投递、并为会话身份作证的组件。第一阶段是 Paseo 插件。
- **Session**：成员会话。
- **Peer node**：其他设备上的 kernel，留待以后。

v1 的凭据是 256 位随机 bearer token：

- kernel 只保存它的 SHA-256；
- 每个 token 绑定到一个主体和一个 epoch，可以撤销；
- 握手时出示，并且只有在 IPC 层确认对端是同一 OS 用户之后才接受。

协议里为“委托凭据”（Delegated）预留了一个变体，候选实现是 Biscuit。它供多设备阶段离线校验、只能收窄权限的 token 使用，v1 一律拒绝。这样，到需要让其他节点校验凭据时，核心接口不用改。

### 3. 授权

- **默认拒绝。** kernel 对每个操作都调用 `authorize(principal, action, resource, context)`。只要身份、epoch 或策略版本有任何不确定，就拒绝。
- **策略来源。** 策略是 kernel 持有的带版本号的快照，只能通过 Operator 路径（Apply）提交。成员发起的操作不会去读 checkout 里的 YAML（裁决 R1）。
- **委托只能收窄**（ADR 261203-053435 D5/T2）。子成员的有效权限必须是父成员有效权限的子集。spawn 时检查一次，之后每次使用时还要沿当前存活的祖先链再检查一次。
- **能力映射**（`shared/swarm-grants.ts`）：

| 现有 grant | kernel action / resource | 由谁执行 |
|------------|--------------------------|----------|
| `team.message`（scope：`*` 或成员列表） | `message.send` → `member:<id>` | kernel |
| `swarm.spawn` | `member.spawn`、`member.terminate`（只能作用于自己的后代），受 spawn 策略限额约束 | kernel |
| `swarm.propose` | `guide.read`、`guide.propose` | kernel |
| `paseo.read`（scope：工具名） | `driver.read` → 工具名 | 由驱动执行，属于尽力而为；原生工具目录不在 kernel 管辖范围内 |
| `files.read/write`、`shell`、`web.search`、`web.fetch` | 原样作为 harness 能力传给驱动 | harness 负责，kernel 只记录不执行 |

为了不改变现有行为，以下规则作为显式策略事实保留，每条都要有测试（来源：`shared/swarm-grants.ts:47–66,88–101`、`server/team-environment.ts:109–118`、`server/swarm-spawn.ts:71–112,387–398`）：

1. “省略 `grants`”和“`grants` 为空列表”是两回事，必须区分。省略时：可以给所有其他成员发消息，不能 spawn；Orchestrator 默认还有 `guide.read` 和 `guide.propose`。空列表就是什么都没有。
2. `paseo.read` 同时授予 `guide.read`。它的工具名 scope 只限制可以委托下去的范围。
3. Orchestrator 不需要 `swarm.spawn` 也能终止任何生成的成员。任何人都不能终止 Team definition 里配置的成员。
4. 生成的成员可以联系直接父成员和 Orchestrator，但前提是：它的祖先链当前存活且已绑定，并且它自己至少有一个显式的 `team.message` grant。祖先链被撤销后，这个例外随之失效。

kernel 的判断如果有意比现有插件更严格（例如对 sender 做实时检查），在 shadow 比较里登记为“预期差异”，不算不一致。

### 4. 数据存放

kernel 的数据放在当前用户私有的 0700 目录，不在 Project checkout 内（裁决 R1）。

这样可以挡住写权限被沙箱限制在 workspace 内的 Agent，比如 Codex 的 workspace-write 模式。但挡不住拥有不受限 shell 的同用户进程：同一个 OS 用户下，kernel 不使用哈希链或签名，因为密钥和数据库对攻击者同样可读。表结构里预留可为空的 `prev_hash` 和 `origin_sig`，留给多设备阶段使用。这一剩余风险要写进 README 的 Limitations。

## 需要人类决定

**人类决定（2026-12-08）：** Q1 选 A（插件作证）。成员自持 token 的变体在协议里预留，到 kernel-only 阶段再启用。

**Q1. v1 用哪种身份模型？**

| 选项 | 做法 | 优点 | 缺点 |
|------|------|------|------|
| **A. 插件作证（推荐）** | 插件以 Driver 主体连接 kernel，每个操作附带它证明的会话身份；kernel 记录 `attested_by` | 不用改 harness，shadow 和 kernel-primary 都能直接用；与 Paseo 投递路径完全一致 | 继承 Paseo MCP 调用方未绑定身份的问题（ATK-002），这一点只能等 Paseo 改进 |
| B. 成员自持 token | kernel 在会话打开时通过驱动给会话签发 token，成员通过 kernel 自己的 MCP 或客户端直接调用 | 身份不再依赖 Paseo 的工具上下文；也是 kernel-only 阶段的形态 | 同一 OS 用户下，进程之间能互相读取环境变量；需要 kernel 自己提供 MCP 入口；各 provider 的接入方式不同 |
| C. 现在两种都做 | 同时实现 A 和 B | 一步到位 | 第一阶段的工作量和攻击面都翻倍 |

推荐 A：协议里从第一天起两种主体都有，B 在 kernel-only 阶段启用。

**Operator 认证（不在本 ADR 决定，是第二阶段的准入条件）**

Paseo 插件 RPC 不提供经过认证的人类身份。在同一 OS 用户下，有 shell 的成员可以冒充人类调用 Apply。shadow 阶段已经需要 Operator 路径：启用 kernel、提交 Apply 基线、读取诊断都要用到它（P0-4r，integration-dev 第 3、7 条）。因此第二阶段开始前必须决定以下几种做法中的一种：

- 接受“只防沙箱内成员和误操作”，并写入文档；
- 让成员以不同的 OS 用户或在容器里运行；
- 等 Paseo 提供人类主体。

这个问题记录在 ADR 261208-034153 的阶段门槛里。

## 未采用的方案

- **以 OS 对端凭据作为成员身份**：所有会话都是同一个 OS 用户，无法区分成员。
- **沿用 Paseo labels 或 agentId 作为身份**：它们可以被修改，生命周期也和成员不一致。
- **v1 就用 Biscuit、macaroon 或 UCAN**：单机阶段没有收益。macaroon 需要共享根密钥；UCAN 仍是 1.0-rc。
- **v1 做同用户内的签名或哈希链**：攻击者读得到密钥（裁决 R1）。
- **Erlang 式共享 cookie**：一份共享秘密等于把所有权限都交出去（P0-3 §8 列为反面教材）。

参考：NATS 的 JWT/NKey 信任链、D-Bus 的 broker 加对端凭据加策略、Matrix 的逐节点签名、Biscuit 规范（P0-3 Sources）。
