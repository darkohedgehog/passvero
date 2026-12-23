import hashlib
import json
from pathlib import Path
import runpy
import tempfile
import unittest
from unittest.mock import patch


class Deployment(unittest.TestCase):
    def test_isolation_and_rollback(self):
        deploy = runpy.run_path(str(Path(__file__).resolve().parents[2] /
                                    'scripts/deploy-signature-patch.py'))['deploy']
        env = deploy.__globals__
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            stage, live, candidate, conf = [root / n for n in ('stage', 'live', 'patch', 'conf')]
            stage.write_bytes(b'old')
            live.write_bytes(b'old')
            candidate.write_bytes(b'new')
            conf.write_bytes(b'conf')
            conf.chmod(0o444)
            digest = lambda data: hashlib.sha256(data).hexdigest()
            store = root / 'recovery'
            env.update(STORE=store, COPY=store / 'producer.cjs', NEW=digest(b'new'))
            (root / 'health.json').write_text(json.dumps(dict(status='HEALTHY', expiresAt=10**14,
                                                              observationSequence=123)))
            h = dict(read=lambda p, **kw: (p.read_bytes(), p.stat()),
                     atomic=lambda p, data, mode: p.write_bytes(data), digest=digest,
                     CURRENT=digest(b'old'), STAGE=root, TARGET=stage, LIVE=live, FRESH=conf,
                     system=lambda *a: None, protected_parent=lambda p: None)
            backup = root / 'backup'
            backup.mkdir()
            with patch('tempfile.mkdtemp', return_value=str(backup)):
                with patch.dict(env, wait_for_health=lambda *a: None):
                    deploy(h, 'staging', candidate)
                self.assertEqual(stage.read_bytes(), b'new')
                self.assertEqual(live.read_bytes(), b'old')
                self.assertEqual((backup / 'stage').read_bytes(), b'old')
                self.assertEqual((store / 'producer.cjs').read_bytes(), b'new')
                stage.write_bytes(b'old')
                def timeout(*args):
                    raise RuntimeError('timeout')
                with patch.dict(env, wait_for_health=timeout), self.assertRaisesRegex(RuntimeError, 'timeout'):
                    deploy(h, 'staging', candidate)
                self.assertEqual(stage.read_bytes(), b'old')
                candidate.write_bytes(b'unknown')
                with self.assertRaisesRegex(RuntimeError, 'Candidate mismatch'):
                    deploy(h, 'staging', candidate)
                self.assertEqual(live.read_bytes(), b'old')
