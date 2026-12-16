import tempfile
import unittest
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import Mock, patch

from core.browser_provider import BrowserProvider
from core.native_browser import RequestedSessionRead
from core.observer_service import ObserverService
from core.repository import Repository
from core.session_parser import SESSION_URL
from core.session_revoker import SessionRevoker


class RequestedReadTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.repo = Repository(self.tmp.name)
        self.aid = self.repo.save_account({"alias": "Cuenta simulada", "email": "fixture@example.com"})
        self.mark = "2026-12-06T16:00:00Z"
        self.now = [RequestedSessionRead.timestamp(self.mark)]
        self.repo.set_state("session_read_request_" + self.aid, {"notBefore": self.mark})
        self.revoker = SessionRevoker(self.repo)
        self.reader = RequestedSessionRead(self.repo, self.aid, lambda: self.revoker.can_act(self.aid), lambda: self.now[0])
        self.document = Mock()
        self.document.iface_value.CurrentValue = SESSION_URL
        self.document.element_info = SimpleNamespace(runtime_id=[42, 10])
        self.button = Mock()
        self.button.element_info = SimpleNamespace(automation_id="view_1003")
        self.button.is_enabled.return_value = True
        self.window = Mock(handle=101)
        self.window.descendants.return_value = [self.button]
        self.provider = BrowserProvider(self.repo)
        self.payload = {"accountId": self.aid, "clientId": "00000000-0000-0000-0000-000000000001", "url": SESSION_URL,
                        "timezone": "America/Lima", "rows": [{"service": "ChatGPT Web", "device": "Computer", "os": "windows",
                        "sourceTime": "6 dic 2026 a las 10:00", "location": "Lima", "current": True}]}
        self.observe(self.now[0] - 10, self.now[0] - 12)
        self.observe(self.now[0] - 7, self.now[0] - 12)

    def iso(self, value):
        return datetime.fromtimestamp(value, timezone.utc).isoformat().replace("+00:00", "Z")

    def observe(self, at, refreshed_at):
        with patch("core.browser_provider.utc_now", return_value=self.iso(at)):
            return self.provider.ingest({**self.payload, "refreshedAt": self.iso(refreshed_at)})

    def before(self, **kwargs):
        return self.reader.before_read(self.window, self.document, {101}, **kwargs)

    def test_close_verification_starts_locally_and_does_not_lose_later_server_request(self):
        later=self.iso(self.now[0]+60)
        self.repo.set_state("session_read_request_"+self.aid,{"notBefore":later})
        self.reader.verify_close()
        self.assertEqual(self.before(),"reload")
        self.now[0]+=6
        self.assertEqual(self.before(),"wait")
        self.document.element_info.runtime_id=[42,11]
        self.assertEqual(self.before(),"read")
        self.observe(self.now[0],self.now[0]-6)
        self.now[0]+=3
        self.observe(self.now[0],self.now[0]-9)
        self.assertTrue(self.reader.complete(self.repo.browser_state(self.aid),True))
        self.assertEqual(self.before(),"normal")
        self.now[0]+=60
        self.assertEqual(self.before(),"reload")
        self.assertEqual(self.reader.active["notBefore"],later)

    def test_reload_discards_cached_candidate_then_requires_two_fresh_stable_reads_and_upload(self):
        previous = self.repo.browser_state(self.aid)
        self.assertEqual(self.before(), "reload")
        self.assertIsNone(self.repo.browser_state(self.aid)["candidate"])
        self.now[0] += 6
        self.assertEqual(self.before(), "wait", "old document must never supply a fresh snapshot")
        self.assertEqual(self.repo.browser_state(self.aid)["capturedAt"], previous["capturedAt"])
        self.document.element_info.runtime_id = [42, 11]
        self.assertEqual(self.before(), "read")
        self.assertEqual(self.observe(self.now[0], self.now[0] - 6)["status"], "LEYENDO")
        self.now[0] += 3
        self.assertEqual(self.before(), "read")
        self.assertEqual(self.observe(self.now[0], self.now[0] - 9)["status"], "OBSERVANDO")
        state = self.repo.browser_state(self.aid)
        self.assertFalse(self.reader.complete(state, False))
        self.assertIsNone(self.repo.state("session_read_completed_" + self.aid))
        client = Mock()
        client.request.side_effect = ConnectionError("fixture offline")
        with self.assertRaises(ConnectionError):
            self.revoker.synchronize_current_read(client, self.aid, state)
        self.assertTrue(self.repo.events(pending=True))
        self.assertEqual(self.revoker.last_synchronized, {})
        def request(method, route, data=None):
            return {"accepted": [e["id"] for e in data["events"]]} if route == "events" else {"ok": True}
        client.request.side_effect = request
        self.revoker.synchronize_current_read(client, self.aid, state)
        snapshot = client.request.call_args.args[2]["snapshots"][0]
        self.assertEqual(snapshot["refreshedAt"], self.mark)
        self.assertTrue(self.reader.complete(state, self.revoker.last_synchronized.get(self.aid) == state["capturedAt"]))
        self.assertEqual(self.before(), "normal")
        self.button.iface_invoke.Invoke.assert_called_once()

    def test_future_request_waits_and_duplicate_stale_document_has_bounded_reloads(self):
        self.now[0] -= 1
        self.assertEqual(self.before(), "normal")
        self.button.iface_invoke.Invoke.assert_not_called()
        self.now[0] += 1
        self.assertEqual(self.before(), "reload")
        self.now[0] += 31
        self.assertEqual(self.before(), "reload")
        for seconds in (60, 59):
            self.now[0] += seconds
            self.assertEqual(self.before(), "wait")
        self.assertEqual(self.button.iface_invoke.Invoke.call_count, 2)
        self.assertEqual(self.repo.browser_state(self.aid)["status"], "SIN CONFIRMAR")
        self.now[0] += 1
        self.assertEqual(self.before(), "reload", "a transient failure can recover after cooldown")
        self.now[0] += 6
        self.document.element_info.runtime_id = [42, 11]
        self.assertEqual(self.before(), "read")
        self.assertEqual(self.observe(self.now[0], self.now[0] - 6)["status"], "LEYENDO")
        self.assertEqual(self.observe(self.now[0] + 3, self.now[0] - 6)["status"], "OBSERVANDO")

    def test_completion_does_not_erase_newer_pending_request(self):
        self.assertEqual(self.before(), "reload")
        self.now[0] += 6
        self.document.element_info.runtime_id = [42, 11]
        self.assertEqual(self.before(), "read")
        self.observe(self.now[0], self.now[0] - 6)
        self.observe(self.now[0] + 3, self.now[0] - 6)
        newer = self.iso(self.now[0] + 20)
        self.repo.set_state("session_read_request_" + self.aid, {"notBefore": newer})
        self.assertTrue(self.reader.complete(self.repo.browser_state(self.aid), True))
        self.assertEqual(self.repo.state("session_read_request_" + self.aid)["notBefore"], newer)
        self.now[0] += 20
        self.assertEqual(self.before(), "reload")

    def test_stop_disabled_or_archived_accounts_never_reload(self):
        for reason in ("stop", "disabled", "archived"):
            with self.subTest(reason=reason):
                self.repo.set_state("stop", reason == "stop")
                self.repo.save_account({"alias": "Cuenta simulada", "email": "fixture@example.com", "enabled": reason != "disabled"}, self.aid)
                if reason == "archived":
                    self.repo.delete_account(self.aid)
                self.assertEqual(self.before(), "wait")
                self.button.iface_invoke.Invoke.assert_not_called()

    def test_challenge_wrong_origin_unowned_window_and_late_cancellation_never_reload(self):
        self.assertEqual(self.before(blocked=True), "wait")
        self.assertEqual(self.reader.before_read(self.window, self.document, {999}), "wait")
        self.document.iface_value.CurrentValue = "https://auth.openai.com/log-in"
        self.assertEqual(self.before(), "wait")
        self.document.iface_value.CurrentValue = SESSION_URL
        def cancel(control_type):
            self.repo.set_state("stop", True)
            return [self.button]
        self.window.descendants.side_effect = cancel
        self.assertEqual(self.before(), "wait")
        self.button.iface_invoke.Invoke.assert_not_called()

    def test_lightweight_poll_only_fetches_requests_and_normalizes_deduplicates(self):
        disabled = self.repo.save_account({"alias": "Desactivada", "enabled": False})
        client = Mock()
        client.request.return_value = {"requests": [
            {"accountId": self.aid, "notBefore": "2026-12-06T11:00:00-05:00"},
            {"accountId": disabled, "notBefore": self.mark},
            {"accountId": "unknown", "notBefore": self.mark},
            {"accountId": self.aid, "notBefore": "2026-12-06T16:00:00"}]}
        service = ObserverService(self.repo, Mock(), lambda *_: client)
        service.poll_read_requests()
        client.request.assert_called_once_with("GET", "read-requests")
        self.assertEqual(self.repo.state("session_read_request_" + self.aid), {"notBefore": self.mark})
        self.assertIsNone(self.repo.state("session_read_request_" + disabled))
        self.repo.set_state("session_read_completed_" + self.aid, self.mark)
        self.repo.set_state("session_read_request_" + self.aid, {})
        service.poll_read_requests()
        self.assertEqual(self.repo.state("session_read_request_" + self.aid), {})
        client.request.return_value = {"requests": [{"accountId": self.aid, "notBefore": "2026-12-06T16:00:00.100Z"}]}
        service.poll_read_requests()
        self.assertEqual(self.repo.state("session_read_request_" + self.aid)["notBefore"], "2026-12-06T16:00:00.100000Z")

    def test_watcher_uses_five_second_wait_without_full_synchronization(self):
        service = ObserverService(self.repo, Mock())
        stop = Mock()
        stop.is_set.side_effect = [False, False, True]
        service.poll_read_requests = Mock(side_effect=[ConnectionError("offline"), None])
        service.synchronize = Mock()
        service.watch_read_requests(stop)
        self.assertEqual([call.args for call in stop.wait.call_args_list], [(5,), (5,)])
        service.synchronize.assert_not_called()
        self.assertEqual(self.repo.state("read_request_error"), "")

    def test_ordinary_sync_preserves_reload_time_distinct_from_capture_time(self):
        client = Mock()
        def request(method, route, data=None):
            return {"accepted": [e["id"] for e in data["events"]]} if route == "events" else {"ok": True}
        client.request.side_effect = request
        ObserverService(self.repo, Mock(), lambda *_: client).synchronize()
        snapshot = next(call.args[2]["snapshots"][0] for call in client.request.call_args_list if call.args[1] == "snapshots")
        self.assertEqual(snapshot["refreshedAt"], self.iso(self.now[0] - 12))
        self.assertNotEqual(snapshot["refreshedAt"], snapshot["capturedAt"])


if __name__ == "__main__":
    unittest.main()
