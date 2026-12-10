"""Start an untrusted worker as a distinct unprivileged user in the guest."""
import ctypes
import os
import resource
import sys

pi = sys.argv[1:] == ["pi"]
stdio = len(sys.argv) >= 3 and sys.argv[1] == "stdio"
if not pi and not stdio and (len(sys.argv) != 3 or sys.argv[1] != "code"):
    sys.exit(64)
uid = 1001 if pi else 1000
home = "/agent" if pi else "/work"
os.chown(home, uid, uid)
os.chmod(home, 0o700)
for limit, value in [(resource.RLIMIT_NPROC, 64), (resource.RLIMIT_NOFILE, 256),
                     (resource.RLIMIT_FSIZE, 128 << 20), (resource.RLIMIT_CORE, 0)]:
    resource.setrlimit(limit, (value, value))
libc = ctypes.CDLL(None, use_errno=True)
for cap in range(64):
    if libc.prctl(23, cap, 0, 0, 0) < 0:
        break
    if libc.prctl(24, cap, 0, 0, 0) < 0:
        sys.exit(78)
os.setgroups([])
os.setresgid(uid, uid, uid)
os.setresuid(uid, uid, uid)
if libc.prctl(38, 1, 0, 0, 0) < 0:
    sys.exit(78)
os.chdir(home)
ca = "/run/gondolin/ca-certificates.crt"
env = dict.fromkeys(("SSL_CERT_FILE", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE", "NODE_EXTRA_CA_CERTS", "PIP_CERT", "npm_config_cafile"), ca)
env.update(HOME=home, TMPDIR=home, LANG="C", PATH="/usr/bin:/bin", PIP_DISABLE_PIP_VERSION_CHECK="1",
           npm_config_audit="false", npm_config_fund="false", npm_config_fetch_retries="0", npm_config_update_notifier="false")
if stdio:
    os.execvpe(sys.argv[2], sys.argv[2:], env)
if pi:
    os.execve("/usr/bin/node", ["node", "--disable-sigusr1", "--max-old-space-size=384", "/opt/unswitch/pi.mjs"], env)
os.execve("/bin/sh", ["sh", "-c", sys.argv[2]], env)
