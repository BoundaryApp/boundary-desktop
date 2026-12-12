# 0047 · Containers reach a client's SSH forwards on the host's loopback, on Linux engines

**Serves:** [remote stack plan](../remote-stack-plan.md), phase 6; follows [CR 0037](0037-remote-stack-host.md) and [CR 0045](0045-hyper-listener.md).
**Status:** R2 released in v0.3.20 and wired · R1 open

## Background

A client that runs the stack on another computer reaches it over one SSH connection (CR 0037). In phase 6 of the remote stack plan the client also asks sshd for reverse forwards (`tcpip-forward`, as `ssh -R` does) so the stack's containers can call listeners on the client: Boundary's inference router, its host bridge and browser relay, and Circles service listeners. Each listener checks a bearer token and the `Host` header.

sshd binds a reverse forward on the host's loopback unless `GatewayPorts` says otherwise, and Boundary keeps that default: it never asks for a wider bind, and it can't edit `sshd_config`. Containers then have to reach the host's `127.0.0.1:PORT` as `host.docker.internal:PORT`, the name the stack already maps with `extra_hosts: host.docker.internal:host-gateway` on `llm-proxy`, `hermes`, `opencode-mcp`, the email services and `bitwarden-broker` (checked at v0.3.18).

Where that works today:

- **Podman machine on macOS.** gvproxy carries `host-gateway` to the Mac's loopback. Boundary's own install depends on this: its host bridge listens on `127.0.0.1`.
- **Docker Desktop on macOS.** Checked 24 Nov 2026: from `hermes`, `host.docker.internal:PORT` reached a listener bound only to the Mac's `127.0.0.1` (HTTP 200). Boundary still checks it on each connect (below).

Where it doesn't:

