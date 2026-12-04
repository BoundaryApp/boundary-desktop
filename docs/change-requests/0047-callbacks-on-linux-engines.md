# 0047 · Containers reach a client's SSH forwards on the host's loopback, on Linux engines

**Serves:** [remote stack plan](../remote-stack-plan.md), phase 6; follows [CR 0037](0037-remote-stack-host.md) and [CR 0045](0045-hyper-listener.md).
**Status:** Open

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
