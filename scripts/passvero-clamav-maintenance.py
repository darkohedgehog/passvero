"""Install the Passvero staging producer and guard the pinned FreshClam file."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import time

LIVE = Path('/usr/local/libexec/passvero-signature-health.cjs')
STAGE = Path('/var/lib/passvero-staging-signature-test-34b6b07')
TARGET = STAGE / 'producer.cjs'
PIN = Path('/etc/passvero-signature-health.json')
FRESH = Path('/etc/clamav/freshclam.conf')
GUARD = LIVE.with_name('passvero-clamav-maintenance.py')
UNIT = Path('/etc/systemd/system/passvero-clamav-owner.service')
TIMER = UNIT.with_suffix('.timer')
CURRENT = 'f6771481e1e19ba2c28c6eade2c16895048f1fcf29e1033de3eef3130903ccf4'
PREVIOUS = 'c649b38e607d3b79441bbb37f701f4d4448ac9fe6e415fafe924380cf85ff615'
SERVICE = f"""[Unit]
Description=Verify pinned Passvero FreshClam configuration ownership
After=local-fs.target

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -I -B {GUARD} guard
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=/etc/clamav
PrivateNetwork=yes
UMask=0077
"""
SCHEDULE = """[Unit]
Description=Check FreshClam configuration after boot and package changes

[Timer]
OnBootSec=20s
OnUnitInactiveSec=60s
AccuracySec=5s

