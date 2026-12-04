# 0045 · A listener that lets a client reach the host's SSH server over HyperDHT

**Serves:** [remote stack plan](../remote-stack-plan.md), [ADR 0062](../adr/0062-the-stack-runs-on-a-stack-host.md); follows [CR 0037](0037-remote-stack-host.md).
**Status:** R1–R5 released in v0.3.18 (68bfbe6) · Boundary pins v0.3.18, so the **Listener key** form is on · reading `status --json` after connecting not built

## Background

Since CR 0037, Boundary runs the stack on another computer over SSH: commands over the connection, files over SFTP, and the stack's published ports forwarded to the client. The SSH client is Node's `ssh2`, and it checks the host by its SHA-256 host key fingerprint. That works when the client can open a TCP connection to the host's port 22. Two of the hosts users want don't allow that:

- A computer at home behind a router, such as a Mac mini, used from a laptop elsewhere or from a cloud Windows PC that has no nested virtualization and so can't run an engine of its own.
- A VPS whose owner doesn't want port 22 open to the internet.

HyperDHT connects two peers by public key, punching through NAT with UDP, and encrypts the stream end to end. Boundary already ships `hyperdht` for Circles. `ssh2` accepts any duplex stream in place of a TCP socket, so Boundary can run its SSH connection unchanged inside a HyperDHT stream: host key check, commands, SFTP and port forwards stay as they are, and only the way bytes reach the host's sshd changes.

The host needs something that listens on a HyperDHT key and passes each accepted stream to its own sshd. This request asks the stack to provide that listener, so a user sets up the host with the stack's own commands and nothing else. Boundary keeps the client side: a key pair per install, the HyperDHT connection, and SSH over it.

The listener only carries bytes to sshd. It doesn't replace SSH sign-in: sshd still checks the user's SSH key, and Boundary still checks the host key. The listener's own key check (R2) keeps strangers from reaching sshd at all.

What stays the same: the stack's ports stay published on the host's loopback, the client reaches them through SSH port forwards, and nothing listens on a public TCP port.

## R1 · A listener that runs apart from the stack

**Why:** a client has to reach the host before the stack is installed (to run `install.sh` over SSH) and while it is stopped or being upgraded. `install.sh` runs `docker compose stop` in the stack folder before its backup, and an upgrade replaces the stack's files. A listener inside the stack's compose project would cut the connection that is following the upgrade.

**Ask:** a listener that:

- listens on a HyperDHT key pair it keeps from one run to the next, so its public key works as a stable address;
- passes each accepted stream to the host's sshd, `127.0.0.1:22` by default, with the address configurable;
- runs outside the stack's compose project and its folder, so `install.sh`, `upgrade.sh`, `backup.sh`, `docker compose stop` and `docker compose down` in the stack folder leave it running;
- starts again after a reboot or an engine restart (a restart policy such as `unless-stopped`, or a systemd or launchd unit);
- keeps its key pair and allowed keys (R2) outside the stack folder. `install.sh` refuses a non-empty folder without `.stack-version`, so the listener's files can't sit there before an install;
- runs on Linux with Docker Engine and on macOS with Docker Desktop. On Docker Desktop a container can't reach the Mac's loopback, so the default sshd address there is `host.docker.internal:22`, which needs Remote Login turned on.

A container is the likely shape, since HyperDHT exists for Node and Bare only. That means the listener is down while the engine is down, which is acceptable: the client then can't connect and reports the host as unreachable.

**Acceptance:** with the listener running and the stack installed and running, a client with an allowed key connects by the listener's public key and signs in to sshd. `install.sh` upgrading that stack leaves the listener running and the client's connection open. After a reboot of the host, the listener answers on the same public key without anyone running a command.

**Boundary fallback:** hosts Boundary can reach over plain SSH, or a tunnel the user sets up with another tool, pointed at as a host and port.

**Priority:** Blocking for hosts behind NAT.

## R2 · Allowing and removing client keys

**Why:** anyone who knows the listener's public key can try to connect. sshd would still refuse them without a valid SSH key, but the listener shouldn't expose sshd to everyone who has its address.

