/**
 * The Python program that sandboxes one `host_run` call on Linux: it reads the plan
 * (`hostRunLandlock.ts`), sets `no_new_privs`, applies the Landlock rules and a seccomp filter,
 * then replaces itself with `bash -c <command>`. Run as `python3 -I -S -c LANDLOCK_BOOT <command>`
 * with the plan on the descriptor `BOUNDARY_SB_PLAN_FD` names, read to its end. Just before it
 * runs bash it writes `ready` to `BOUNDARY_SB_STATUS_FD` and closes it, so the runner can tell a
 * refusal from a command that printed the same text. With `BOUNDARY_SB_PROBE=1` it only checks
 * that Landlock and seccomp are there and prints `{"abi": N}`.
 *
 * Python because the local stack's setup already needs python3, and Landlock and seccomp need raw
 * syscalls, which Node can't make. Any failure exits with `LANDLOCK_UNAVAILABLE_EXIT` and a line
 * starting `LANDLOCK_UNAVAILABLE_MARK` before the command runs: the command never runs unlimited.
 *
 * What the seccomp filter adds to Landlock:
 * - `socket()` fails for every family but `AF_NETLINK`: no TCP, UDP or unix sockets (Docker,
 *   D-Bus, X11, Wayland). `io_uring_setup` fails too, since io_uring can open sockets.
 * - `truncate(path)` fails, and so does `ioctl(TIOCSTI)`. Below ABI 3, where Landlock doesn't
 *   cover truncation, so does an `open` or `openat` with `O_TRUNC` but no write access (which
 *   would empty a file through a read), and `openat2`, whose flags a filter can't see.
 * - Outside a change, `chmod`, `chown`, `utimensat` and the xattr calls fail; Landlock doesn't cover them.
 * - Below ABI 6, which scopes signals, `kill` works only on the own process group (pid 0) and the
 *   other signal calls fail, as do the ways to have the kernel signal a chosen process when a file
 *   is ready (`fcntl` `F_SETOWN`, `F_SETOWN_EX`, `F_SETSIG`; `ioctl` `FIOSETOWN`, `SIOCSPGRP`).
 * - x32 and 32-bit syscalls are refused, so the numbers above can't be got round.
 */

export const LANDLOCK_UNAVAILABLE_EXIT = 97;
export const LANDLOCK_UNAVAILABLE_MARK = 'boundary-sandbox: unavailable: ';