[Install]
WantedBy=timers.target
"""


def require(ok, reason):
    if not ok:
        raise RuntimeError(reason)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def protected_parent(path):
    for parent in path.parents:
        info = parent.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0
                and not info.st_mode & 0o022, f'Unsafe directory: {parent}')


def read(path, owners=(0,), limit=2_000_000):
    protected_parent(path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_uid in owners
                and not info.st_mode & 0o022 and info.st_nlink == 1
                and 0 < info.st_size <= limit, f'Unsafe input: {path}')
        data = stream.read(limit + 1)
        require(len(data) == info.st_size, f'Changed input: {path}')
        return data, info


def atomic(path, data, mode):
    protected_parent(path)
    fd, name = tempfile.mkstemp(dir=path.parent, prefix='.passvero-')
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(data)
            stream.flush()
            os.fchown(fd, 0, 0)
            os.fchmod(fd, mode)
            os.fsync(fd)
        os.replace(name, path)
        directory = os.open(path.parent, os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        Path(name).unlink(missing_ok=True)


def check_fresh():
    config = json.loads(read(PIN, limit=16384)[0])
    require(config['updaterConfig'] == str(FRESH) and config['scannerUid'] == 108,
            'Unexpected configuration')
    data, info = read(FRESH, (0, 108), 65536)
    require(digest(data) == config['updaterConfigSha256'], 'FreshClam content changed')
    require(stat.S_IMODE(info.st_mode) == 0o444, 'FreshClam mode changed')
    if info.st_uid == 0 and info.st_gid == 0:
        return
    import grp
    require(info.st_uid == 108 and info.st_gid == grp.getgrnam('adm').gr_gid,
            'Unexpected FreshClam owner')
    # Replace the inode so no old writable descriptor can modify the trusted file.
    atomic(FRESH, data, 0o444)
    print('Restored verified freshclam.conf to root:root 0444')


def guard(installing=False):
    # dpkg holds a POSIX write lock while the maintainer scripts run.
    with open('/var/lib/dpkg/lock', 'rb') as lock:
        try:
            fcntl.lockf(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError:
            require(not installing, 'Package operation active. Retry installation later.')
            print('Package operation active, retry on next timer tick')
            return
        check_fresh()


def system(*args):
    subprocess.run(['/usr/bin/systemctl', '--no-pager', *args], check=True, timeout=30)


def report():
    recovery = LIVE.parent / 'passvero-signature-recovery-v3'
    for name in ('recover.py', 'recover-release-8QNIYVVZWEsQaCL9uLZ5Q.py',
                 'reader.cjs', 'producer.cjs', 'pins.json'):
        data = read(recovery / name)[0]
        print(name, digest(data))
        if name.endswith('.py'):
            for marker in ('outputGid', 'STAGING_RELEASE_CHANGED', 'checkpoint',
                           '1.5.5', 'YNJg-e6igvm0cUQHZ1S3I', '8QNIYVVZWEsQaCL9uLZ5Q'):
                print(' ', marker, data.count(marker.encode()))
    for exe in ('/usr/bin/freshclam', '/usr/sbin/clamd', '/usr/bin/sigtool'):
        print(exe, digest(read(Path(exe), limit=32000000)[0]))
    print('Recovery inventory only. No pins changed.')


def install():
    source = read(LIVE)[0]
    old, info = read(TARGET)
    require(digest(source) == CURRENT and digest(old) in (PREVIOUS, CURRENT),
            'Unexpected producer hash')
    require(stat.S_IMODE(info.st_mode) in (0o400, 0o440, 0o444, 0o500, 0o550, 0o555, 0o600, 0o640, 0o644, 0o700, 0o750, 0o755), 'Unexpected staging mode')
    unit = subprocess.check_output(['/usr/bin/systemctl', 'show', '--no-pager', '--full',
        '-p', 'ExecStart', '--value', 'passvero-staging-signature-test.service'], text=True)
    require(str(TARGET) + ' ' in unit, 'Unexpected staging command')
    system('is-active', '--quiet', 'passvero-staging-signature-test.timer')
    files = [(GUARD, read(Path(__file__))[0], 0o600),
             (UNIT, SERVICE.encode(), 0o644), (TIMER, SCHEDULE.encode(), 0o644)]
    for path, data, mode in files:
        protected_parent(path)
        if os.path.lexists(path):
            require(read(path)[0] == data, f'Existing file differs: {path}')
    backup = Path(tempfile.mkdtemp(prefix='passvero-maintenance-', dir='/var/backups'))
    print('Backup:', backup, flush=True)
    for path in (LIVE, TARGET, PIN, FRESH):
        data, meta = read(path, (0, 108) if path == FRESH else (0,))
        atomic(backup / path.name, data, stat.S_IMODE(meta.st_mode) & 0o755)
    guard(installing=True)
    for path, data, mode in files:
        if not path.exists():
            atomic(path, data, mode)
    system('daemon-reload')
    system('start', UNIT.name)
    system('enable', '--now', TIMER.name)
    system('is-active', '--quiet', TIMER.name)
    print('Owner guard active', flush=True)
    if old != source:
        atomic(TARGET, source, stat.S_IMODE(info.st_mode))
    require(digest(read(TARGET)[0]) == CURRENT, 'Staging hash mismatch')
    print('Staging producer verified. Waiting for fresh publications.', flush=True)
    start = time.time_ns() // 1_000_000
    deadline = time.monotonic() + 100
    seen = {'production': [], 'staging': []}
    paths = {'production': Path('/var/lib/passvero-signature-health/health.json'),
             'staging': STAGE / 'health.json'}
    while time.monotonic() < deadline:
        for key, path in paths.items():
            seqs = seen[key]
            if len(seqs) >= 3:
                continue
            try:
                value = json.loads(read(path, limit=16384)[0])
            except FileNotFoundError:
                continue
            seq = value['observationSequence']
            if (value['status'] == 'HEALTHY' and value['evidence']['daemon']['engineVersion'] == '1.5.5'
                    and start < value['observedAt'] <= time.time_ns() // 1_000_000 < value['expiresAt']
                    and (not seqs or seq > seqs[-1])):
                seqs.append(seq)
                print(key, len(seqs), '/3 HEALTHY', seq, flush=True)
        if all(len(values) == 3 for values in seen.values()):
            return
        time.sleep(1)
    raise RuntimeError('Missing fresh publications. Inspect service journals.')


if __name__ == '__main__':
    require(os.geteuid() == 0 and os.uname().nodename == 'srv1834647', 'Unexpected host')
    if sys.argv[1:] == ['guard']:
        guard()
    elif sys.argv[1:] == ['report']:
        report()
    elif sys.argv[1:] == ['install']:
        install()
    else:
        raise SystemExit('Expected guard, report or install')
