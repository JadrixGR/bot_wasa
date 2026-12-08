import unittest
from unittest.mock import patch
from urllib.parse import urlsplit

from core.native_browser import payment_notice_target
import test_expired_session_modal as fixtures

Element = fixtures.Element


class PaymentNoticeTests(unittest.TestCase):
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
        dismiss.iface_invoke.Invoke.assert_called_once()
        with patch("core.native_browser.time.monotonic", return_value=131):
            self.assertTrue(browser.dismiss_payment_notice(document,url,"account"))
        self.assertEqual(dismiss.iface_invoke.Invoke.call_count,2)
        for button in billing: button.iface_invoke.Invoke.assert_not_called()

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