export const LANDLOCK_BOOT = `# Boundary's Linux sandbox for host_run: Landlock and seccomp, then bash -c <command>.
#
# The Landlock calls are adapted from Hob's Linux sandbox (app/src/main/python/landlock.ts in
# https://github.com/FrigadeHQ/hob), under this licence:
#
#   MIT License
#
#   Copyright (c) 2026 Frigade
#
#   Permission is hereby granted, free of charge, to any person obtaining a copy
#   of this software and associated documentation files (the "Software"), to deal
#   in the Software without restriction, including without limitation the rights
#   to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
#   copies of the Software, and to permit persons to whom the Software is
#   furnished to do so, subject to the following conditions:
#
#   The above copyright notice and this permission notice shall be included in all
#   copies or substantial portions of the Software.
#
#   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
#   IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
#   FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
#   AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
#   LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
#   OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
#   SOFTWARE.
import ctypes, json, os, platform, stat, struct, sys

MARK = ${JSON.stringify(LANDLOCK_UNAVAILABLE_MARK)}

def fail(why):
    try:
        sys.stderr.write(MARK + why + chr(10))
        sys.stderr.flush()
    finally:
        os._exit(${LANDLOCK_UNAVAILABLE_EXIT})

ARCHES = {
    'x86_64': {
        'audit': 0xC000003E, 'x32': True,
        'socket': 41, 'ioctl': 16, 'kill': 62, 'fcntl': 72, 'open': 2, 'openat': 257, 'openat2': 437,
        'deny': [425, 76, 200, 234, 129, 297, 424],
        'meta': [90, 91, 268, 452, 92, 93, 94, 260, 188, 189, 190, 197, 198, 199, 463, 466, 132, 235, 280, 261],
        'signals': [200, 234, 129, 297, 424],
    },
    'aarch64': {
        'audit': 0xC00000B7, 'x32': False,
        'socket': 198, 'ioctl': 29, 'kill': 129, 'fcntl': 25, 'open': None, 'openat': 56, 'openat2': 437,
        'deny': [425, 45, 130, 131, 138, 240, 424],
        'meta': [52, 53, 452, 55, 54, 5, 6, 7, 14, 15, 16, 463, 466, 88],
        'signals': [130, 131, 138, 240, 424],
    },
}
# io_uring_setup and truncate are first in 'deny'; the rest are the signal calls, dropped from
# it when Landlock scopes signals itself.

RIGHTS = {
    'execute': 1 << 0, 'write_file': 1 << 1, 'read_file': 1 << 2, 'read_dir': 1 << 3,
    'remove_dir': 1 << 4, 'remove_file': 1 << 5, 'make_char': 1 << 6, 'make_dir': 1 << 7,
    'make_reg': 1 << 8, 'make_sock': 1 << 9, 'make_fifo': 1 << 10, 'make_block': 1 << 11,
    'make_sym': 1 << 12, 'refer': 1 << 13, 'truncate': 1 << 14,
}
FILE_RIGHTS = RIGHTS['execute'] | RIGHTS['write_file'] | RIGHTS['read_file'] | RIGHTS['truncate']
SYS_CREATE, SYS_ADD, SYS_RESTRICT = 444, 445, 446
PR_GET_SECCOMP, PR_SET_SECCOMP, PR_SET_NO_NEW_PRIVS = 21, 22, 38

def handled_fs(abi):
    bits = (1 << 13) - 1
    if abi >= 2: bits |= RIGHTS['refer']
    if abi >= 3: bits |= RIGHTS['truncate']
    return bits

class Attr(ctypes.Structure):
    _fields_ = [('fs', ctypes.c_uint64), ('net', ctypes.c_uint64), ('scoped', ctypes.c_uint64)]

class Filter(ctypes.Structure):
    _fields_ = [('code', ctypes.c_uint16), ('jt', ctypes.c_uint8), ('jf', ctypes.c_uint8), ('k', ctypes.c_uint32)]

class Prog(ctypes.Structure):
    _fields_ = [('len', ctypes.c_uint16), ('filter', ctypes.POINTER(Filter))]

def libc():
    lib = ctypes.CDLL(None, use_errno=True)
    lib.syscall.restype = ctypes.c_long
    lib.prctl.restype = ctypes.c_int
    return lib

def landlock_abi(lib):
    abi = lib.syscall(ctypes.c_long(SYS_CREATE), None, ctypes.c_size_t(0), ctypes.c_uint32(1))
    if abi < 1:
        fail('Landlock is not available (Linux 5.13 or newer with Landlock turned on), errno %d' % ctypes.get_errno())
    return abi

def seccomp_filter(arch, change, abi):
    scoped_signals = abi >= 6
    # Linux's EPERM (1) and ENOSYS (38), whatever the platform this file is tested on says.
    ERR = 0x00050000 | 1
    NOSYS = 0x00050000 | 38
    ALLOW, KILL = 0x7FFF0000, 0x80000000
    LD, JEQ, JGE, RET, AND = 0x20, 0x15, 0x35, 0x06, 0x54
    prog = []
    def op(code, k, jt=0, jf=0):
        prog.append((code, jt, jf, k))
    def deny_args(nr, offset, values):
        # nr with the argument at offset equal to any of values: EPERM; otherwise allowed.
        n = len(values)
        op(JEQ, nr, 0, n + 3)
        op(LD, offset)
        for j, value in enumerate(values):
            op(JEQ, value, n - j, 0)
        op(RET, ALLOW)
        op(RET, ERR)
    def deny_read_trunc(nr, offset):
        # O_TRUNC (0x200) with O_ACCMODE (3) read-only: EPERM.
        op(JEQ, nr, 0, 5)
        op(LD, offset)
        op(AND, 0x200 | 3)
        op(JEQ, 0x200, 0, 1)
        op(RET, ERR)
        op(RET, ALLOW)
    op(LD, 4)
    op(JEQ, arch['audit'], 1, 0)
    op(RET, KILL)
    op(LD, 0)
    if arch['x32']:
        op(JGE, 0x40000000, 0, 1)
        op(RET, ERR)
    deny = [nr for nr in arch['deny'] if not (scoped_signals and nr in arch['signals'])]
    if not change:
        deny += arch['meta']
    for nr in deny:
        op(JEQ, nr, 0, 1)
        op(RET, ERR)
    if abi < 3:
        op(JEQ, arch['openat2'], 0, 1)
        op(RET, NOSYS)
    # socket(): only AF_NETLINK (16).
    op(JEQ, arch['socket'], 0, 4)
    op(LD, 16)
    op(JEQ, 16, 0, 1)
    op(RET, ALLOW)
    op(RET, ERR)
    # ioctl(): not TIOCSTI; below ABI 6 not FIOSETOWN or SIOCSPGRP either.
    deny_args(arch['ioctl'], 24, [0x5412] if scoped_signals else [0x5412, 0x8901, 0x8902])
    if abi < 3:
        if arch['open'] is not None:
            deny_read_trunc(arch['open'], 24)
        deny_read_trunc(arch['openat'], 32)
    if not scoped_signals:
        # fcntl(): not F_SETOWN (8), F_SETSIG (10) or F_SETOWN_EX (15).
        deny_args(arch['fcntl'], 24, [8, 10, 15])
        # kill(): only pid 0, the own process group.
        op(JEQ, arch['kill'], 0, 4)
        op(LD, 16)
        op(JEQ, 0, 0, 1)
        op(RET, ALLOW)
        op(RET, ERR)
    op(RET, ALLOW)
    return prog

def apply(lib, abi, plan, arch):
    size = 8 if abi < 4 else (16 if abi < 6 else 24)
    net = 3 if abi >= 4 else 0
    scoped = 3 if abi >= 6 else 0
    handled = handled_fs(abi)
    attr = Attr(handled, net, scoped)
    rs = lib.syscall(ctypes.c_long(SYS_CREATE), ctypes.byref(attr), ctypes.c_size_t(size), ctypes.c_uint32(0))
    if rs < 0:
        fail('could not create the Landlock ruleset, errno %d' % ctypes.get_errno())
    for rule in plan.get('rules', []):
        access = 0
        for name in rule['rights']:
            if name not in RIGHTS:
                fail('unknown right %s' % name)
            access |= RIGHTS[name]
        access &= handled
        # A path that went, or that this user can't reach, gets no rule: it stays denied. So does
        # one that is now a link: the plan names real paths, so a link there was put there since.
        try:
            fd = os.open(rule['path'], os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC)
        except OSError:
            continue
        try:
            mode = os.fstat(fd).st_mode
            if stat.S_ISLNK(mode):
                continue
            if not stat.S_ISDIR(mode):
                access &= FILE_RIGHTS
            if access == 0:
                continue
            # struct landlock_path_beneath_attr is packed: a u64 then an s32, 12 bytes.
            beneath = ctypes.create_string_buffer(struct.pack('=Qi', access, fd), 12)
            if lib.syscall(ctypes.c_long(SYS_ADD), ctypes.c_int(rs), ctypes.c_int(1), ctypes.byref(beneath), ctypes.c_uint32(0)) != 0:
                fail('could not add a rule for %s, errno %d' % (rule['path'], ctypes.get_errno()))
        finally:
            os.close(fd)
    if lib.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0:
        fail('could not set no_new_privs')
    if lib.syscall(ctypes.c_long(SYS_RESTRICT), ctypes.c_int(rs), ctypes.c_uint32(0)) != 0:
        fail('could not apply the Landlock ruleset, errno %d' % ctypes.get_errno())
    os.close(rs)
    prog = seccomp_filter(arch, bool(plan.get('change')), abi)
    filters = (Filter * len(prog))(*[Filter(code, jt, jf, k) for (code, jt, jf, k) in prog])
    fprog = Prog(len(prog), filters)
    if lib.prctl(PR_SET_SECCOMP, 2, ctypes.byref(fprog), 0, 0) != 0:
        fail('could not apply the seccomp filter, errno %d' % ctypes.get_errno())

def main():
    if platform.system() != 'Linux':
        fail('not Linux')
    arch = ARCHES.get(platform.machine())
    if not arch:
        fail('unsupported architecture %s' % platform.machine())
    lib = libc()
    abi = landlock_abi(lib)
    if lib.prctl(PR_GET_SECCOMP, 0, 0, 0, 0) < 0:
        fail('seccomp filters are not available')
    if os.environ.get('BOUNDARY_SB_PROBE') == '1':
        sys.stdout.write(json.dumps({'abi': abi}) + chr(10))
        sys.stdout.flush()
        os._exit(0)
    plan_fd = os.environ.pop('BOUNDARY_SB_PLAN_FD', None)
    status_fd = os.environ.pop('BOUNDARY_SB_STATUS_FD', None)
    if not plan_fd:
        fail('no plan')
    if not status_fd:
        fail('no status descriptor')
    try:
        with os.fdopen(int(plan_fd), 'r') as f:
            plan = json.load(f)
        status_fd = int(status_fd)
        os.fstat(status_fd)
    except (OSError, ValueError) as err:
        fail('could not read the plan: %s' % err)
    if not isinstance(plan, dict) or plan.get('version') != 1:
        fail('unknown plan version')
    if len(sys.argv) < 2:
        fail('no command')
    apply(lib, abi, plan, arch)
    for shell in ('/bin/bash', '/usr/bin/bash'):
        if os.path.exists(shell):
            os.write(status_fd, b'ready')
            os.close(status_fd)
            os.execve(shell, ['bash', '--noprofile', '--norc', '-c', sys.argv[1]], os.environ)
    fail('bash not found')

try:
    main()
except SystemExit:
    raise
except BaseException as err:
    fail('%s: %s' % (type(err).__name__, err))
`;
