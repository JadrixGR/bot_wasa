import tempfile
import unittest
from unittest.mock import patch

from core.browser_provider import BrowserProvider
from core.repository import Repository


class IdentitySafetyTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.repo = Repository(self.tmp.name)
        self.account_id = self.repo.save_account({"alias": "Identidad simulada", "email": "fixture@example.com"})
        self.provider = BrowserProvider(self.repo)
        self.row = {"service": "ChatGPT Web", "device": "Computer", "os": "windows",
                    "sourceTime": "5 dic 2026 a las 12:01", "current": False}
        self.current = {**self.row, "sourceTime": "5 dic 2026 a las 10:00", "current": True}
        self.payload = {"accountId": self.account_id, "clientId": "00000000-0000-0000-0000-000000000001",
                        "url": "https://chatgpt.com/settings/security?view=sessions", "timezone": "America/Lima"}

    def tearDown(self):
        self.tmp.cleanup()

    def read_stable(self, rows, minute):
        for second in (0, 3):
            with patch("core.browser_provider.utc_now", return_value=f"2026-12-05T18:{minute:02d}:{second:02d}Z"):
                self.provider.ingest({**self.payload, "rows": [self.current, *rows]})
        return self.repo.browser_state(self.account_id)

    def test_identical_sessions_stay_quarantined_when_one_leaves_and_after_restart(self):
        state = self.read_stable([self.row, self.row], 0)
        original_key = state["rows"][1]["fingerprint"]
        self.assertTrue(all(r["ambiguousIdentity"] for r in state["rows"][1:]))

        state = self.read_stable([self.row], 1)
        # The surviving ordinal is unknowable; do not use its inherited key to
        # attribute or close another member's device.
        self.assertEqual(state["rows"][1]["fingerprint"], original_key)
        self.assertTrue(state["rows"][1]["ambiguousIdentity"])

        self.read_stable([], 2)
        self.repo = Repository(self.tmp.name)
        self.provider = BrowserProvider(self.repo)
        state = self.read_stable([self.row], 3)
        self.assertTrue(state["rows"][1]["ambiguousIdentity"])

        # A genuinely distinguishable later login is still eligible.
        state = self.read_stable([{**self.row, "sourceTime": "5 dic 2026 a las 12:05"}], 4)
        self.assertFalse(state["rows"][1]["ambiguousIdentity"])
        self.assertEqual(len(state["ambiguousIdentities"]), 1)

    def test_existing_ambiguous_snapshot_is_migrated_before_single_survivor_read(self):
        state = self.read_stable([self.row, self.row], 0)
        del state["ambiguousIdentities"]
        self.repo.set_browser_state(self.account_id, state)
        self.provider = BrowserProvider(self.repo)
        state = self.read_stable([self.row], 1)
        self.assertTrue(state["rows"][1]["ambiguousIdentity"])
        self.assertEqual(len(state["ambiguousIdentities"]), 1)


if __name__ == "__main__":
    unittest.main()
