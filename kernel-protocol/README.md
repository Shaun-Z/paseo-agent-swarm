# Pinned kernel protocol

`protocol/` is a byte-identical copy of `protocol/` in the swarm communication kernel's repository, [`swarm-kernel`](https://github.com/Shaun-Z/swarm-kernel): the JSON schemas, the conformance vectors, `SPEC.md` and `stage-flow.md`. The plugin's tests read it, and `server/kernel-client/wire-v03.ts` is generated from its schemas. The plugin does not read it at runtime, and nothing here runs when the plugin is installed.

Do not edit `protocol/` here. Change the protocol in `swarm-kernel` and copy it with `sync`.

`lock.json` records the copy's source:

| Field | Meaning |
|---|---|
| `repository`, `commit` | The kernel commit that the copy was taken from. |
| `tree` | The Git tree ID of the copy. It equals `git rev-parse <commit>:protocol` in the kernel repository exactly when both hold the same bytes. |
| `sha256`, `files` | A SHA-256 over every file's path and content, and the number of files. |
| `dirty` | Only present when the copy was taken from uncommitted kernel files with `--allow-dirty`. Such a lock cannot be pushed. |

`tests/kernel-protocol.test.ts` fails when the copy and the lock differ.

## Working on the plugin and the kernel together

Check out `swarm-kernel` beside this repository (`../swarm-kernel`), or set `SWARM_KERNEL_SRC` to its path. The commands below need Node 22.18 or newer, which runs TypeScript files directly.

| Command | What it does |
|---|---|
| `SWARM_KERNEL_SRC=../swarm-kernel npm test` | The tests read the protocol of the kernel checkout instead of the copy, so a protocol change can be tried before it is copied. The lock test still checks the copy. |
| `node scripts/kernel.ts test [<vitest arguments>]` | The same, plus `SWARM_KERNEL_BIN` set to the checkout's `target/release/swarm-kernel` (build it first with `cargo build --release` there), so the end-to-end tests that need a kernel run too. An explicitly set `SWARM_KERNEL_BIN` wins. |
| `node scripts/kernel.ts sync` | Copies `protocol/` from the kernel checkout's committed files and updates `lock.json`. It refuses uncommitted protocol files; `--allow-dirty` copies them for a local try and marks the lock. Afterwards regenerate the wire types with `node tests/kernel-client/generate-wire-v03.ts --write` if a schema changed. |
| `node scripts/kernel.ts check` | Compares the copy with `lock.json`. |
| `node scripts/kernel.ts push-both` | Pushes the kernel checkout's current branch, then this repository's current branch. It refuses the plugin push while the locked kernel commit is on no branch or tag of the kernel's remote, so the plugin never names a kernel commit that others cannot fetch. The two pushes are not atomic. `--remote` and `--kernel-remote` name the remotes (default `origin`); `--dry-run` changes nothing. |

A change to both usually goes like this:

1. Change the protocol and the kernel in `swarm-kernel`, and the plugin here. Test with `node scripts/kernel.ts test`.
2. Commit in `swarm-kernel`.
3. Run `node scripts/kernel.ts sync`, regenerate the wire types if needed, test again and commit here.
4. Run `node scripts/kernel.ts push-both`.