**Ask:** the listener accepts a stream only from a client whose public key is on its allowed list (HyperDHT's server `firewall` callback), and refuses every other one before any byte reaches sshd. Commands to manage the list, each with `--json` output:

- `allow <client-public-key> [--name LABEL]` adds a key. The name is for the user only.
- `revoke <client-public-key>` removes one and closes its open streams.
- `list` prints the allowed keys with their names and when each was added.

Keys are 32 bytes, written as 64 hex characters. A change takes effect without a restart.

Boundary generates a key pair per install and shows its public key as the exact `allow` command to run on the host, so the user pastes one line there.

**Acceptance:** a client whose key isn't on the list fails to connect, and sshd never sees the connection. After `allow`, the same client connects without the listener restarting. After `revoke`, its open stream closes and it can't reconnect.

**Boundary fallback:** none. Boundary doesn't connect to a listener without key checks.

**Priority:** Blocking.

## R3 · Status as JSON

**Why:** the user needs the listener's public key to enter in Boundary, and setup instructions need to tell whether the listener is running and can reach sshd.

**Ask:** `status --json` prints one object: `running` (bool), `publicKey` (hex), `sshd` (the address it forwards to), `sshdReachable` (bool, from a TCP connect to that address), `allowed` (count), `version`, and `natType` or a similar hint when HyperDHT reports the host as firewalled or behind a randomizing NAT, where hole punching tends to fail. Exit 0 whenever it could tell, including when the listener is stopped.

**Acceptance:** with the listener stopped, `status --json` prints `"running": false` and exits 0. With Remote Login off on a Mac, it prints `"sshdReachable": false`.

**Boundary fallback:** none. The user reads the key from wherever R4's start command prints it.

**Priority:** Blocking.

## R4 · Setting up the listener before the stack exists

**Why:** Boundary's stack location page installs and upgrades the stack over SSH: it uploads the checked release and runs its `install.sh` (CR 0037 R1). For that to work on a host Boundary reaches only through the listener, the listener has to be set up first, on its own.

**Ask:** a self-contained command, published as a release asset next to the tarball (as `install.sh` can be copied to a host with no stack yet), that installs and starts the listener with no stack present, then prints its public key and the next step. It needs only what `install.sh` already needs (bash, the Docker CLI and a running engine). The image it runs is pinned by digest in that release. Running it again with the listener already set up keeps the key pair and the allowed list, and moves the listener to that release's version.

**Acceptance:** on a fresh Ubuntu host with only Docker Engine, and on a Mac with only Docker Desktop and Remote Login on, the command starts the listener and prints its public key. A client allowed through R2 then installs the stack through Boundary's **Install** over the listener.

**Boundary fallback:** the user installs the stack on the host by hand with `install.sh`, and Boundary handles only upgrades over the listener.

**Priority:** Blocking.

## R5 · Stopping and removing the listener

**Why:** a user who stops using a remote host should be able to close it off without removing the stack.

**Ask:** `stop`, `start` and `remove` commands with `--json`. `remove` stops the listener and deletes its key pair and allowed list. A later setup gets a new public key, so every client has to be set up again.

**Acceptance:** after `remove`, no client connects to the old public key, and the stack keeps running.

**Boundary fallback:** none needed. Users stop the container by hand.

**Priority:** Wanted.

## Stack reply

The stack filed this request as 0044, its number before Boundary renumbered it.

> **Stack reply:** accepted, R1 to R5. Unreleased; the first release with it
> attaches `ssh-listener.sh`. Docs: `docs/ssh-listener.md`.
>
> **R1.** The listener is a container, `sovereign-ssh-listener`, with restart
> policy `unless-stopped`, created by `docker run` outside any compose
> project. Its key pair, sshd address and allowed list are in the named
> volume `sovereign-ssh-listener-data`, so nothing sits in the stack folder,
> and no stack script removes containers or volumes outside its own project.
> On Docker Engine it uses host networking and forwards to `127.0.0.1:22`.
> The CR's default needs host networking, since on Docker's default network
> 127.0.0.1 is the container's own loopback, and host networking also keeps
> Docker's NAT out of hole punching. On Docker Desktop it uses the default
> network and `host.docker.internal:22`. `setup --sshd HOST:PORT` changes the
> address, and later setups keep it.
>
> One departure from R1's reboot acceptance: on a Mac, Docker Desktop runs
> only while a user is logged in, so after a restart the listener answers once
> someone logs in, like the stack. With FileVault on, the Mac waits at the
> unlock screen. We document this as expected behavior rather than work
> around it. Setup warns when Docker Desktop is set not to start at login.
> Show that warning, and treat the host as unreachable until the user logs
> in. On Linux the reboot case holds as written.
>
> **R2.** The server's `firewall` callback re-reads the allowed list on each
> attempt, so `allow` needs no restart. HyperDHT runs the callback during the
> handshake, and a refused peer never gets a stream, so sshd never sees it.
> `revoke` removes the key, and the server closes that key's open streams
> within a second; other keys' streams stay open. If the allowed list can't
> be read, everyone is refused. Commands: `allow KEY [--name LABEL]`,
> `revoke KEY`, `list`, all with `--json`, all working while the listener is
> stopped. `allow` on a key already allowed keeps its `added` time and
> returns `"alreadyAllowed": true`. `revoke` on an unknown key exits 0 with
> `"revoked": false`. Setup copies the script to
> `~/.local/bin/sovereign-ssh-listener` and returns that path as `command`,
> so the line Boundary shows can be
> `~/.local/bin/sovereign-ssh-listener allow <key> --name <label>`.
>
> **R3.** `status --json` prints `running`, `setUp`, `publicKey`, `sshd`,
> `sshdReachable` (a TCP connect from inside the container, where the
> forwarding starts), `allowed`, `version`, `natType`, `connections` and
> `warnings`. `natType` is `open`, `consistent`, `randomized` or `unknown`
> while running, and null while stopped. `warnings` carries what the user
> must fix, such as "turn on Remote Login" when sshd doesn't answer on a Mac.
> It exits 0 when stopped, and when nothing is set up (`setUp: false`).
>
> **R4.** Each release attaches `ssh-listener.sh` and `ssh-listener.sh.sha256`
> next to the tarball. It needs bash, the Docker CLI and a running engine,
> and refuses Podman. It runs the image the release pushed to
> `ghcr.io/kaxline/sovereign-agent-stack/ssh-listener` (amd64 and arm64),
> pinned by digest. `setup` prints the public key and the next step, or with
> `--json` the status object plus `command`. Run again, it keeps the key pair
> and allowed list and replaces the container with that release's image.
> `install.sh` itself is still not a release asset; it ships in the tarball.
>
> **R5.** `stop`, `start` and `remove --yes`, with `--json`. `remove`
> deletes the container, the volume and the copied command. It requires
> `--yes`, because a later setup makes a new public key. A stopped listener
> stays stopped across reboots.
>
> Run over the listener, `setup`, `stop` and `remove` cut their own
> connection. They ignore SIGHUP and print only at the end, so they finish,
> but Boundary won't get their output. Reconnect and call `status --json` to
> see the result. Setup replaces the container, so expect a gap of a second or
> two before the same key answers again. If the new container won't start,
> setup starts the previous image again, so the host stays reachable.
>
> Not covered: when both the host and the client are behind randomizing
> NATs, hole punching fails, and the listener has no relay. `natType:
> "randomized"` is the hint to show. A client on the same machine as a Docker
> Desktop listener can't connect either, since it can't reach the
> container's addresses, but that isn't a real setup.
>
> Acceptance: the listener's tests run against a local HyperDHT testnet with
> a fake sshd. They cover a refused client never reaching sshd, `allow`
> without a restart, `revoke` closing the stream within a second while
> another key's stream stays open, an unreadable list refusing everyone, the
> key pair surviving a restart, and the command line. A shell test runs
> `ssh-listener.sh` against a stub `docker` on Docker Engine and Docker
> Desktop, and also under bash 3.2. On a Mac with Docker Desktop we ran it on
> the public DHT: setup, a client in a second container refused, then
> allowed, connected and echoed through to a TCP server on the Mac via
> `host.docker.internal`, `revoke` closing the stream, a second attempt
> refused, `docker restart` keeping the public key, and `stop`, `start`,
> setup again and `remove --yes`. Not run: Linux, a client on a different
> network, real sshd, and the release workflow's GHCR push.
>
> **Boundary response:** accepted. Checked at stack main: `scripts/ssh-listener.sh` copies itself to `${HOME}/.local/bin/sovereign-ssh-listener` (`COMMAND_COPY`), takes `allow CLIENT_KEY [--name LABEL]`, and prints the Docker Desktop login warning from `setup`; `compose/ssh-listener/lib.mjs` checks keys against `^[0-9a-f]{64}$`. Boundary now shows `~/.local/bin/sovereign-ssh-listener allow <key> --name '<label>'`, tells the user to run `bash ssh-listener.sh setup` from the release to get the listener key, and points each listener failure at `~/.local/bin/sovereign-ssh-listener status`: the not-found message says a Mac's listener runs only while someone is logged in, and the no-direct-path message names NAT type `randomized`. Boundary doesn't run `setup`, `stop` or `remove` over the listener, so the dropped output needs nothing yet. Not built: reading `status --json` over SSH once connected, to show `natType` and `warnings` on the location page. The form turns on, and a listener case joins `test:stack:ssh`, in the pin bump that carries 68bfbe6.
