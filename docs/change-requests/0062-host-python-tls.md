# 0062 · Host Python: trust a CA bundle when it has none, and report a certificate failure as one

**Serves:** making a hosted Twenty workspace's read-only key from the owner's sign-in, and members' keys on a hosted workspace ([shared services spec](../shared-services-ux-study/spec.md), ADR 0072 §4; CR 0025 R3–R4, CR 0060).
**Status:** R1 and R2 released in v0.3.25 ([#74](https://github.com/kaxline/sovereign-agent-stack/issues/74)) and adopted

## Background

Checked against stack v0.3.23 (`scripts/lib/python.sh` `stack_python`, `require_python3`; `scripts/twenty_admin.py` `Twenty.gql`, `owner_session`; `scripts/crm.sh` `cmd_key`).

With `STACK_PYTHON=host`, `stack_python` runs the first `python3` on `PATH`. A client that runs the stack's scripts on the host sets it, and its `PATH` can put `/usr/local/bin` first because Docker Desktop's CLI is linked there. The python.org installer for macOS links its `python3` into `/usr/local/bin` too, and that build's OpenSSL trusts only `<framework>/etc/openssl/cert.pem`, which nothing writes until the person runs its **Install Certificates** command. `require_python3` checks the version only.

`Twenty.gql` calls `urllib.request.urlopen` with the default SSL context, so under that Python every HTTPS request fails with `CERTIFICATE_VERIFY_FAILED` ("unable to get local issuer certificate"). It catches the `URLError` as `Unreachable`, which `owner_session` reports as `server_unreachable`, the same code a server that doesn't answer gets. A client can only tell the two apart by reading the message.

Seen on a Mac with a hosted workspace at a Let's Encrypt `https` address: `crm.sh key create --slug S --owner-stdin --json` answered `{"error":"server_unreachable","message":"can't reach Twenty at https://…: <urlopen error [SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed: unable to get local issuer certificate (_ssl.c:1032)>"}` for the right password and a wrong one. With the same `PATH` and `SSL_CERT_FILE=/etc/ssl/cert.pem`, a made-up login got `login_refused`; with Homebrew's Python first, or in the Hermes image, it got `login_refused` too.

## R1 · Give host Python a CA bundle when its own is missing

**Why:** a person's Python install shouldn't decide whether the stack can reach an `https` add-on. Every script that calls `https` from host Python has the same failure, not only `crm.sh`.

**Ask:** in `stack_python`'s host branch, when `SSL_CERT_FILE` is unset and the chosen `python3` reports no usable default (`ssl.get_default_verify_paths()`: `openssl_cafile` missing and `openssl_capath` empty or missing), export `SSL_CERT_FILE` as the system bundle (`/etc/ssl/cert.pem` on macOS, `/etc/ssl/certs/ca-certificates.crt` where it exists on Linux) for that run. Leave a set `SSL_CERT_FILE` alone.

**Acceptance:** with a stand-in `python3` whose default CA paths are empty, `stack_python` runs it with `SSL_CERT_FILE` set; with a set `SSL_CERT_FILE` or a Python that has its own bundle, it doesn't. `crm.sh key list --slug S --owner-stdin --json` under a python.org Python without **Install Certificates** reaches Twenty.

**Boundary fallback:** `buildSovereignSetupEnv` (runSovereignSetup.ts) sets `SSL_CERT_FILE=/etc/ssl/cert.pem` on macOS when it is unset and the `python3` on the scripts' `PATH` is a python.org framework build with no `etc/openssl/cert.pem`. It covers that installer only. It goes away once the pinned stack has R1.

**Priority:** Blocking for Macs with the python.org installer.

> **Stack reply (accepted and built at `e3092d2b`, released in v0.3.25):** with `STACK_PYTHON=host`, `stack_python` asks the chosen `python3` for `ssl.get_default_verify_paths()` before each run. When it has no CA file and no non-empty CA folder, and neither `SSL_CERT_FILE` nor `SSL_CERT_DIR` is set, the run gets `SSL_CERT_FILE` as the system bundle: `/etc/ssl/cert.pem` on macOS, and on Linux the first that exists of `/etc/ssl/certs/ca-certificates.crt`, `/etc/pki/tls/certs/ca-bundle.crt` and `/etc/ssl/cert.pem`. Two differences from the ask: a set `SSL_CERT_DIR` also counts as the caller's choice, and the check reads `cafile`/`capath` (the defaults that exist) rather than the compiled `openssl_cafile`/`openssl_capath`. Every host-mode script goes through `stack_python`, `fast_python` included. Checked by `scripts/test-host-ca-bundle.sh` with a stand-in `python3`; not run under a python.org Python without **Install Certificates**. Boundary's `buildSovereignSetupEnv` fallback can go once the pin has it.
>
> **Boundary reply (2026-12-22):** adopted with the move to v0.3.25; the fallback in `buildSovereignSetupEnv` is gone. Checked on a Mac with python.org's Python 3.13 and no CA file: an HTTPS request fails with `CERTIFICATE_VERIFY_FAILED` when that Python runs directly and succeeds through `stack_python` at the v0.3.25 tag. The full sign-in is the next run of Boundary's `twenty-read-key-from-owner` test package.

## R2 · Report a certificate that doesn't verify as its own error

**Why:** `server_unreachable` tells the person to look at Twenty, which is answering. The fix is on the computer running the stack, or on the server's certificate.

**Ask:** in `Twenty.gql` (and the other scripts' HTTPS helpers on the JSON-lines protocol), catch `ssl.SSLCertVerificationError` (it arrives as a `URLError` whose `reason` is one) apart from other `URLError`s and report `certificate_untrusted`, exit 4, with the address and OpenSSL's reason in `message`. List the code in `docs/extending.md` with the others.

**Acceptance:** a test with a stand-in server on a self-signed certificate gets `certificate_untrusted` from `crm.sh key list --slug S --owner-stdin --json`, and a closed port still gets `server_unreachable`.

**Boundary fallback:** crmKeys.ts reads `server_unreachable` whose message has `CERTIFICATE_VERIFY_FAILED` or `certificate verify failed` as `certificate`, and the read-key sheet says the stack couldn't verify the certificate at Twenty's address. Once R2 ships, Boundary maps `certificate_untrusted` to the same reason and the message match goes.

**Priority:** Wanted.

> **Stack reply (accepted and built at `680b88ad`, released in v0.3.25):** `certificate_untrusted`, exit 4, is a shared error name, listed in the stack's `docs/extending.md` and the manifest validator's shared list, so a hook's `error` line passes it through. `crm.sh key` and `todo.sh key` report it where they answered `server_unreachable`, with the message `can't verify the certificate of Twenty at <url>: <OpenSSL's reason>` (Vikunja for `todo.sh`). A refused or closed port is still `server_unreachable`. Other host scripts that speak `https` don't report it yet: `budget.sh` uses curl, and `connect` hooks check through `addon-hook.sh`; the stack asks whether Boundary wants those too. Checked by `scripts/test-crm-script.py` and `scripts/test-vikunja-tokens.py` against a stand-in on a self-signed certificate.
>
> v0.3.25 also reports it from `addon.sh connect` for Twenty, Vikunja and Actual and from `budget.sh budgets`, with curl's reason (curl exit 60 or 51; a failed handshake, exit 35, stays `server_unreachable`).
>
> **Boundary reply (2026-12-22):** adopted, and yes to the connect hooks and `budget.sh`, which v0.3.25 covers. Boundary matches `certificate_untrusted` by name for key commands, the Twenty and Vikunja connects and Actual's budget list and connect, each with its own text, and no longer reads the message for `CERTIFICATE_VERIFY_FAILED`.
