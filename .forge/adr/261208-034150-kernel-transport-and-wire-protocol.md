---
author: Shaun-Z
status: accepted
decided: 2026-12-08 04:30
---
# 通信 kernel：传输层与线协议

依据：P0-3 §2、§3；P0-7 的实测结果（`kernel/spikes/p0-7-ipc/README.md`）；威胁模型中的 ATK-009、ATK-011、ATK-013 和 ATK-017。

## 决定

### 1. 传输接口

核心只接触已认证的对端 `AuthenticatedPeer`，从不直接操作 socket。分层如下：

```
Transport (listen/dial) → Connection + PeerInfo → Framing（有长度上限）→ Handshake（hello / 版本 / 认证）→ AuthenticatedPeer → Router / Core
```

本地传输和以后的网络传输只在两点上不同：如何填写 `PeerInfo`，以及握手时必须出示哪些证明。

### 2. 第一阶段：本地 IPC

- **实例按 kernel home 区分**（见 ADR 261208-034152）。开发守护进程和生产守护进程各用各的 kernel home，互不影响。
- **Unix（Linux / macOS）：** Unix domain socket 放在运行目录里。Linux 优先用 `$XDG_RUNTIME_DIR`，未设置时退回 kernel home 下 0700 的 `run/` 目录；macOS 用用户自己的 `$TMPDIR`。socket 文件名里带 kernel home 的哈希，保证路径不超过 103 字节（macOS 的 `sun_path` 是 104 字节，含结尾的 NUL；文字修订于 2026-12-08，人类已于 2026-12-09 确认，细则见 SPEC §12.1）。目录权限 0700，socket 权限 0600。启动时检查目录的属主和权限，被其他组或其他用户可写时拒绝启动。用对端 uid 做“同一用户”这一硬性检查；PID 只写进审计记录。
- **Windows：** named pipe 设置 `FIRST_PIPE_INSTANCE` 和 `REJECT_REMOTE_CLIENTS`，DACL 只授权当前用户的 SID。需要 FFI 的代码全部放在唯一一个平台 crate 里。
- **发现文件：** 仅属主可读写（Unix 上是 0600，Windows 上是只授权属主的 ACL），内容包括：
  - 协议版本列表；
  - endpoint；
  - kernel 实例 ID；
  - PID；
  - 一个“kernel 自证”用的秘密。
- **握手顺序：先证明 kernel，再交出 token**（P0-4r C5，integration-dev 第 6 条）：
  1. 客户端 → `hello{versions, capabilities, role, client_nonce}`，不带任何秘密。
  2. kernel → `{chosen_version, kernel_instance_id, server_nonce, proof}`，其中 `proof = HMAC(discovery_secret, 双方 nonce、chosen_version、instance_id、协商出的能力)`。把版本也算进 proof，可以防止降级攻击。
  3. 客户端验证 proof 通过后，才发送 `auth{token}`。proof 不对、版本不匹配或发现文件已过期时，客户端不发送任何凭据，直接断开。
- **认证前的限制：** 认证完成前，帧上限约 16 KiB；握手必须在几秒内完成；同时处于未认证状态的连接数有上限。长度为 0 的帧是协议错误（ATK-009）。

P0-7 已在开发守护进程上验证：插件 server worker 可以使用 `node:net` 的 Unix socket 和 `node:crypto`，也能读取 0600 的发现文件。Windows named pipe 和 macOS 尚未验证，由 CI 和第一阶段的测试补上证据。

### 3. 以后的网络传输（只预留，不实现）

- 只在 kernel 与 kernel 之间使用。TypeScript 客户端永远只通过本地 IPC 连接本机的 kernel。
- 节点身份就是 Ed25519 节点密钥（见 ADR 261208-034149）。
- 加密方案在 Noise、使用固定公钥的 mTLS 和 QUIC 之间，到多设备阶段排期时再选。
- 中继服务需要人类批准。

### 4. 分帧与编码

- 每帧前面是 4 字节大端长度。默认上限 1 MiB，握手时可以协商降低。读取长度后，如果超限，在分配内存之前就拒绝。
- 帧内容是 UTF-8 编码的 I-JSON（RFC 7493）：拒绝重复键，拒绝孤立代理项，限制嵌套深度和字符串长度。
- 信封结构仿照 JSON-RPC 2.0：请求用 `id`、`method`、`params`，响应用 `result` 或 `error`，事件以通知形式发送。错误码表放在规范里。
- 长度限制按解码后的 UTF-8 字节计算，不按 JSON 转义后的长度。例如 65,536 个控制字符转义后约有 384 KiB。现有 `team_send_message` 的 body 上限是 65,536 个 JS 码元，规范里写明两者如何换算，相关一致性向量覆盖这些边界。
- 严格的 I-JSON 检查（拒绝重复键、孤立代理项）由 kernel 在接收端负责，因为 kernel 是信任边界。TypeScript 客户端只检查大小、版本、schema，以及自己发出的编码是否正确，不需要自己写 JSON 解析器。

### 5. Schema、版本与一致性向量

- 唯一的事实来源是 `kernel/protocol/`：
  - `SPEC.md`：带版本号的规范正文；
  - `schema/`：JSON Schema 2020-12；
  - `vectors/`：一致性向量。每条向量标明 `applies_to: kernel | client | both`，`cargo test` 和 vitest 各自运行适用于自己的那部分。
- 版本号是 `MAJOR.MINOR`，当前草案是 `0.1`。`hello` 消息携带客户端支持的版本列表，服务端选出共同支持的最高版本。没有共同版本时返回错误，并列出服务端支持的版本（做法同 MCP）。
- 不做静默降级。在权威模式下，kernel 不可达或版本不兼容时，插件不得退回 Paseo 原生路径（ATK-013）。
- 信封里不允许出现秘密字段。认证只在握手阶段进行。

## 未采用的方案

- **loopback TCP 或 HTTP：** 拿不到对端凭据，本机其他用户也能连接；Paseo 的 HTTP MCP 正是现在问题的来源。
- **CBOR、Protobuf、Cap'n Proto：** TypeScript 端没有不需要原生构建的成熟实现；对一致性向量的可读性也不如 JSON（P0-3 §3）。
- **LSP 的 `Content-Length` 文本头：** 解析更复杂，好处只在于便于人类调试。
- **gRPC：** 依赖 HTTP/2 和代码生成，不适合本地单用户场景。
