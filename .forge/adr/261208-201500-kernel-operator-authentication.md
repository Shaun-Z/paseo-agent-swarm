---
author: Shaun-Z
status: accepted
decided: 2026-12-09
---
# 通信 kernel：Operator 认证（第二阶段准入条件）

依据：ADR 261208-034149“Operator 认证”一节、ADR 261208-034153 第二阶段门槛、威胁模型 ATK-002/005/011、裁决 R1（同一 OS 用户内不做密码学防护）。

## 背景

kernel 有四类主体：operator、driver、session、observer。`policy.commit`、`swarm.register`、`delivery.resolve` 和读取全部账本只有 operator 能做（SPEC §6）。在第二阶段，启用 shadow、提交 Apply 基线和读取诊断报告都要经过 Operator 路径。

问题在于 Paseo 插件 RPC 不提供经过认证的人类身份。插件服务端只知道“有一个 RPC 调用进来了”，分不清这是人类在 UI 里点了按钮，还是成员通过 Paseo 的 API 发来的同样请求。成员和 kernel、插件跑在同一个 OS 用户下，如果有 shell，还能读取同一用户的文件。

现有的防线（已在第一阶段的设计里）：

- kernel home 是 0700，放在 checkout 之外。凭据只以哈希存盘。
- 在工作区沙箱里运行的成员读不到 kernel home，也连不上 socket（取决于 provider 的沙箱策略）。
- 握手时先证明 kernel 再交出 token（SPEC §5），冒充 kernel 拿不到 token。

## 威胁边界

| 攻击者 | 现有防线是否足够 |
|--------|------------------|
| 沙箱内的成员（不能读 kernel home） | 足够：拿不到 operator token |
| 误操作（成员误调用 RPC） | 足够：kernel 只接受 operator 主体 |
| 没有沙箱、有 shell 的同用户成员 | 不够：它能读插件可读的任何文件，可以冒充插件，也能改同用户可写的插件代码 |
| 其他 OS 用户 | 足够：0700 目录、对端 uid 检查 |

任何方案都无法在同一 OS 用户内完全防住没有沙箱的成员，除非把成员移到另一个 OS 用户或容器里（R1）。各方案的差别在于把门槛抬到多高、付出多少成本。

## 需要人类决定

**人类决定（2026-12-09）：** Q1 选 A（第二阶段用插件持有的 operator token，README Limitations 写明同用户成员可冒充 Operator 的边界）；Q2 选 A（进入第三阶段之前，至少实现口令方案 B 或部署 OS 隔离 C）。token 的签发、轮换和撤销按 SPEC §12 的 `swarm-kernel principal` 命令进行。

**Q1. 第二阶段（shadow）用哪种 Operator 认证？**

| 选项 | 做法 | 能防住 | 防不住 | 成本 |
|------|------|--------|--------|------|
| **A. 插件持有 operator token，写明边界（推荐用于第二阶段）** | 人类用 kernel CLI 生成 operator token，存入只有插件读取的 0600 文件（在 kernel home 或插件数据目录里）。插件只在 UI 发起的 RPC 中使用它。README Limitations 写明：没有沙箱的同用户成员可以冒充 Operator | 沙箱内成员、误操作、其他用户 | 没有沙箱、有 shell 的同用户成员 | 低，第二阶段可以立即开始 |
| B. A 加上人类口令 | 在 A 的基础上，关键操作（启用 kernel、切换模式、提交 Apply 基线、requeue）要求人类在 Paseo UI 中输入口令。kernel 只保存口令的慢哈希（需要新 crate，例如 `argon2`，需批准），验证通过后发一个短期 operator 会话 | 在 A 的基础上，还能防住读得到文件但不知道口令的成员 | 能改插件代码并截获下一次输入的同用户成员；弱口令可被离线暴力破解 | 中：UI、口令设置和找回、多一个依赖；每次关键操作多一步 |
| C. 成员换 OS 用户或进容器 | 成员会话以另一个 OS 用户运行，或者放进容器；kernel home 对它们不可读 | 包括没有沙箱的成员在内的全部同机攻击 | — | 高：依赖 Paseo 和各 provider 的启动方式，插件管不了；需要人类改部署 |
| D. 等 Paseo 提供人类主体 | Paseo 在插件 RPC 上附带经过认证的人类身份 | 同 B，且不需要口令 | 取决于 Paseo 的实现 | 第二阶段无限期推迟 |

