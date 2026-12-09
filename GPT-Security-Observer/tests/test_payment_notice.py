import builtins
import tempfile
import unittest
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import Mock, patch
from urllib.parse import urlsplit

from core.native_browser import payment_notice_target
import test_expired_session_modal as fixtures

Element = fixtures.Element


class PaymentNoticeTests(unittest.TestCase):
    def declined_fixture(self, spanish=False):
        document, _, _, _ = self.renewal_fixture()
        title = "No se pudo renovar el plan Plus" if spanish else "Plus plan failed to renew"
        body = ("El pago de renovación fue rechazado. Revisa tu método de pago e inténtalo de nuevo."
                if spanish else "Your renewal payment was declined. Review your payment method and try again to keep your plan active.")
        dismiss = Element("Button", "Cerrar" if spanish else "Close")
        change = Element("Button", "Cambiar" if spanish else "Change")
        retry = Element("Button", "Volver a intentar" if spanish else "Try again")
        dialog = Element("Window", children=[dismiss, Element("Text", title), Element("Text", body),
            Element("Group", children=[Element("Text", "Declined"), change,
                Element("Text", "ChatGPT Plus"), Element("Text", "Tax"), Element("Text", "Total due today")]), retry])
        document.children[-1] = dialog
        dialog.owner = document
        return document, dialog, dismiss, (change, retry)

    def test_declined_renewal_variant_closes_x_without_retrying_or_changing_payment(self):
        for spanish in (False, True):
            with self.subTest(spanish=spanish):
                document, _, dismiss, billing = self.declined_fixture(spanish)
                self.assertIs(payment_notice_target(document), dismiss)
                browser = fixtures.ExpiredSessionModalTests().browser()
                self.assertTrue(browser.dismiss_payment_notice(document, urlsplit(document.iface_value.CurrentValue), "account"))
                dismiss.iface_invoke.Invoke.assert_called_once()
                for button in billing: button.iface_invoke.Invoke.assert_not_called()

    def test_declined_variant_requires_own_context_and_close(self):
        for case in ("outside", "missing_body", "form", "two_close", "disabled", "no_name", "wrong_origin"):
            with self.subTest(case=case):
                document, dialog, dismiss, billing = self.declined_fixture()
                if case == "outside":
                    dialog.children.remove(dismiss); document.children.append(dismiss); dismiss.owner = document
                elif case == "missing_body": dialog.children[2].element_info.name = "Confirm your purchase"
                elif case in {"form", "two_close"}:
                    extra = Element("Edit", "Card number") if case == "form" else Element("Button", "Close")
                    dialog.children.append(extra); extra.owner = dialog
                elif case == "disabled": dismiss.enabled = False
                elif case == "no_name": dismiss.element_info.name = ""
                else: document.iface_value.CurrentValue = "https://example.com/settings/security?view=sessions"
                self.assertIsNone(payment_notice_target(document))
                browser = fixtures.ExpiredSessionModalTests().browser()
                blocked = browser.dismiss_payment_notice(document, urlsplit(document.iface_value.CurrentValue), "account")
                self.assertEqual(blocked, case != "wrong_origin")
                dismiss.iface_invoke.Invoke.assert_not_called()
                for button in billing: button.iface_invoke.Invoke.assert_not_called()

    def renewal_fixture(self, close="Close"):
        from types import SimpleNamespace
        dismiss = Element("Button", close)
        pay, add, more = Element("Button", "Pay now"), Element("Button", "Add new"), Element("Button", "More options")
        dialog = Element("Pane", children=[
            Element("Group", children=[Element("Text", "Review payment method"), dismiss]),
            Element("Group", children=[Element("Text", "Plus plan failed to renew"),
                Element("Text", "Review your payment method and try again to continue using ChatGPT Plus.")]),
            Element("Text", "ChatGPT Plus"), Element("Text", "Tax"), Element("Text", "Total due today"),
            Element("Group", children=[Element("Text", "Payment method"), add]),
            Element("Group", children=[Element("RadioButton", "Visa Needs update"), more]), pay])
        document = Element("Document", children=[Element("Text", "Active sessions"),
            Element("Text", "Current session"), Element("Button", "Log out"), dialog])
        document.iface_value = SimpleNamespace(CurrentValue="https://chatgpt.com/settings/security?view=sessions")
        return document, dialog, dismiss, (pay, add, more)

    def test_review_payment_method_modal_closes_only_its_named_x(self):
        for name, kind in (("Close", "Pane"), ("Close dialog", "Window"), ("Cerrar", "Group")):
            with self.subTest(name=name, kind=kind):
                document, _, dismiss, billing = self.renewal_fixture(name)
                dismiss.parent().parent().element_info.control_type = kind
                self.assertIs(payment_notice_target(document), dismiss)
                browser = fixtures.ExpiredSessionModalTests().browser()
                self.assertTrue(browser.dismiss_payment_notice(document, urlsplit(document.iface_value.CurrentValue), "account"))
                dismiss.iface_invoke.Invoke.assert_called_once()
                for button in billing: button.iface_invoke.Invoke.assert_not_called()
                browser.recovery.action.assert_not_called()

    def test_review_modal_does_not_fall_back_to_payment_or_outside_close(self):
        for case in ("no_close", "unnamed", "disabled", "outside", "duplicate", "missing_failure", "form"):
            with self.subTest(case=case):
                document, dialog, dismiss, billing = self.renewal_fixture()
                if case in {"no_close", "outside"}:
                    dialog.children[0].children.remove(dismiss)
                    if case == "outside":
                        document.children.append(dismiss); dismiss.owner = document
                elif case == "unnamed": dismiss.element_info.name = ""
                elif case == "disabled": dismiss.enabled = False
                elif case == "missing_failure": dialog.children[1].children[0].element_info.name = "Confirm your purchase"
                else:
                    extra = Element("Button", "Close") if case == "duplicate" else Element("Edit", "Card number")
                    dialog.children.append(extra); extra.owner = dialog
                self.assertIsNone(payment_notice_target(document))
                browser = fixtures.ExpiredSessionModalTests().browser()
                self.assertTrue(browser.dismiss_payment_notice(document, urlsplit(document.iface_value.CurrentValue), "account"),
                    "a covered page must not be parsed or published as a fresh session list")
                dismiss.iface_invoke.Invoke.assert_not_called()
                for button in billing: button.iface_invoke.Invoke.assert_not_called()

    def test_reappearing_renewal_notice_can_recover_without_touching_payment(self):
        document, dialog, dismiss, billing = self.renewal_fixture()
        browser = fixtures.ExpiredSessionModalTests().browser()
        url = urlsplit(document.iface_value.CurrentValue)
        with patch("core.native_browser.time.monotonic", return_value=100):
            self.assertTrue(browser.dismiss_payment_notice(document,url,"account"))
        document.children.remove(dialog)
        self.assertFalse(browser.dismiss_payment_notice(document,url,"account"))
        document.children.append(dialog)
        with patch("core.native_browser.time.monotonic", return_value=110):
            self.assertTrue(browser.dismiss_payment_notice(document,url,"account"))
        self.assertEqual(dismiss.iface_invoke.Invoke.call_count,2)
        with patch("core.native_browser.time.monotonic", return_value=115):
            self.assertTrue(browser.dismiss_payment_notice(document,url,"account"))
        self.assertEqual(dismiss.iface_invoke.Invoke.call_count,2)
        with patch("core.native_browser.time.monotonic", return_value=141):
            self.assertTrue(browser.dismiss_payment_notice(document,url,"account"))
        self.assertEqual(dismiss.iface_invoke.Invoke.call_count,3)
        for button in billing: button.iface_invoke.Invoke.assert_not_called()

    def test_variant_replacement_is_closed_immediately_without_waiting_for_old_dialog(self):
        document, dialog, old_close, old_billing = self.renewal_fixture()
        browser = fixtures.ExpiredSessionModalTests().browser()
        url = urlsplit(document.iface_value.CurrentValue)
        with patch("core.native_browser.time.monotonic", return_value=100):
            browser.dismiss_payment_notice(document,url,"account")
        _, replacement, new_close, new_billing = self.declined_fixture()
        document.children.remove(dialog); document.children.append(replacement); replacement.owner=document
        with patch("core.native_browser.time.monotonic", return_value=103):
            self.assertTrue(browser.dismiss_payment_notice(document,url,"account"))
        old_close.iface_invoke.Invoke.assert_called_once()
        new_close.iface_invoke.Invoke.assert_called_once()
        for button in (*old_billing, *new_billing): button.iface_invoke.Invoke.assert_not_called()

    def test_worker_recovers_stable_sessions_after_both_notices_reappear(self):
        from core.native_browser import NativeBrowsers
        from core.repository import Repository
        from core.session_parser import parse_sessions, SESSION_URL

        with tempfile.TemporaryDirectory() as directory:
            repo = Repository(directory)
            aid = repo.save_account({"alias":"Cuenta de prueba", "email":"fixture@example.com"})
            account = next(a for a in repo.accounts() if a["id"] == aid)
            client = "00000000-0000-0000-0000-000000000001"
            clock = [datetime(2026,12,8,12,tzinfo=timezone.utc).timestamp()]
            iso = lambda: datetime.fromtimestamp(clock[0], timezone.utc).isoformat().replace("+00:00","Z")
            text = ("Active sessions\nChatGPT Web\nComputer · windows · Dec 6, 2026 at 12:14 PM · Lima, LMA\n"
                    "Current session\nChatGPT Android App\nSM-A155M · android · Dec 3, 2026 at 3:20 PM · Lima, LMA")
            native = NativeBrowsers(repo)
            payload = {"accountId":aid,"clientId":client,"url":SESSION_URL,"timezone":"America/Lima","rows":parse_sessions(text)}
            with patch("core.browser_provider.utc_now",side_effect=iso):
                native.provider.ingest(payload); clock[0] += 3; native.provider.ingest(payload)
            preserved = repo.browser_state(aid)["sessions"]
            document, declined, first_close, first_billing = self.declined_fixture()
            _, review, second_close, second_billing = self.renewal_fixture()
            document.children = [Element("Text", line) for line in text.splitlines()] + [declined]
            for child in document.children: child.owner = document
            first_close.iface_invoke.Invoke.side_effect = lambda: document.children.remove(declined)
            second_close.iface_invoke.Invoke.side_effect = lambda: document.children.remove(review)
            window = Mock(handle=101)
            window.element_info = SimpleNamespace(control_type="Window")
            document.owner = window
            window.process_id.return_value = 77
            window.descendants.side_effect = lambda control_type=None: [document] if control_type == "Document" else []
            desktop = Mock(); desktop.return_value.windows.return_value = [window]
            profile = repo.directory / "profiles" / aid / "normal-chrome"
            process = SimpleNamespace(info={"name":"chrome.exe"},pid=77,cmdline=lambda:["--user-data-dir="+str(profile)])
            psutil = SimpleNamespace(process_iter=lambda _: [process], Process=lambda _: SimpleNamespace(children=lambda **_:[]), Error=OSError)
            com = SimpleNamespace(CoInitialize=Mock(), CoUninitialize=Mock())
            original_import = builtins.__import__
            def importing(name,*args,**kwargs):
                if name == "pythoncom": return com
                if name == "psutil": return psutil
                if name == "pywinauto": return SimpleNamespace(Desktop=desktop)
                return original_import(name,*args,**kwargs)
            native.revoker = Mock()
            native.revoker.can_act.return_value = True
            native.revoker.check.return_value = False
            native.revoker.last_synchronized = {}
            native.recovery = Mock()
            states=[]
            stop = Mock(); stop.is_set.side_effect = lambda: len(states) >= 6
            def waiting(seconds):
                states.append(repo.browser_state(aid))
                self.assertEqual(states[-1]["sessions"],preserved)
                if len(states) == 3:
                    document.children.append(review); review.owner=document
                clock[0] += seconds
            stop.wait.side_effect = waiting
            lock = Mock(); lock.acquire.return_value = True
            presentation = Mock(); presentation.apply.return_value = {}
            with patch("builtins.__import__",side_effect=importing), \
                 patch("core.native_browser.InstanceLock",return_value=lock), \
                 patch("core.native_browser.WindowBackground",return_value=presentation), \
                 patch("core.native_browser.time.monotonic",side_effect=lambda:clock[0]), \
                 patch("core.native_browser.utc_now",side_effect=iso), \
                 patch("core.browser_provider.utc_now",side_effect=iso):
                native.account_loop(account,stop)
            self.assertEqual([s["status"] for s in states],
                ["SIN CONFIRMAR","LEYENDO","OBSERVANDO","SIN CONFIRMAR","LEYENDO","OBSERVANDO"])
            first_close.iface_invoke.Invoke.assert_called_once()
            second_close.iface_invoke.Invoke.assert_called_once()
            for button in (*first_billing,*second_billing): button.iface_invoke.Invoke.assert_not_called()
            self.assertEqual(native.revoker.check.call_count,2)
            native.recovery.action.assert_not_called()

    def test_review_modal_revalidates_document_and_target_before_dismiss(self):
        document, _, dismiss, billing = self.renewal_fixture()
        browser = fixtures.ExpiredSessionModalTests().browser()
        replacement = Element("Button", "Close")
        with patch("core.native_browser.payment_notice_target", side_effect=[dismiss,replacement]):
            self.assertTrue(browser.dismiss_payment_notice(document,urlsplit(document.iface_value.CurrentValue),"account"))
        dismiss.iface_invoke.Invoke.assert_not_called(); replacement.iface_invoke.Invoke.assert_not_called()
        for button in billing: button.iface_invoke.Invoke.assert_not_called()

    def fixture(self, spanish=False, close=None):
        title = "Actualiza tu método de pago" if spanish else "Update your payment method"
        action = Element("Button", "Actualizar pago" if spanish else "Update payment")
        dismiss = Element("Button", close or ("Cerrar" if spanish else "Close"))
        message = Element("Group", children=[Element("Text", title), Element("Text", "Your last payment failed.")])
        dialog = Element("Pane", children=[message, Element("Group", children=[action, dismiss])])
        document = Element("Document", children=[Element("Text", "Active sessions"), Element("Button", "Log out"), dialog])
        from types import SimpleNamespace
        document.iface_value = SimpleNamespace(CurrentValue="https://chatgpt.com/settings/security?view=sessions")
        return document, dialog, action, dismiss

    def test_closes_only_explicit_dismiss_actions_on_official_settings(self):
        for spanish, close in ((True, "Cerrar"), (True, "Ahora no"), (True, "Más tarde"), (False, "Close"), (False, "Not now")):
            with self.subTest(spanish=spanish, close=close):
                document, _, action, dismiss = self.fixture(spanish, close)
                self.assertIs(payment_notice_target(document), dismiss)
                browser = fixtures.ExpiredSessionModalTests().browser()
                with patch("core.native_browser.time.monotonic", return_value=100):
                    self.assertTrue(browser.dismiss_payment_notice(document, urlsplit(document.iface_value.CurrentValue), "account"))
                    browser.dismiss_payment_notice(document, urlsplit(document.iface_value.CurrentValue), "account")
                dismiss.iface_invoke.Invoke.assert_called_once()
                action.iface_invoke.Invoke.assert_not_called()
                browser.recovery.action.assert_not_called()

    def test_never_uses_unrelated_close_buttons_or_payment_controls(self):
        for case in ("outside", "two_close", "disabled", "no_dismiss", "unknown_action", "form", "captcha", "wrong_title"):
            with self.subTest(case=case):
                document, dialog, action, dismiss = self.fixture()
                buttons = dialog.children[1]
                if case in {"outside", "no_dismiss"}:
                    buttons.children.remove(dismiss)
                    if case == "outside":
                        document.children.append(dismiss)
                        dismiss.owner = document
                elif case == "two_close":
                    extra = Element("Button", "Not now")
                    extra.owner = buttons
                    buttons.children.append(extra)
                elif case == "disabled": dismiss.enabled = False
                elif case == "unknown_action": dismiss.element_info.name = "Pay now"
                elif case == "wrong_title": dialog.children[0].children[0].element_info.name = "Confirm payment"
                else:
                    extra = Element("Edit", "Card number") if case == "form" else Element("Text", "Verify you are human")
                    extra.owner = dialog
                    dialog.children.append(extra)
                self.assertIsNone(payment_notice_target(document))
                action.iface_invoke.Invoke.assert_not_called()
                dismiss.iface_invoke.Invoke.assert_not_called()

    def test_does_not_inspect_other_sites_conversations_or_billing_pages(self):
        for url in ("http://chatgpt.com/settings/security", "https://chatgpt.com.evil.test/settings/security",
                    "https://chatgpt.com/c/test", "https://chatgpt.com/settings/billing", "https://auth.openai.com/"):
            document, _, _, _ = self.fixture()
            document.iface_value.CurrentValue = url
            document.descendants = unittest.mock.Mock(side_effect=AssertionError("Unexpected inspection"))
            self.assertIsNone(payment_notice_target(document))
            document.descendants.assert_not_called()

    def test_stopped_changed_url_or_changed_target_never_invokes(self):
        for case in ("stopped", "cancelled", "url", "target"):
            with self.subTest(case=case):
                document, _, action, dismiss = self.fixture()
                browser = fixtures.ExpiredSessionModalTests().browser()
                url = urlsplit(document.iface_value.CurrentValue)
                if case == "stopped": browser.revoker.can_act.return_value = False
                elif case == "cancelled": browser.revoker.can_act.side_effect = [True, False]
                elif case == "url": url = urlsplit("https://chatgpt.com/settings/general-settings")
                if case == "target":
                    replacement = Element("Button", "Close")
                    with patch("core.native_browser.payment_notice_target", side_effect=[dismiss, replacement]):
                        browser.dismiss_payment_notice(document, url, "account")
                    replacement.iface_invoke.Invoke.assert_not_called()
                else: browser.dismiss_payment_notice(document, url, "account")
                dismiss.iface_invoke.Invoke.assert_not_called()
                action.iface_invoke.Invoke.assert_not_called()


if __name__ == "__main__":
    unittest.main()
