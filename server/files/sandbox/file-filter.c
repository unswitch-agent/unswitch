// The worker preloads this module before Node initializes its event loop.
#define _GNU_SOURCE
#include <node_api.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/sched.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <unistd.h>

#if defined(__x86_64__) && !defined(__ILP32__)
#define NATIVE_ARCH AUDIT_ARCH_X86_64
#elif defined(__aarch64__) && !defined(__AARCH64EB__)
#define NATIVE_ARCH AUDIT_ARCH_AARCH64
#else
#error Unsupported file sandbox architecture
#endif

#ifndef SYS_clone3
#define SYS_clone3 435
#endif

// Linux 6.5 added fchmodat2 with this number on both supported architectures.
#ifndef SYS_fchmodat2
#define SYS_fchmodat2 452
#endif

#define LOAD(field) BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, field))
#define DENIED BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM)
#define BLOCK(n) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_##n, 0, 1), DENIED
// Only inspect mode when the caller is creating a file. The argument may otherwise be garbage.
#define CHECK_OPEN(n, flags, mode) \
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_##n, 0, 5), \
    LOAD(args[flags]), BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, O_CREAT | (O_TMPFILE & ~O_DIRECTORY), 0, 3), \
    LOAD(args[mode]), BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, 07111, 0, 1), DENIED, LOAD(nr)

// libuv can open an epoll control ring before it loads JS. Denying enter
// on an already active ring aborts the worker. Force the syscall fallback
// at startup, then install the full thread-synchronized filter before IPC.
__attribute__((constructor)) static void disable_rings(void) {
    struct sock_filter filter[] = {
        LOAD(nr), BLOCK(io_uring_setup),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    };
    struct sock_fprog program = { .len = sizeof(filter) / sizeof(filter[0]), .filter = filter };
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 ||
        syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, 0, &program) != 0) _exit(126);
}

NAPI_MODULE_INIT() {
    struct sock_filter filter[] = {
        LOAD(arch), BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, NATIVE_ARCH, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
        LOAD(nr),
#ifdef __x86_64__
        // Reject x32, which shares AUDIT_ARCH_X86_64.
        BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, 0x40000000, 0, 1), DENIED,
        BLOCK(fork), BLOCK(vfork), BLOCK(chmod), BLOCK(creat), CHECK_OPEN(open, 1, 2),
#endif
        // clone3 hides its flags behind a pointer. Ask libc to use clone for threads.
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_clone3, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | ENOSYS),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_clone, 0, 3),
        LOAD(args[0]), BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, CLONE_THREAD, 1, 0), DENIED,
        LOAD(nr),
        BLOCK(execve), BLOCK(execveat), BLOCK(fchmod), BLOCK(fchmodat), BLOCK(fchmodat2),
        BLOCK(io_uring_setup), BLOCK(io_uring_enter), BLOCK(io_uring_register),
        // openat2 hides the mode in a pointer inaccessible to classic BPF.
        BLOCK(openat2), CHECK_OPEN(openat, 2, 3),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    };
    struct sock_fprog program = { .len = sizeof(filter) / sizeof(filter[0]), .filter = filter };
    // TSYNC also covers existing V8 and libuv threads. A positive return is a failed thread ID.
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 ||
        syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, SECCOMP_FILTER_FLAG_TSYNC, &program) != 0) {
        napi_throw_error(env, NULL, "Cannot install the Linux file worker syscall filter.");
        return NULL;
    }
    return exports;
}
