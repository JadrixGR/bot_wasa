import tempfile
import unittest
from unittest.mock import patch

from core.observer_service import ObserverService
from core.recovery import Recovery
from core.repository import Repository


class FixtureVault:
    def get(self, account_id):
        return {"email": "fixture@example.com", "password": "public-fixture-password",
                "secret": "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"}


class RecoveryResumptionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.repo = Repository(self.tmp.name)
        self.aid = self.repo.save_account({"alias": "Recuperación simulada", "email": "fixture@example.com"})
        self.client_id = "00000000-0000-0000-0000-000000000001"
        self.repo.set_browser_state(self.aid, {"clientId": self.client_id})
        self.repo.set_state("recovery_config_" + self.aid, {"enabled": True})
        self.recovery = Recovery(self.repo, FixtureVault(), now=lambda: 1000.0)
        self.payload = {"accountId": self.aid, "clientId": self.client_id, "phase": "password",
                        "url": "https://auth.openai.com/log-in/password", "rememberedEmail": "FIXTURE@example.com"}

    def tearDown(self):
        self.tmp.cleanup()

    def test_official_password_form_with_matching_remembered_email_can_resume(self):
        result = self.recovery.action(self.payload)
        self.assertEqual(result.get("value"), "public-fixture-password")
        state = self.repo.state("recovery_" + self.aid)
        self.assertEqual(state["steps"], ["email", "password"])
        self.assertEqual(state["attempts"], [1000.0])
        self.assertNotIn("value", self.recovery.action(self.payload))
        self.assertIn("value", self.recovery.action({**self.payload, "phase": "totp"}))

    def test_remembered_email_does_not_bypass_identity_origin_or_totp_prerequisites(self):
        for overrides in [
            {"rememberedEmail": "other@example.com"}, {"rememberedEmail": ""},
            {"url": "https://auth.openai.com.evil.example/log-in/password"},
            {"url": "http://auth.openai.com/log-in/password"},
            {"phase": "totp"}, {"clientId": "wrong"},
        ]:
            with self.subTest(overrides=overrides):
                self.assertNotIn("value", self.recovery.action({**self.payload, **overrides}))
        self.repo.save_account({"alias": "Recuperación simulada", "email": "changed@example.com"}, self.aid)
        self.assertNotIn("value", self.recovery.action(self.payload))

    def test_browser_manager_restarts_the_same_instance_without_stopping_service(self):
        repo = self.repo

        class Manager:
            calls = 0

            def run(self):
                self.calls += 1
                if self.calls == 1:
                    raise RuntimeError("simulated manager interruption")
                repo.set_state("stop", True)

        manager = Manager()
        with patch("core.observer_service.time.sleep"):
            ObserverService(repo, FixtureVault()).supervise_browsers(manager)
        self.assertEqual(manager.calls, 2)
        self.assertEqual(len(repo.logs()), 2)  # account creation + recovery notice


if __name__ == "__main__":
    unittest.main()
