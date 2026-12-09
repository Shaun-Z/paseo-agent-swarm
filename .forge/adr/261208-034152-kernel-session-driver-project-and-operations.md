---
author: Shaun-Z
status: accepted
decided: 2026-12-08 04:30
---
# 通信 kernel：会话驱动、Project 位置与运维

依据：P0-1 中的 provider 差异和 hook 部分；P0-3 §7；P0-7 的实测结果；P0-8 中的“Authority and outages”。

## 决定

### 1. 会话驱动接口（SessionDriver）

消息怎样进入 Agent 的上下文取决于 harness。kernel 负责做决定，驱动负责执行。驱动本身是一个 Driver 主体，需要通过认证（见 ADR 261208-034149）。

接口包含以下内容：

- `capabilities`，声明驱动支持什么：
  - `ack`：能否确认交付；
  - `consumed`：能否报告消息已被模型读到；
  - `withdraw`：能否撤回；
  - `occupancy`：能否报告会话占用情况；
  - `lifecycle`：能否报告会话生命周期事件；
  - `idempotent_deliver`：同一个 `delivery_id` 重复投递时，harness 能否保证只生效一次。
- `deliver(lease, envelope)`：返回以下三种结果之一（规则见 ADR 261208-034151 §5）：
  - `handed_off`；
  - `refused{retryable}`：可重试的拒绝回到 `queued`，不可重试的拒绝进入 `failed`；
  - `uncertain`。
- `occupancy` 和生命周期事件上报：会话打开、轮次结束、归档、重置，以及正在运行、等待权限、正在初始化这几种占用状态。
- **生命周期意图**：`create`、`archive`、`reset`（P0-4r integration-dev 第 4 条）。
  - 从 kernel-primary 开始，Apply、reset、spawn 和 terminate 对真实会话的修改，都要先由 kernel 授权并生成一个带 fencing 的意图，再由驱动以幂等方式执行并回报结果。
  - 做不到这一点的操作，必须在该 Swarm 上禁用。
  - kernel-only 阶段由 kernel 自己的驱动执行这些意图。
- **重连对账** `reconcile`：驱动重新连接时上报它看到的状态，包括已注册会话的 epoch、Paseo 原生队列里的证据，以及各会话的占用情况。
  - kernel 据此结清 `dispatching` 和 `uncertain` 的投递。
  - 仅凭会话重新打开或 hook 通知，不能注册新的 epoch，也不能证明消息已被读取。

kernel 只依据驱动声明的能力来解释它的回报。比如驱动没有声明 `consumed`，kernel 就永远不会把消息标记为已读。

驱动的演进分三步：

1. **第一到第三阶段：** Paseo 插件就是驱动。它以 Driver 身份连接 kernel，领取投递任务后调用 `agents.ref(id).send(...)`，再把 Paseo 的结果回报给 kernel。
2. **以后：** kernel 自己提供 MCP 入口给成员使用（对应 ADR 261208-034149 的 Q1-B）。
3. **再往后：** ACP 驱动，本仓库和部分 provider 已经在使用 ACP。

### 2. Project 位置

Project 是一条数据记录，包含 `project_id`、所在节点和一个 `locator`：

- `locator` 对 kernel 核心是不透明的，只有 Project 所在节点上的适配器才会解释它，例如把它当作本地路径。
- 核心 API 不接受也不返回文件路径。
- 当前只支持本地 Project。Project 位于其他设备时，需要一个通过能力授权的“Project 文件服务”，这个服务留到以后实现（ATK-012、ATK-018）。
- 发送方、接收方和 Project 是否在同一台设备上，是一个按需查询的事实，不是隐含前提。

### 3. 运维

