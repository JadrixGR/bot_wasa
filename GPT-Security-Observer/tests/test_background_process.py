import os
import subprocess
import sys
import time
import unittest
import uuid
from pathlib import Path

from core.repository import Repository


@unittest.skipUnless(os.name == "nt", "El observador es una aplicación de Windows")
class BackgroundProcessTests(unittest.TestCase):
    def test_closing_admin_leaves_independent_observer_running(self):
        root = Path(__file__).resolve().parent.parent
        directory = root / "build" / ("background-test-" + str(uuid.uuid4()))
        repo = Repository(directory)
        env = {**os.environ, "GSO_DATA_DIR": str(directory)}
        worker = subprocess.Popen([sys.executable, str(root / "observer.py")], cwd=root,
                                  env=env, creationflags=subprocess.CREATE_NO_WINDOW)
        try:
            deadline = time.time() + 15
            while not repo.state("worker_seen", 0) and time.time() < deadline:
                time.sleep(0.2)
            self.assertTrue(repo.state("worker_seen", 0))
            # This is a separate administrator with an empty isolated database.
            # Exercise the real "close interface only" option, with no prompt.
            result = subprocess.run([sys.executable, "-c",
                "from app import App,messagebox; messagebox.askyesnocancel=lambda *a,**k:False; "
                "window=App(); window.withdraw(); window.after(200,window.on_close); window.mainloop()"],
                cwd=root, env=env, creationflags=subprocess.CREATE_NO_WINDOW, timeout=15)
            self.assertEqual(result.returncode, 0)
            heartbeat = repo.state("worker_seen", 0)
            time.sleep(1.2)
            self.assertIsNone(worker.poll())
            self.assertGreater(repo.state("worker_seen", 0), heartbeat)
            self.assertEqual(repo.accounts(), [])
        finally:
            repo.set_state("stop", True)
            try:
                worker.wait(timeout=15)
            except subprocess.TimeoutExpired:
                worker.terminate()  # Only this explicitly created isolated test process.
                worker.wait(timeout=5)


if __name__ == "__main__":
    unittest.main()