- **Docker Engine on Linux.** `host-gateway` is the `docker0` bridge address (or the daemon's `host-gateway-ip`). A listener bound to `127.0.0.1` isn't reachable on that address. `docs/ssh-listener.md` describes the same limit for the listener, which uses host networking to reach `127.0.0.1:22`.
- **Rootless Podman on Linux.** Depends on the network mode (pasta, slirp4netns) and its loopback mapping options. Boundary hasn't checked it.

How Boundary finds out: after it binds a forward, it runs `docker compose exec -T hermes python3 -c …` to connect to `host.docker.internal:PORT` and exchange a random nonce with a probe listener on the client. When the nonce doesn't arrive, the client reports that the stack's containers can't reach this computer and leaves those features off.

## R1 · A way for containers to reach the host's loopback ports a client names

**Why:** on Docker Engine and rootless Podman the client's forwards are invisible to the stack's containers, so a stack on a Linux server gets no host bridge, no inference router and no model served on the client.

**Ask:** a stack command, with `--json` output, that makes a set of host loopback ports reachable from the stack's containers at `host.docker.internal:PORT` (same port number) on engines where `host-gateway` doesn't already reach the loopback:

- `callbacks.sh open PORT…` makes each port reachable and prints, per port, whether a relay was needed. On an engine where `host.docker.internal` already reaches the loopback it changes nothing and says so.
- `callbacks.sh close PORT…` and `callbacks.sh list` undo and report.
- The relay listens only on the address `host-gateway` resolves to inside the stack's networks, never on `0.0.0.0` or an address other machines on the LAN can reach.
- The ports belong to the client that opened them: `STACK_CLIENT` names it, as for `env.sh` (CR 0037 R4), and `list` shows it.

How the stack builds it is the stack's call. One way is a small forwarder service with `network_mode: host` that binds the gateway address, as the listener already runs on Docker Engine.

**Acceptance:** on Ubuntu with Docker Engine, with a listener on the host's `127.0.0.1:41234` (standing in for an sshd reverse forward), `callbacks.sh open 41234` makes `docker compose exec -T hermes python3 -c "import socket; socket.create_connection(('host.docker.internal', 41234), 3)"` succeed, and a host on the same LAN can't connect to `41234` on any of the server's addresses. After `close 41234` the connection from `hermes` fails.

**Boundary fallback:** on a host where the probe fails, `hostCallbacks` stays off, and the inference settings and Computer access say why. A user who controls the host can set `GatewayPorts clientspecified` in `sshd_config`; Boundary doesn't offer that path in the app, since a wrong bind address would put the forwards on the LAN.

**Priority:** Wanted. A stack on a Linux server is the main case after a Mac.

## R2 · Say which engine the stack runs on

**Why:** when the probe fails, the message should say what to do on that engine.

**Ask:** `status.sh --json` adds `engine_kind`: `docker-desktop`, `docker-engine`, `podman-machine`, `podman-rootful`, `podman-rootless` or `unknown`, beside `host.os` and `host.arch` (checked in `scripts/lib/stack_status.awk` at v0.3.18).

**Acceptance:** `status.sh --json` on a Mac with Docker Desktop prints `"engine_kind": "docker-desktop"`, and on Ubuntu with Docker Engine `"engine_kind": "docker-engine"`.

**Priority:** Later. The probe decides reachability without it.

> **Stack reply:** R2 accepted and released in v0.3.20. R1 is still open.
>
> `scripts/status.sh --json` now has `host.engine_kind`, inside `host` next to
> `os` and `arch`:
>
> ```json
> "host": {"os": "darwin", "arch": "arm64", "engine_kind": "docker-desktop"}
> ```
>
> The values are `docker-desktop`, `docker-engine`, `podman-machine`,
> `podman-rootful`, `podman-rootless` and `unknown`. All three JSON builders
> (the Hermes image, host `python3` and the awk fallback) print it. When
> `engine` is false, `engine_kind` is `unknown` and the engine isn't asked.
>
> How each value is decided (`scripts/lib/engine.sh`):
>
> - Podman counts when `docker --version` names Podman (the podman-docker
>   shim), or when the Docker CLI's server lists a "Podman Engine"
>   component. Then `podman info` decides. A remote service
>   (`host.serviceIsRemote`, Podman 4 and later), or any Podman on macOS, is
>   `podman-machine`. Otherwise `host.security.rootless` picks
>   `podman-rootless` or `podman-rootful`.
> - Docker CLI on a Podman socket with no `podman` command on Linux is
>   `unknown`, since nothing else says whether that service is rootless.
> - A Linux client on a remote Podman connection (not a machine) also reports
>   `podman-machine`.
> - Otherwise, `docker info`'s OperatingSystem containing "Docker Desktop" is
>   `docker-desktop`, and any other Docker server is `docker-engine`.
>   Rootless Docker Engine reports `docker-engine`.
> - An engine that doesn't answer, or Podman whose `podman info` fails, is
>   `unknown`.
>
> Checked: on a Mac with Docker Desktop, `status.sh --json` prints
> `"engine_kind": "docker-desktop"` through both the image and host-python
> paths. The Linux values and every Podman value were checked only against
> stubbed `docker`, `podman` and `uname` in `scripts/test-status-sh.sh`. We
> haven't run it on Ubuntu with Docker Engine or on any Podman host, so your
> second acceptance check (`docker-engine` on Ubuntu) is still open.
>
> Ships in the next stack release.

**Boundary:** from the v0.3.20 pin, the callback probe reads `host.engine_kind` from the host's last `status.sh --json` (a stack without the field reads as `unknown`) and, when containers can't reach this computer, says what to do on that engine. Docker Desktop and a Podman machine are told to restart the engine and reconnect; Docker Engine, rootful Podman and rootless Podman are told the stack has no way around the loopback limit yet, which R1 would change. The message appears in the debug log and the remote stack test package until the probe's result shows in the app (remote stack plan, phase 6c). Your second acceptance check, `docker-engine` on Ubuntu, is still unchecked on our side too.
