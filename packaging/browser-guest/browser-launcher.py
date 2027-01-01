"""Start unprivileged browser VM workers with distinct UIDs, rlimits, and NSS CA setup."""
import ctypes
import os
import resource
import subprocess
import sys
import time

role = sys.argv[1] if len(sys.argv) > 1 else ""
emulated = sys.argv[2:] == ["emulated"]
if role not in ("proxy", "browser") or (sys.argv[2:] and not emulated):
    sys.exit(64)

uid = 1002 if role == "proxy" else 1003
home = "/proxy" if role == "proxy" else "/work/home"
os.makedirs(home, mode=0o700, exist_ok=True)
os.chown(home, uid, uid)
os.chmod(home, 0o700)

if role == "browser":
    # Wait for the unprivileged proxy bridge (uid 1002) while still root so /proxy stays 0700.
    for _ in range(1200 if emulated else 100):
        if os.path.isfile("/proxy/ready"):
            break
        time.sleep(0.05)
    if not os.path.isfile("/proxy/ready"):
        sys.stderr.write("Browser proxy bridge did not become ready.\n")
        sys.exit(80)
    profile = "/work/profile"
    os.makedirs(profile, mode=0o700, exist_ok=True)
    os.chown(profile, uid, uid)
    os.chmod(profile, 0o700)
    tmp_dir = "/work/tmp"
    os.makedirs(tmp_dir, mode=0o700, exist_ok=True)
    os.chown(tmp_dir, uid, uid)
    os.chmod(tmp_dir, 0o700)
    limits = [
        (resource.RLIMIT_NPROC, 512),
        (resource.RLIMIT_NOFILE, 4096),
        (resource.RLIMIT_FSIZE, 256 << 20),
        (resource.RLIMIT_CORE, 0),
    ]
else:
    limits = [
        (resource.RLIMIT_NPROC, 64),
        (resource.RLIMIT_NOFILE, 512),
        (resource.RLIMIT_FSIZE, 16 << 20),
        (resource.RLIMIT_CORE, 0),
    ]

for limit, value in limits:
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

if role == "proxy":
    env = {
        "HOME": home,
        "TMPDIR": home,
        "LANG": "C",
        "PATH": "/usr/bin:/bin",
    }
    os.execve(
        "/usr/bin/node",
        ["node", "--disable-sigusr1", "--max-old-space-size=128", "/opt/unswitch/browser-proxy-bridge.mjs"],
        env,
    )

# Browser role: initialize an ephemeral NSS trust database containing ONLY the guest-scoped
# session CA certificate so Chromium performs normal full X.509 certificate verification.
ca_cert = "/run/unswitch-browser/ca.crt"
if not os.path.isfile(ca_cert):
    sys.stderr.write("Missing ephemeral browser CA certificate.\n")
    sys.exit(79)

nss_dir = os.path.join(home, ".pki", "nssdb")
os.makedirs(nss_dir, mode=0o700, exist_ok=True)
nss_env = {
    "HOME": home,
    "TMPDIR": "/work/tmp",
    "LANG": "C.UTF-8",
    "PATH": "/usr/bin:/bin",
}
subprocess.run(
    ["/usr/bin/certutil", "-d", f"sql:{nss_dir}", "-N", "--empty-password"],
    check=True,
    env=nss_env,
    stdin=subprocess.DEVNULL,
    stdout=subprocess.DEVNULL,
    stderr=subprocess.PIPE,
)
subprocess.run(
    ["/usr/bin/certutil", "-d", f"sql:{nss_dir}", "-A", "-t", "C,,", "-n", "Unswitch Browser Session CA", "-i", ca_cert],
    check=True,
    env=nss_env,
    stdin=subprocess.DEVNULL,
    stdout=subprocess.DEVNULL,
    stderr=subprocess.PIPE,
)

env = {
    "HOME": home,
    "XDG_CONFIG_HOME": os.path.join(home, ".config"),
    "XDG_CACHE_HOME": os.path.join(home, ".cache"),
    "TMPDIR": "/work/tmp",
    "LANG": "C.UTF-8",
    "PATH": "/usr/bin:/bin",
    "NODE_PATH": "/opt/unswitch/node_modules",
    "PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD": "1",
    **({"UNSWITCH_BROWSER_EMULATED": "1"} if emulated else {}),
}
os.execve(
    "/usr/bin/node",
    ["node", "--disable-sigusr1", "--max-old-space-size=384", "/opt/unswitch/browser-worker.mjs"],
    env,
)
