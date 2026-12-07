import unittest
from unittest.mock import Mock, patch
from core.render_client import RenderClient, SyncError


class RegistrationRecoveryTests(unittest.TestCase):
    def session(self, result_status):
        session=Mock()
        login=Mock(status_code=200);login.json.return_value={"user":{"id":"owner"}}
        result=Mock(status_code=result_status);result.json.return_value={"observerId":"saved-observer","token":"test-token"}
        session.post.side_effect=[login,result,Mock()]
        session.get.return_value=Mock(status_code=200,json=lambda:[])
        context=Mock();context.__enter__=Mock(return_value=session);context.__exit__=Mock(return_value=False)
        return session,context

    def test_existing_pc_rotates_its_own_registration_and_never_creates_another(self):
        session,context=self.session(200)
        with patch("core.render_client.requests.Session",return_value=context):
            result=RenderClient.register("https://example.com","owner","test","PC",observer_id="saved-observer")
        self.assertEqual(result["observerId"],"saved-observer")
        routes=[call.args[0] for call in session.post.call_args_list]
        self.assertIn("https://example.com/api/observer/saved-observer/rotate",routes)
        self.assertNotIn("https://example.com/api/observer/register",routes)

    def test_failed_recovery_never_falls_back_to_duplicate_registration(self):
        session,context=self.session(404)
        with patch("core.render_client.requests.Session",return_value=context),self.assertRaises(SyncError):
            RenderClient.register("https://example.com","owner","test","PC",observer_id="saved-observer")
        self.assertFalse(any(call.args[0].endswith("/register") for call in session.post.call_args_list))

    def test_new_pc_registers_once(self):
        session,context=self.session(201)
        with patch("core.render_client.requests.Session",return_value=context):
            RenderClient.register("https://example.com","owner","test","PC")
        self.assertEqual(sum(call.args[0].endswith("/register") for call in session.post.call_args_list),1)
