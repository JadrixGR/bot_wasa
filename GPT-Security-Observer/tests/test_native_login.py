import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch
from urllib.parse import urlsplit

from core.native_browser import NativeBrowsers, enter_gradually


class NativeLoginTests(unittest.TestCase):
    def browser(self, controls):
        repo=Mock()
        repo.state.side_effect=lambda key, default=None: {"enabled":True} if key.startswith("recovery_config_") else default
        with patch("core.native_browser.Recovery"):
            browser=NativeBrowsers(repo)
        browser.recovery=Mock()
        document=Mock()
        document.iface_value.CurrentValue="https://auth.openai.com/mfa"
        document.descendants.side_effect=lambda control_type: controls.get(control_type, [])
        return browser,document

    def control(self,name):
        item=Mock()
        item.element_info=SimpleNamespace(name=name)
        item.is_enabled.return_value=True
        return item

    def test_password_alternative_precedes_email_challenge(self):
        link=self.control("Continuar con contraseña")
        browser,document=self.browser({"Hyperlink":[link]})
        browser.login_step(document,urlsplit("https://auth.openai.com/email-verification"),"Busca en tu bandeja de entrada", "account", "client")
        link.iface_invoke.Invoke.assert_called_once()
        browser.recovery.action.assert_not_called()

    def test_email_without_password_alternative_requires_owner(self):
        browser,document=self.browser({})
        browser.login_step(document,urlsplit("https://auth.openai.com/email-verification"),"Busca en tu bandeja de entrada", "account", "client")
        self.assertEqual(browser.recovery.action.call_args.args[0]["phase"],"challenge")

    def test_email_code_is_not_authenticator_code(self):
        field=self.control("Código")
        button=self.control("Continuar")
        browser,document=self.browser({"Edit":[field],"Button":[button]})
        browser.login_step(document,urlsplit("https://auth.openai.com/email-verification"),"Introduce el código recibido", "account", "client")
        browser.recovery.action.assert_not_called()
        field.iface_value.SetValue.assert_not_called()

    def test_authenticator_is_generated_only_for_its_form(self):
        field=self.control("Código")
        button=self.control("Continuar")
        browser,document=self.browser({"Edit":[field],"Button":[button]})
        browser.recovery.action.return_value={"status":"CONTINUAR","value":"123456"}
        field.iface_value.CurrentValue="123456"
        browser.login_step(document,urlsplit("https://auth.openai.com/mfa"),"Introduce el código de tu aplicación de autenticación", "account", "client")
        self.assertEqual(browser.recovery.action.call_args.args[0]["phase"],"totp")
        self.assertEqual([c.args[0] for c in field.iface_value.SetValue.call_args_list],["1","12","123","1234","12345","123456"])
        button.iface_invoke.Invoke.assert_called_once()

    def test_email_input_is_gradual_and_stops_on_changed_form(self):
        field=Mock()
        pause=Mock()
        enter_gradually(field,"a@b",lambda:True,pause)
        self.assertEqual([call.args[0] for call in field.iface_value.SetValue.call_args_list],["a","a@","a@b"])
        self.assertEqual(pause.call_count,3)
        valid=iter([True,False])
        field.reset_mock()
        with self.assertRaises(RuntimeError):enter_gradually(field,"a@b",lambda:next(valid),pause)
        field.iface_value.SetValue.assert_called_once_with("a")

    def test_password_page_does_not_resubmit_displayed_email(self):
        email=self.control("Dirección de correo electrónico")
        email.iface_value.CurrentValue="account@example.com"
        password=self.control("Contraseña")
        button=self.control("Continuar")
        browser,document=self.browser({"Edit":[email,password],"Button":[button]})
        browser.recovery.action.return_value={"status":"CONTINUAR","value":"fixture-password"}
        document.iface_value.CurrentValue="https://auth.openai.com/log-in/password"
        browser.login_step(document,urlsplit("https://auth.openai.com/log-in/password"),"Ingresa tu contraseña", "account", "client")
        self.assertEqual(browser.recovery.action.call_args.args[0]["phase"],"password")
        self.assertEqual(browser.recovery.action.call_args.args[0]["rememberedEmail"],"account@example.com")
        email.iface_value.SetValue.assert_not_called()
        self.assertEqual([c.args[0] for c in password.iface_value.SetValue.call_args_list],["fixture-password"[:i] for i in range(1,17)])
        button.iface_invoke.Invoke.assert_called_once()


if __name__=="__main__":unittest.main()
