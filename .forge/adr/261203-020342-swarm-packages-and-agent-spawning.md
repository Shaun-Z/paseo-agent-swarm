---
author: Shaun-Z
status: accepted
decided: 2026-12-03 02:03
---
# Swarm 配置分为四层存储；主 agent 通过“提议 → 审批 → 应用”派生子 agent

本文修订 ADR 261029-093300 和 261030-144902 中关于存储位置的约定。“一个 Workspace 对应一个团队、按标题匹配”的规则保持不变。

## 背景

目前的布局：团队定义放在 `.agents/swarms/*.yaml`，纳入 git；它引用的 prompt 放在 `.agents/paseo-agent-swarm/<id>/prompts/`，这个目录会自行忽略，不进 git；工作记录也放在同一个目录；本机运行信息放在 `.agents/.runtime/`。这个布局有三个已经出现的问题：

1. 定义纳入了 git，它引用的 prompt 却不在 git 里。clone 下来的定义因此引用了不存在的文件。
2. Team ID 同时写在多处路径中。改 ID 会导致路径失效：TASK-006 的改名迁移，以及 `sde-team`/`raspi-team` 的路径错位，都源于这一点。
3. 人写的设计、agent 生成的内容和工作记录没有清楚的边界。

后续需求：主 agent 要自动派生子 agent，并为它们配置 prompt、provider/model 和 tools。

- 阶段一：用户指定角色，主 agent 在网上检索选型依据和参考资料，再提出配置。
- 阶段二：用户只给出任务，主 agent 及其子 agent 自行完成全部配置。

另外，插件以本机插件形式运行，reload 后会立刻改变正在运行的 swarm。

## 决策

### D1：四层存储

| 层 | 内容 | 位置 | 是否进 git |
|---|---|---|---|
| 设计稿（Spec） | 人确认过的定义、角色 prompt、工具策略 | `.agents/swarms/<name>/`（Swarm 包） | 由用户决定，整个包一起进或一起不进 |
| 生成层（Generated） | 主 agent 提议并经批准的成员和 prompt，附带来源信息 | `.agents/paseo-agent-swarm/<swarmId>/generated/` | 否 |
| 工作记录（State） | `PROJECT_STATE.md`、`feed.jsonl` 等 | `.agents/paseo-agent-swarm/<swarmId>/` | 否 |
| 本机运行（Runtime） | 会话 ID、Profile 绑定 | `.agents/.runtime/paseo-agent-swarm/<swarmId>.json` | 否 |

生效配置按这个顺序叠加：设计稿 + 生成层 → 渲染后的 prompt → fingerprint。生成层只能新增或覆盖成员，不能修改设计稿里的文件。

### D2：Swarm 包

定义和它引用的 prompt 放在同一个目录里，路径一律相对于包目录：

```
.agents/swarms/<name>/
  swarm.yaml
  roles/<role>.md
  common/*.md        # 可选
```

- 包内引用不能越出包目录；跨包或包外的文件需要显式写 Project 相对路径，并给出提示。
- 导入、导出、改名、删除都以整个包为单位进行。
- 单文件定义（`.agents/swarms/*.yaml`、旧版 `.agents/teams/*`、`.agents/team.*`）继续读取，不做迁移。

### D3：身份与显示名分离

- 每个 swarm 有一个稳定的内部 `swarmId`，在首次 Apply 时生成。会话标签、工作记录和运行目录都按它关联。
- 名称和 Workspace 标题都可以修改，而且这些名称不再写进路径。
- 旧团队在 `swarmId` 缺失时，继续用现有 Team ID 作为身份。

### D4：派生只能经过“提议 → 审批 → 应用”

