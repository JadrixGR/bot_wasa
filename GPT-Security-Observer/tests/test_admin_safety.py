import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from core.repository import Repository


class AdminSafetyTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.repo = Repository(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_invalid_settings_never_change_windows_task_and_task_failure_is_not_saved(self):
        from app import App
        admin = SimpleNamespace(repo=self.repo)
        original = self.repo.config()
        with patch("core.autostart.configure") as change_task:
            with self.assertRaises(ValueError):
                App.apply_settings(admin, {"autostart": True, "heartbeat_seconds": 1})
            change_task.assert_not_called()
            self.assertEqual(self.repo.config(), original)
            change_task.side_effect = RuntimeError("simulated task failure")
            with self.assertRaises(RuntimeError):
                App.apply_settings(admin, {"autostart": True, "heartbeat_seconds": 45})
            self.assertEqual(self.repo.config(), original)

    def test_display_timezone_does_not_change_browser_source_timezone(self):
        from zoneinfo import ZoneInfoNotFoundError
        self.repo.configure({"timezone": "Europe/Madrid"})
        self.assertEqual(self.repo.config()["timezone"], "Europe/Madrid")
        self.assertEqual(self.repo.config()["source_timezone"], "America/Lima")
        with self.assertRaises(ZoneInfoNotFoundError):
            self.repo.configure({"source_timezone": "invalid/no-such-zone"})
        self.assertEqual(self.repo.config()["source_timezone"], "America/Lima")
    def test_partial_import_reports_preserved_rows_and_repeat_does_not_duplicate_them(self):
        from app import App
        aid = self.repo.save_account({"alias": "Importación simulada", "email": "fixture@example.com"})
        filename = Path(self.tmp.name) / "events.json"
        filename.write_text(json.dumps([
            {"accountId": aid, "eventType": "revision_manual", "detectedAt": "2026-12-05T18:00:00Z"},
            {"accountId": "unknown", "eventType": "revision_manual"},
        ]), encoding="utf-8")
        admin = SimpleNamespace(repo=self.repo, page="Historial de eventos", show=Mock())
        with patch("app.filedialog.askopenfilename", return_value=str(filename)), patch("app.messagebox.showerror") as error:
            App.import_events(admin)
            self.assertEqual(self.repo.stats()["total"], 1)
            self.assertIn("Se procesaron 1 de 2 registros", error.call_args.args[1])
            App.import_events(admin)
            self.assertEqual(self.repo.stats()["total"], 1)


if __name__ == "__main__":
    unittest.main()
