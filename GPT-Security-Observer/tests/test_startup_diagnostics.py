import builtins
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from core.native_browser import NativeBrowsers
from core.repository import Repository


class StartupDiagnosticsTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.repo=Repository(self.tmp.name)
        aid=self.repo.save_account({"alias":"Inicio simulado","email":"fixture@example.com"})
        self.account=next(a for a in self.repo.accounts() if a["id"]==aid)
        self.repo.set_browser_state(aid,{"sessions":["preserved-session"],"status":"OBSERVANDO"})
        self.stop=Mock()
        self.stop.is_set.return_value=False
        self.native=NativeBrowsers(self.repo)
        self.com=SimpleNamespace(CoInitialize=Mock(),CoUninitialize=Mock())

    def tearDown(self):
        self.tmp.cleanup()

    def run_with_import_failure(self, module):
        original=builtins.__import__
        def importing(name,*args,**kwargs):
            if name==module:
                raise ModuleNotFoundError("SECRET-NOT-TO-LOG /private/path",name=module)
            if name=="pythoncom":return self.com
            if name=="psutil":return SimpleNamespace()
            return original(name,*args,**kwargs)
        with patch("builtins.__import__",side_effect=importing):
            self.native.account_loop(self.account,self.stop)

    def assert_diagnostic(self, module):
        aid=self.account["id"]
        message=self.repo.state("browser_diagnostic_"+aid)
        self.assertIn("ModuleNotFoundError",message)
        self.assertIn(module,message)
        self.assertNotIn("SECRET-NOT-TO-LOG",message)
        self.assertNotIn("/private/path",message)
        self.assertIn(module,self.repo.logs()[0]["action"])
        self.assertNotIn("SECRET-NOT-TO-LOG",str(self.repo.logs()))
        state=self.repo.browser_state(aid)
        self.assertEqual(state["status"],"SIN CONFIRMAR")
        self.assertEqual(state["sessions"],["preserved-session"])
        self.stop.wait.assert_called_once_with(30)

    def test_missing_pythoncom_is_recorded_without_attempting_com_cleanup(self):
        self.run_with_import_failure("pythoncom")
        self.assert_diagnostic("pythoncom")
        self.com.CoInitialize.assert_not_called()
        self.com.CoUninitialize.assert_not_called()

    def test_missing_uia_dependency_is_recorded_and_com_is_released(self):
        self.run_with_import_failure("pywinauto")
        self.assert_diagnostic("pywinauto")
        self.com.CoInitialize.assert_called_once_with()
        self.com.CoUninitialize.assert_called_once_with()

    def test_failed_com_initialization_does_not_uninitialize_unacquired_apartment(self):
        self.com.CoInitialize.side_effect=OSError("SECRET-NOT-TO-LOG")
        self.run_with_import_failure("pywinauto")
        message=self.repo.state("browser_diagnostic_"+self.account["id"])
        self.assertIn("inicializar COM: OSError",message)
        self.assertNotIn("SECRET-NOT-TO-LOG",message)
        self.com.CoUninitialize.assert_not_called()
        self.stop.wait.assert_called_once_with(30)

    def test_busy_profile_lock_has_a_diagnostic_and_releases_com_without_chrome(self):
        original=builtins.__import__
        desktop=Mock()
        def importing(name,*args,**kwargs):
            if name=="pythoncom":return self.com
            if name=="psutil":return SimpleNamespace()
            if name=="pywinauto":return SimpleNamespace(Desktop=desktop)
            return original(name,*args,**kwargs)
        lock=Mock()
        lock.acquire.return_value=False
        with patch("builtins.__import__",side_effect=importing), patch("core.native_browser.InstanceLock",return_value=lock):
            self.native.account_loop(self.account,self.stop)
        self.assertIn("ya está en uso",self.repo.state("browser_diagnostic_"+self.account["id"]))
        self.assertEqual(self.repo.browser_state(self.account["id"])["sessions"],["preserved-session"])
        desktop.assert_not_called()
        lock.close.assert_called_once_with()
        self.com.CoUninitialize.assert_called_once_with()


if __name__=="__main__":unittest.main()