- **形态：** 一个独立的每用户守护进程，暂定名 `swarm-kernel`。它不依赖 Paseo 也能运行，这是使命第 1 条的要求。
- **kernel home**（P0-4r C6）：一个实例对应一个 kernel home。
  - 默认是每用户数据目录，可以用 `--home` 或环境变量覆盖，与 `paseo --home` 的做法相同。
  - 锁文件、数据库、发现文件、节点密钥和 socket 都放在各自的 home 里。插件配置决定连接哪个 home。
  - 开发守护进程（`~/.paseo-dev`）和生产守护进程（`~/.paseo`）因此使用不同的 kernel 实例，在开发环境测试新 kernel 不会碰到生产 Swarm。
- **单实例：** 同一个 kernel home 只能有一个实例，由锁文件保证。启动时发现残留的 socket 或发现文件，先确认锁已经释放，再清理。
- **发现：** 通过发现文件，见 ADR 261208-034150。客户端找不到 kernel 时得到明确的“不可达”错误。权威模式下这个错误会导致操作失败并拒绝执行。
- **配置：** 放在 kernel home 里（`config.json`），不放在共享的每用户配置目录，这样两个 kernel home 不会共用设置（文字修订于 2026-12-08，人类已于 2026-12-09 确认；原文为“每用户配置目录”，与“一个实例对应一个 kernel home”矛盾）。schema 带版本号，遇到未知字段时拒绝启动。
- **日志：** 放在每用户状态目录里，按大小轮转。日志里绝不写 token、秘密或消息正文，只记录 ID 和长度。
- **升级与版本不匹配：**
  - 握手失败时，插件显示需要的版本和实际的版本；
  - 磁盘数据格式用 SQLite 的 `user_version` 做前向迁移；
  - 遇到更新版本写出的数据时拒绝打开，不做降级。
- **分发：** 第一阶段由用户自己安装：从源码构建，或手动下载。插件通过配置找到二进制文件，并在 `hello` 时校验版本。以后再定分发方式，可选项有：插件在用户明确操作后下载固定 SHA-256 的 GitHub release 资产、发布 npm 平台包、代码签名。这些都需要人类批准，见 ADR 261208-014704。
- **二进制位置（ATK-019，修订于 2026-12-08，人类已于 2026-12-09 确认）：** 版本校验发生在进程启动之后，挡不住被替换的二进制，所以启动前必须先检查位置。
  - 插件只从人类配置的路径启动二进制，这个路径必须在任何 Project checkout 和 Workspace 之外；落在其中时拒绝启动。
  - 启动前用 `lstat` 检查：不是符号链接；属于当前用户；组和其他用户不可写。所在目录同样不能被组或其他用户写入。
  - 可以选择在配置里固定 SHA-256，插件启动前比对。
  - 同一 OS 用户下没有沙箱的成员仍然可以替换二进制，这一点不做超出 R1 的保证，在 README Limitations 里写明。

## 需要人类决定

**人类决定（2026-12-08）：** Q4 选 A（用户手动启动，插件提供显式的启动按钮，不自动启动）。

**Q4. 谁启动 kernel？**

| 选项 | 说明 | 风险 |
|------|------|------|
| **A. 用户手动启动，插件提供显式的“启动 kernel”按钮（推荐）** | 用户可以在终端运行 `swarm-kernel serve`；也可以在 UI 中点按钮，由插件以分离进程的方式启动已配置的二进制文件（P0-7 已验证插件可以使用 `child_process`） | 需要多做一个 UI 操作 |
| B. 为某个 Swarm 启用 kernel 后由插件自动启动 | 体验最顺 | 后台自动拉起进程，用户不知情。插件重载时 kernel 的生命周期容易出现异常 |
| C. 系统服务（systemd、launchd、Windows 服务） | 最稳定 | 每个平台的安装步骤都不同，第一阶段成本高 |

## 未采用的方案

- **在 Paseo 插件进程内运行 kernel：** 违背“kernel 不依赖 Paseo 独立运行”的要求。插件重载会中断投递。
- **在插件安装时编译 Rust：** manifest 只运行 `npm ci --ignore-scripts`，不能编译。
- **把二进制文件提交到 Git：** 仓库会膨胀，也无法审计。
