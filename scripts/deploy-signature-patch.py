"""srv1834647 only. Run a checksum-verified root copy with python3 -I -B."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import runpy
import stat
import sys
import tempfile
import time

HELPER = Path('/usr/local/libexec/passvero-clamav-maintenance.py')
BASE = '9c6c9f4eba09a6aef64dd32d70ceb00a30cbd139bc47fc620ed8d446677f4f69'
NEW = 'cd2373671db5f71ffb13767be0dd2091220b1fcc8f4417c9d31effaba135c940'
STORE = HELPER.parent / 'passvero-signature-recovery-v4'
COPY = STORE / 'producer.cjs'
PROD = Path('/var/lib/passvero-signature-health/health.json')


def check(ok, message):
    if not ok:
        raise RuntimeError(message)


def wait_for_health(read, health, after, baseline):
    deadline = time.monotonic() + 100
    last = baseline
    count = 0
    while time.monotonic() < deadline:
        try:
            value = json.loads(read(health, limit=16384)[0])
        except FileNotFoundError:
            time.sleep(1)
            continue
        seq = value['observationSequence']
        if (value['status'] == 'HEALTHY' and seq > last
                and after < value['observedAt'] <= time.time_ns() // 1000000 < value['expiresAt']):
            count = count + 1 if seq == last + 1 else 1
            last = seq
            print(health, count, '/3 HEALTHY', seq, value['evidence']['daemon']['engineVersion'], flush=True)
            if count == 3:
                return
        time.sleep(1)
    raise RuntimeError('No three consecutive fresh publications')


def deploy(h, env, candidate):
    read, atomic, digest = h['read'], h['atomic'], h['digest']
    old = h['CURRENT']
    staged = env == 'staging'
    target = h['TARGET'] if staged else h['LIVE']
    health = h['STAGE'] / 'health.json' if staged else PROD
    service = 'passvero-staging-signature-test' if staged else 'passvero-signature-health'
    h['system']('is-active', '--quiet', service + '.timer')
    check(stat.S_IMODE(read(h['FRESH'])[1].st_mode) == 0o444, 'FreshClam permissions')
    data = read(candidate)[0]
    check(digest(data) == NEW, 'Candidate mismatch')
    if not staged:
        check(digest(read(h['TARGET'])[0]) == NEW, 'Staging must be updated first')
        check(digest(read(COPY)[0]) == NEW, 'Recovery copy mismatch')
        wait_for_health(read, h['STAGE'] / 'health.json', time.time_ns() // 1000000, 0)
    previous, meta = read(target)
    check(digest(previous) in (old, NEW), 'Unexpected installed version')
    check(not meta.st_mode & 0o7000, 'Special permissions')
    mode = stat.S_IMODE(meta.st_mode)
    current = json.loads(read(health, limit=16384)[0])
    check(current['status'] == 'HEALTHY' and current['expiresAt'] > time.time_ns() // 1000000,
          'Require healthy baseline')
    if staged:
        h['protected_parent'](STORE)
        STORE.mkdir(mode=0o700, exist_ok=True)
        h['protected_parent'](COPY)
        if not os.path.lexists(COPY):
            atomic(COPY, data, 0o600)
        check(digest(read(COPY)[0]) == NEW, 'Recovery copy mismatch')
    backup = Path(tempfile.mkdtemp(prefix='passvero-' + env + '-', dir='/var/backups'))
    atomic(backup / target.name, previous, mode)
    print('Backup', backup, flush=True)
    check(read(target)[0] == previous, 'Target changed')
    try:
        if previous != data:
            atomic(target, data, mode)
        check(digest(read(target)[0]) == NEW, 'Installed hash mismatch')
        wait_for_health(read, health, time.time_ns() // 1000000, current['observationSequence'])
        check(digest(read(target)[0]) == NEW, 'Target changed during acceptance')
    except BaseException:
        if previous != data and read(target)[0] == data:
            atomic(target, previous, mode)
            print('Restored previous producer. Check service journal.', flush=True)
        raise
    print('PASS', env, NEW)


def main():
    check(os.geteuid() == 0 and os.uname().nodename == 'srv1834647', 'Wrong host')
    check(hashlib.sha256(HELPER.read_bytes()).hexdigest() == BASE, 'Unknown maintenance helper')
    h = runpy.run_path(str(HELPER))
    h['read'](Path(__file__))
    args = sys.argv[1:]
    check(args in (['staging'], ['production']), 'Expected staging or production')
    candidate = Path(__file__).with_name('patch.cjs') if args == ['staging'] else COPY
    with HELPER.open('rb') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        deploy(h, args[0], candidate)


if __name__ == '__main__':
    main()
