import tempfile
import unittest
from unittest.mock import patch

from core.browser_provider import BrowserProvider, source_date
from core.repository import Repository
from core.session_parser import parse_sessions, SESSION_URL
from core.session_revoker import find_close_target
from tests.test_session_revoker import Element


ENGLISH_SESSIONS = """Active sessions
Review the devices with active sessions.
ChatGPT Web
Computer · windows · Dec 6, 2026 at 12:14 PM · Lima, LMA
Current session
Log out
ChatGPT Android App
SM-A155M · android · Dec 3, 2026 at 3:20 PM · Lima, LMA
Trusted device
Log out
ChatGPT Web, ChatGPT Windows App
Computer · windows · Dec 5, 2026 at 10:10 AM · Chachapoyas, AMA
Log out
ChatGPT iOS App
iPhone · ios · Dec 4, 2026 at 9:30 PM · Tarapoto, SAM
Log out
"""


class SessionLanguageTests(unittest.TestCase):
    def test_observed_english_rows_and_combined_application_title_are_four_devices(self):
        rows = parse_sessions(ENGLISH_SESSIONS)
        self.assertEqual(len(rows), 4)
        self.assertEqual([row["current"] for row in rows], [True, False, False, False])
        self.assertEqual([row["device"] for row in rows], ["Computer", "SM-A155M", "Computer", "iPhone"])
        self.assertEqual(rows[2]["service"], "ChatGPT Web, ChatGPT Windows App")
        self.assertEqual(rows[2]["location"], "Chachapoyas, AMA")
        self.assertEqual(rows[3]["os"], "ios")
        self.assertEqual([source_date(row["sourceTime"], "America/Lima") for row in rows], [
            "2026-12-06T17:14:00Z", "2026-12-03T20:20:00Z", "2026-12-05T15:10:00Z", "2026-12-05T02:30:00Z"])

    def test_midnight_noon_full_month_and_whitespace_use_configured_timezone(self):
        values = [("Dec 6, 2026 at 12:01 AM", "2026-12-06T05:01:00Z"),
                  ("December 6, 2026 at 12:01 PM", "2026-12-06T17:01:00Z"),
                  ("Dec 6, 2026 at 3:20\u202fPM", "2026-12-06T20:20:00Z"),
                  ("6 dic 2026 a las 15:20", "2026-12-06T20:20:00Z"),
                  ("6 de diciembre de 2026 a las 3:20 p. m.", "2026-12-06T20:20:00Z")]
        for visible, expected in values:
            with self.subTest(visible=visible):
                self.assertEqual(source_date(visible, "America/Lima"), expected)
        self.assertEqual(source_date("Dec 6, 2026 at 12:14 PM", "America/Los_Angeles"), "2026-12-06T20:14:00Z")

    def test_invalid_row_or_unknown_title_rejects_whole_list_without_skipping(self):
        malformed = [ENGLISH_SESSIONS.replace("Dec 3, 2026 at 3:20 PM", value) for value in
                     ["Feb 30, 2026 at 3:20 PM", "Dec 3, 2026 at 13:20 PM", "Dec 3, 2026 at 0:20 AM", "Mystery 3, 2026 at 3:20 PM"]]
        malformed += [ENGLISH_SESSIONS.replace("ChatGPT Android App", "ChatGPT Unknown App"),
                      ENGLISH_SESSIONS.replace("ChatGPT Web, ChatGPT Windows App", "ChatGPT Web, ChatGPT Unknown App"),
                      ENGLISH_SESSIONS + "Show more\n", ENGLISH_SESSIONS + "Loading\n"]
        for content in malformed:
            with self.subTest(content=content):
                with self.assertRaises(ValueError):
                    parse_sessions(content)

    def test_combined_title_rebinds_one_exact_noncurrent_logout_control(self):
        row = parse_sessions(ENGLISH_SESSIONS)[2]
        button = Element("Button", "Log out")
        group = Element("Group", children=[Element("Text", row["service"]),
                        Element("Text", " · ".join(row[key] for key in ["device", "os", "sourceTime", "location"])), button])
        document = Element("Document", children=[group])
        self.assertIs(find_close_target(document, row), button)
        self.assertIsNone(find_close_target(document, {**row, "current": True}))
        self.assertIsNone(find_close_target(document, {**row, "device": "Different computer"}))

    def test_english_rows_become_stable_evidence_with_all_dates_preserved(self):
        with tempfile.TemporaryDirectory() as directory:
            repo = Repository(directory)
            aid = repo.save_account({"alias": "Fixture inglés"})
            provider = BrowserProvider(repo)
            payload = {"accountId": aid, "clientId": "00000000-0000-0000-0000-000000000001", "url": SESSION_URL,
                       "timezone": "America/Lima", "rows": parse_sessions(ENGLISH_SESSIONS)}
            with patch("core.browser_provider.utc_now", return_value="2026-12-06T20:00:00Z"):
                self.assertEqual(provider.ingest(payload)["status"], "LEYENDO")
            with patch("core.browser_provider.utc_now", return_value="2026-12-06T20:00:03Z"):
                self.assertEqual(provider.ingest(payload)["status"], "OBSERVANDO")
            state = repo.browser_state(aid)
            self.assertEqual(len(state["rows"]), 4)
            self.assertTrue(all(row["occurredAt"] for row in state["rows"]))
            self.assertEqual(len(repo.events()), 4)


if __name__ == "__main__":
    unittest.main()