- 插件给 Orchestrator 注入工具，例如 `swarm_propose_members`。提议的内容是结构化数据：角色、prompt 正文、provider/model/mode/thinking、工具策略、派生理由和参考资料。
- 插件负责校验提议：schema 是否合法；provider/model 是否存在于本机已配置且可用的目录中（复用 `providerCatalogEntries`）；工具是否在允许清单内；层级和数量是否超限。
- 审批界面复用 Git 导入那套逐字段、逐文件对比和勾选的机制。批准后写入生成层，再走正常的 Apply 流程。
- 主 agent 不直接改写定义文件或 prompt 文件。

### D5：权限只降不升

- 每个角色都声明工具策略：允许的 Paseo/MCP 工具、权限模式、是否允许继续派生。
- 子 agent 的权限必须是父 agent 权限的子集。
- 插件拒绝任何权限高于父 agent 的提议。

### D6：凭证边界

- provider 及其访问密钥只能由用户在 Paseo 主机上配置。
- agent 可以上网检索的只有选型依据和参考资料，这些内容记入提议的理由字段。
- agent 不得获取、生成或写入任何密钥，配置里也不出现密钥。

### D7：分阶段的审批策略

- 阶段一：每条提议都要用户逐条批准。
- 阶段二：按策略自动批准。策略包括子 agent 数量上限、派生深度上限、provider 和工具白名单、token 或时长预算。超出策略的提议升级给用户。必须提供一键停止，审计记录以 feed 账本为准。
- 任务型子 agent 完成后自动归档；常驻成员保留。

### D8：Git 模板导入的定位

- Git 模板导入保留，定位为“人工挑选的起点和模板库”，不作为派生的主要途径。
- 导入以 Swarm 包为单位，并在定义里记录来源仓库和 commit。
- 审阅界面需要明确标出：导入的 prompt 会成为系统指令。
- 阶段二中，主 agent 只能从允许清单内的仓库或 tag 选择模板，不能导入任意 URL。

### D9：开发实例与生产实例分离

- 正在工作的 swarm 使用安装好的 tag 版本（`--ref vX.Y.Z`），只在发版时升级。
- 开发时的改动和 reload 只在独立的测试 Project 中进行，最好在独立的主机或 Paseo profile 上。
- 同一台主机上不能并行安装两个 ID：两者的会话标签和存储会重合，会话打开时的钩子会重复注入。

## 考虑过的方案

- **维持现状（定义和 prompt 分开存放，路径里写 Team ID）**：未采用。本次已经出现两起路径错位，而派生会让写路径的场景成倍增加。
- **让主 agent 直接写定义文件**：未采用。这样无法审批、无法回滚、无法区分人写和 agent 写的内容，权限也无法在写入前统一校验。
- **把生成内容直接合并进设计稿**：未采用。这会污染可共享的设计。现在的做法是生成层只在本机，需要时由用户“提升”进设计稿。
- **把 prompt 内嵌在 `swarm.yaml` 里**：未采用。长 prompt 不便于 diff 和审阅；正文放在 `.md` 里，评审更友好。

## 后果

- 需要实现 Swarm 包的读写、生成层叠加、`swarmId`、提议工具和审批界面，以及权限策略校验。
- 继续兼容现有单文件定义和旧 `team` 路径；不迁移现有团队。
- fingerprint 计入生成层，所以生成层变更也会让对应成员进入 pending，仍然需要逐个重置。
- 子 agent 增多后，会话数量、账本和 token 都会增长，需要通过预算和自动归档来约束。

## 推进顺序

1. 先完成 D9（开发/生产分离）。
2. Spike：实现 Swarm 包的读取（兼容旧布局），以及只读的 `swarm_propose_members`。提议只在界面里展示，不写入，用来验证主 agent 的提议质量。
3. 阶段一：审批后写入生成层并 Apply，加上 D5 的权限校验。
4. 阶段二：策略、预算、自动审批、自动归档和一键停止。

## 待定

- `swarmId` 的格式：短随机 ID 还是 slug 加后缀。
- 生成层的历史版本保留多少份。
- 提升生成内容进设计稿的交互方式。
