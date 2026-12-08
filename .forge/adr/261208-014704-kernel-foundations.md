---
author: Shaun-Z
status: accepted
decided: 2026-12-08 01:47
---
# 通信 kernel 的基础约定：位置、分支、工具链、存储引擎、许可证和 CI

本文记录 Swarm 通信 kernel 项目开工前由人类拍板的基础约定。kernel 的身份、授权、传输、协议、投递等设计各自另立 ADR。依据见 `kernel/docs/tech-survey.md`（P0-3）。

**人类决定（2026-12-08）：** 下表每一项都选了推荐方案。

| # | 问题 | 决定 | 未采用的方案 |
|---|------|------|--------------|
| 1 | kernel 放在哪里 | `kernel/` 下的独立 Cargo workspace：crate 在 `kernel/crates/`，协议规范和一致性向量在 `kernel/protocol/`。kernel 的工具链、命令和规则写在 `kernel/AGENTS.md` | 根目录 Cargo workspace（违反"根目录只放两个入口"）；独立仓库（协议规范和向量要跨仓库同步） |
| 2 | 在哪个分支开发 | 本地分支 `com-kernel`，从 `main` 的 `ce1ad77` 创建。不推送，除非人类要求 | 直接在 `main` 上开发 |
| 3 | Rust 工具链 | 用 rustup 装在用户目录，带 rustfmt、clippy 和用于 `cargo check` 的交叉 rust-std target。版本固定为批准当天最新的 stable，写在 `kernel/rust-toolchain.toml`；MSRV 等于这个版本；edition 2024；提交 `Cargo.lock`。在本机最多并行 2 个编译任务，不改 swap | 发行版自带的 rustc 1.63（太旧） |
| 4 | 消息日志和发件箱的存储 | SQLite（`rusqlite`，bundled），接受 kernel 编译时编译 C 代码；插件安装不受影响。只通过 `LedgerStore`/`OutboxStore` 接口访问 | `redb`（纯 Rust）：留作备选 |
| 5 | 许可证 | 整个仓库（插件和 kernel）用 MIT。`LICENSE` 保留上游 `gyuha/paseo-agent-team` 的版权声明。依赖的许可证只接受 MIT、Apache-2.0、BSD、ISC、Zlib、Unicode-3.0 和 public domain，其他许可证逐个申请 | MIT OR Apache-2.0 双许可；暂不决定 |
| 6 | CI | 允许提出一个只覆盖 `kernel/` 的 GitHub Actions workflow，在 `com-kernel` 分支上作为方案提交。启用前由人类审阅 | 人类在自己的机器上运行检查；只声明支持 aarch64 Linux |

## 后果

- 本机的内核页大小是 16 KiB（`getconf PAGESIZE` → 16384），官方 aarch64 rustc 能否在上面运行尚未验证。安装后的第一项检查就是 `rustc -V`。如果失败，由人类在"换 4 KiB 页的内核（需要重启主机）"和"换一台机器编译"之间选择。
- 本机只能对 `aarch64-unknown-linux-gnu` 给出"已测试"级别的证据。其他平台要么由 CI 提供证据，要么标记为"未验证"。
- 交叉 `cargo check` 包含 bundled SQLite 时需要 C 交叉编译器。没有的平台由 CI 检查。
- 下列问题推迟到相关阶段再定：首个发布版本声明支持哪些平台、二进制的分发方式（第一阶段由用户自行安装）、代码签名，以及多设备场景下是否允许使用中继服务。