推荐：**第二阶段用 A**。shadow 模式下 kernel 没有任何权威，Paseo 照常投递；冒充 Operator 最多污染对比数据，影响不到消息的投递。同时把 **Q2** 列为第三阶段（kernel-primary）的门槛，那时 kernel 开始有真正的权威。

**Q2. 第三阶段之前是否必须升级到 B 或 C？**

| 选项 | 说明 |
|------|------|
| **A. 是：第三阶段之前，至少实现 B，或者部署 C（推荐）** | kernel-primary 下 Operator 能提交策略、放弃或重投消息，冒充的后果变成真实的越权 |
| B. 否：沿用 A，接受并写明边界 | 不额外开发，风险由人类自己承担 |

## 第二阶段的 Operator 证明（人类决定，2026-12-09）

Paseo 的通用插件 RPC 也能被成员 agent 调用，插件无法从 RPC 本身判断请求来自人类。为了让 Q1-A 中“沙箱内成员不能冒充 Operator”成立，第二阶段每一个关键操作都需要在主机上做一次本地确认：

- 关键操作包括：激活凭据、配置和启动 kernel、登记 Swarm、切换模式、提交 Apply 基线、查看比较报告。
- 插件在 UI 中准备操作，给出一条主机终端命令；人类运行它，在插件私有控制目录中生成一次性批准文件。批准绑定 daemon、kernel home、操作、Project/Workspace/Swarm、相关版本号、候选配置摘要、操作 ID 和过期时间。
- 插件验证后先原子地写入“已使用”记录，再执行操作，因此批准不能重放。
- 查看比较报告的授权在一次确认后最多保持 15 分钟。
- 同一 OS 用户、没有沙箱的成员仍可伪造批准文件，这一点在 README Limitations 写明（R1）。

细节见 `kernel/docs/phase2-shadow-design.md` §2。

## 第三阶段的口令方案（人类决定，2026-12-09）

人类在 Q2-A 的两种做法中选择**终端口令**（方案 B 的变体），作为进入第三阶段的门槛：

- 口令不经过 Paseo UI 或插件 RPC。人类在主机终端运行现有的本地确认命令（`swarm-kernel` CLI）时，CLI 不回显地读取口令。
- kernel home 里只保存口令的 Argon2id 慢哈希（RustCrypto `argon2` crate，MIT/Apache-2.0，纯 Rust，无原生构建步骤；Lead 批准该依赖）。
- 验证通过后，kernel 签发一个短期 operator 会话，只绑定这一次被批准的操作（操作、Swarm、版本号、候选摘要、操作 ID、过期时间），不能用于其他操作。
- 审计事件记录认证方式 `token+passphrase`。只有这种方式提交的基线和切换操作，才能算作第三阶段证据。
- 剩余风险：没有沙箱的同用户成员如果能改写 kernel 二进制或读取终端输入，仍可绕过（R1）。OS 隔离（方案 C）可作为可选的部署加固，不是门槛。
- 口令的设置、更换和找回，以及会话的有效期，在第三阶段设计中写入 SPEC §12。

## 对协议的影响

- 无论选哪一项，线协议不变：operator 仍然在握手时用 `auth{token}` 认证。B 只是在 kernel 里给“签发短期 operator 会话”加一个前置条件。
- 审计事件记录 operator 主体和认证方式（`token` 或 `token+passphrase`），第三阶段的门槛证据可以据此判断某条基线是否可信。
- 多设备阶段：operator 凭据绑定在节点上，由该节点的 kernel 验证，不跨设备传播。

## 未采用的方案

- **用 TTY 或终端检测判断是人类：** 同用户进程可以用 `script` 之类的工具伪造 TTY。
- **在 kernel 里校验调用方的进程树：** 平台相关，PID 会被复用，同用户进程也可以伪造父进程关系。
- **把 operator token 写进 checkout 或环境变量：** 成员能直接读到。
