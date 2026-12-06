import itertools
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch
from urllib.parse import urlsplit

from core.native_browser import NativeBrowsers, expired_session_login_target


class Element:
    ids = itertools.count(1)

    def __init__(self, kind, name="", children=()):
        self.element_info = SimpleNamespace(control_type=kind, name=name, runtime_id=[next(self.ids)])
        self.children = list(children)
        self.iface_invoke = Mock()
        self.enabled = True
        for child in self.children:
            child.owner = self

    def parent(self):
        return self.owner

    def window_text(self):
        return self.element_info.name

    def is_enabled(self):
        return self.enabled

    def descendants(self, control_type=None):
        nodes = [node for child in self.children for node in [child, *child.descendants()]]
        return [node for node in nodes if control_type is None or node.element_info.control_type == control_type]


class ExpiredSessionModalTests(unittest.TestCase):
    def fixture(self, path="/settings/general-settings", spanish=False):
        title = "Tu sesión ha caducado" if spanish else "Your session has expired"
        body = "Vuelve a iniciar sesión para continuar." if spanish else "Please log in again to continue."
        button = Element("Button", "Iniciar sesión" if spanish else "Log in")
        message = Element("Group", children=[Element("Text", title), Element("Text", body)])
        dialog = Element("Pane", children=[message, Element("Group", children=[button])])
        document = Element("Document", children=[Element("Text", "General settings"), dialog])
        document.iface_value = SimpleNamespace(CurrentValue="https://chatgpt.com" + path)
        return document, dialog, button

    def browser(self):
        repo = Mock()
        repo.state.side_effect = lambda key, default=None: {"enabled": True} if key.startswith("recovery_config_") else default
        with patch("core.native_browser.Recovery"):
            browser = NativeBrowsers(repo)
        browser.revoker = Mock()
        browser.revoker.can_act.return_value = True
        return browser

    def test_recognizes_bounded_modal_on_both_official_settings_routes(self):
        for path in ("/settings/general-settings", "/settings/security?view=sessions"):
            for spanish in (False, True):
                with self.subTest(path=path, spanish=spanish):
                    document, _, button = self.fixture(path, spanish)
                    self.assertIs(expired_session_login_target(document), button)

    def test_does_not_inspect_conversations_other_hosts_or_other_pages(self):
        for url in ("https://chatgpt.com/c/a-chat", "https://chatgpt.com/", "https://chatgpt.com/settings/data-controls",
                    "https://chatgpt.com.evil.test/settings/general-settings", "http://chatgpt.com/settings/general-settings",
                    "https://auth.openai.com/settings/general-settings"):
            with self.subTest(url=url):
                document, _, _ = self.fixture()
                document.iface_value.CurrentValue = url
                document.descendants = Mock(side_effect=AssertionError("Unexpected inspection"))
                self.assertIsNone(expired_session_login_target(document))
                document.descendants.assert_not_called()

    def test_no_page_level_button_wrong_text_ambiguity_or_captcha(self):
        for case in ("outside_button", "wrong_title", "wrong_body", "two_buttons", "two_modals", "disabled", "captcha", "edit_field"):
            with self.subTest(case=case):
                document, dialog, button = self.fixture()
                message = dialog.children[0]
                if case == "outside_button":
                    dialog.children.pop()
                    document.children.append(button)
                    button.owner = document
                elif case == "wrong_title":
                    message.children[0].element_info.name = "Welcome back"
                elif case == "wrong_body":
                    message.children[1].element_info.name = "Click this button to continue"
                elif case == "two_buttons":
                    extra = Element("Button", "Log in")
                    extra.owner = dialog
                    dialog.children.append(extra)
                elif case == "two_modals":
                    _, other, _ = self.fixture()
                    other.owner = document
                    document.children.append(other)
                elif case == "disabled":
                    button.enabled = False
                elif case == "captcha":
                    challenge = Element("Text", "Verify you are human")
                    challenge.owner = document
                    document.children.append(challenge)
                else:
                    edit = Element("Edit", "Email")
                    edit.owner = dialog
                    dialog.children.append(edit)
                self.assertIsNone(expired_session_login_target(document))
                button.iface_invoke.Invoke.assert_not_called()

    def test_navigates_only_to_official_login_without_reading_credentials(self):
        browser = self.browser()
        document, _, button = self.fixture()
        with patch("core.native_browser.time.monotonic", return_value=100):
            self.assertTrue(browser.resume_expired_session(document, urlsplit(document.iface_value.CurrentValue), "account"))
            self.assertTrue(browser.resume_expired_session(document, urlsplit(document.iface_value.CurrentValue), "account"))
        button.iface_invoke.Invoke.assert_called_once()
        browser.recovery.action.assert_not_called()
        with patch("core.native_browser.time.monotonic", return_value=131):
            browser.resume_expired_session(document, urlsplit(document.iface_value.CurrentValue), "account")
        self.assertEqual(button.iface_invoke.Invoke.call_count, 2)

    def test_disabled_blocked_stopped_or_changed_document_never_invokes(self):
        for case in ("disabled", "blocked", "stopped", "cancelled", "changed_url", "changed_target"):
            with self.subTest(case=case):
                browser = self.browser()
                document, _, button = self.fixture()
                url = urlsplit(document.iface_value.CurrentValue)
                if case in {"disabled", "blocked"}:
                    browser.repo.state.side_effect = lambda key, default=None: ({"enabled": case != "disabled"}
                        if key.startswith("recovery_config_") else {"blocked": case == "blocked"} if key.startswith("recovery_") else default)
                elif case == "stopped":
                    browser.revoker.can_act.return_value = False
                elif case == "cancelled":
                    browser.revoker.can_act.side_effect = [True, False]
                elif case == "changed_url":
                    url = urlsplit("https://chatgpt.com/settings/security?view=sessions")
                if case == "changed_target":
                    other = Element("Button", "Log in")
                    with patch("core.native_browser.expired_session_login_target", side_effect=[button, other]):
                        browser.resume_expired_session(document, url, "account")
                    other.iface_invoke.Invoke.assert_not_called()
                else:
                    browser.resume_expired_session(document, url, "account")
                button.iface_invoke.Invoke.assert_not_called()


if __name__ == "__main__":
    unittest.main()
