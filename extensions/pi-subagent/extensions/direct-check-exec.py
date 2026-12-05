"""Keep acceptance commands in the group owned by the verification witness."""
import ctypes
import errno
import os
import sys


def confine_group():
    if sys.platform == 'darwin':
        # Darwin spawn attributes can select a new session or process group.
        # Ordinary fork/exec children inherit this policy and the current group.
        sandbox = ctypes.CDLL('/usr/lib/libsandbox.1.dylib')
        error = ctypes.c_char_p()
        profile = b'(version 1)(allow default)(deny syscall-unix (syscall-number SYS_setsid SYS_setpgid SYS_posix_spawn))'
        if sandbox.sandbox_init(profile, 0, ctypes.byref(error)) != 0:
            raise RuntimeError(error.value or 'cannot install the macOS process policy')
        return

    if sys.platform != 'linux':
        raise RuntimeError('unsupported acceptance check platform')
    # libseccomp selects the syscall numbers for the native architecture.
    seccomp = ctypes.CDLL('libseccomp.so.2')
    allow = 0x7fff0000  # SCMP_ACT_ALLOW
    deny = 0x00050000  # SCMP_ACT_ERRNO
    seccomp.seccomp_init.restype = ctypes.c_void_p
    context = ctypes.c_void_p(seccomp.seccomp_init(allow))
    if not context:
        raise RuntimeError('cannot create the Linux process policy')
    try:
        # clone3 takes an indirect flags pointer. ENOSYS selects the normal
        # clone fallback, where seccomp can inspect namespace flags directly.
        class Comparison(ctypes.Structure):
            _fields_ = [('arg', ctypes.c_uint), ('op', ctypes.c_uint),
                        ('mask', ctypes.c_uint64), ('value', ctypes.c_uint64)]

        for name in ('setsid', 'setpgid', 'unshare', 'setns', 'clone3', 'clone'):
            number = seccomp.seccomp_syscall_resolve_name(name.encode())
            if number == -1:
                raise RuntimeError('cannot identify syscall ' + name)
            # Linux s390 uses its second clone argument for the flags.
            flags = Comparison(1 if os.uname().machine in ('s390', 's390x') else 0,
                               7, 0x20000000, 0x20000000)  # MASKED_EQ CLONE_NEWPID
            action = deny | (errno.ENOSYS if name == 'clone3' else errno.EPERM)
            rc = seccomp.seccomp_rule_add_array(context, action, number, int(name == 'clone'),
                                                ctypes.byref(flags) if name == 'clone' else None)
            if rc != 0:
                raise RuntimeError('cannot restrict syscall ' + name)
        if seccomp.seccomp_load(context) != 0:
            raise RuntimeError('cannot install the Linux process policy')
    finally:
        seccomp.seccomp_release(context)


def reap_witness(command):
    # A container's PID 1 may never reap orphans. Adopt them above the witness
    # so its kernel group-existence check can observe the final process exit.
    if ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
        raise RuntimeError('cannot adopt verification descendants')
    witness = os.fork()
    if witness == 0:
        os.execv(command[0], command)
    os.close(3)  # Only the witness owns the lease and the Node control channel.
    os.close(int(os.environ['NODE_CHANNEL_FD']))
    status = 1
    while True:
        try:
            pid, raw_status = os.wait()
        except ChildProcessError:
            return status
        if pid == witness:
            status = os.WEXITSTATUS(raw_status) if os.WIFEXITED(raw_status) else 128 + os.WTERMSIG(raw_status)


if sys.argv[1] == 'reap':
    sys.exit(reap_witness(sys.argv[2:]))

try:
    # The supervisor distinguishes launcher errors from a check's nonzero exit.
    os.set_inheritable(3, False)
    confine_group()
    try:
        os.setpgid(0, os.getpgrp())
    except PermissionError:
        pass
    else:
        raise RuntimeError('kernel process-group restriction was not enforced')
    os.write(3, b'ready\n')
    os.execvp(sys.argv[2], sys.argv[2:])
except Exception as error:
    os.write(3, ('error: ' + str(error)[:512]).encode('utf-8', errors='replace'))
    sys.exit(1)
