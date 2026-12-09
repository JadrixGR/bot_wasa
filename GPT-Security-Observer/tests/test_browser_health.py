import builtins
import tempfile
import threading
import unittest
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import Mock, patch

from core.browser_health import BrowserHealth, LoadGate, memory_status, window_failure
from core.native_browser import NativeBrowsers
from core.repository import Repository
from core.session_parser import SESSION_URL, parse_sessions
from test_expired_session_modal import Element


class BrowserHealthTests(unittest.TestCase):
    def window(self, text='Aw, Snap!\nSomething went wrong while displaying this webpage.\nError code: Out of Memory', url=None):
        button=Element('Button','Reload')
        button.element_info.automation_id='reload-button'
        root=Element('Pane',children=[*[Element('Text',line) for line in text.splitlines()],button])
        if url is not None:
            root.element_info.control_type='Document'
            root.iface_value=SimpleNamespace(CurrentValue=url)
        window=Element('Window',children=[root]);window.handle=101;window.close=Mock()
        return window,button,root

    def test_recognizes_native_crash_without_document_and_known_network_errors(self):
        for text,url,reason in (
            ('Aw, Snap!\nError code: Out of Memory',None,'memory'),
            ('Aw, Snap!\nError code: STATUS_ACCESS_VIOLATION',SESSION_URL,'crash'),
            ('¡Vaya!\nCódigo de error: Memoria insuficiente',SESSION_URL,'memory'),
            ('This site cannot be reached\nERR_CONNECTION_RESET','chrome-error://chromewebdata/','network'),
            ('ERR_INTERNET_DISCONNECTED',SESSION_URL,'network')):
            with self.subTest(reason=reason):
                window,_,_=self.window(text,url)
                self.assertEqual(window_failure(window),reason)

    def test_does_not_read_conversations_or_login_forms(self):
        for url,reason in [('https://chatgpt.com/c/private','foreign'),('https://example.com/','foreign'),
                           ('https://auth.openai.com/log-in/password','login')]:
            window,button,root=self.window(url=url)
            root.descendants=Mock(side_effect=AssertionError('Page content must not be read'))
            # Simulate the browser's Document inventory without traversing its content.
            window.descendants=Mock(return_value=[root])
            self.assertEqual(window_failure(window),reason)
            root.descendants.assert_not_called()
            button.iface_invoke.Invoke.assert_not_called()

    def test_official_settings_with_embedded_payment_document_is_not_treated_as_foreign(self):
        window,_,root=self.window('',SESSION_URL)
        frame=Element('Document',children=[])
        frame.iface_value=SimpleNamespace(CurrentValue='https://js.stripe.com/')
        root.children.append(frame);frame.owner=root
        self.assertIsNone(window_failure(window))
        root.iface_value.CurrentValue='https://example.com/'
        frame.iface_value.CurrentValue=SESSION_URL
        self.assertEqual(window_failure(window),'foreign')

    def test_never_recovers_certificate_or_human_checks_even_as_unknown_failure(self):
        for text in ('Your connection is not private\nNET::ERR_CERT_DATE_INVALID','Verify you are human'):
            window,button,_=self.window(text,SESSION_URL)
            health=BrowserHealth(LoadGate(now=lambda:200),now=lambda:200)
            health.failures['a']={'next':0,'attempts':4}
            self.assertEqual(window_failure(window),'protected')
            self.assertIsNone(health.recover('a',window,'unavailable',lambda:True,Mock()))
            window.close.assert_not_called();button.iface_invoke.Invoke.assert_not_called()

    def test_retries_back_off_then_restart_only_failed_owned_window(self):
        clock=[0];gate=LoadGate(now=lambda:clock[0]);health=BrowserHealth(gate,now=lambda:clock[0])
        window,button,_=self.window();other,_,_=self.window()
        expected=[(0,'reload'),(1,None),(29,None),(30,'reload'),(31,None),(89,None),(90,'restart')]
        for at,result in expected:
            clock[0]=at
            self.assertEqual(health.recover('a',window,'memory',lambda:True,Mock()),result)
        self.assertEqual(button.iface_invoke.Invoke.call_count,2)
        window.close.assert_called_once();other.close.assert_not_called()
        health.healthy('a');clock[0]=100
        self.assertEqual(health.recover('a',window,'memory',lambda:True,Mock()),'reload')

    def test_unknown_missing_document_has_grace_period_and_preserves_auth_intervention(self):
        clock=[0];health=BrowserHealth(LoadGate(now=lambda:clock[0]),now=lambda:clock[0])
        window,button,_=self.window('',SESSION_URL)
        self.assertIsNone(health.recover('a',window,'unavailable',lambda:True,Mock()))
        clock[0]=89
        self.assertIsNone(health.recover('a',window,'unavailable',lambda:True,Mock()))
        clock[0]=90
        self.assertEqual(health.recover('a',window,'unavailable',lambda:True,Mock()),'reload')
        button.iface_invoke.Invoke.assert_called_once()

    def test_no_action_when_ownership_or_error_changes(self):
        for case in ('ownership','error','changed_target'):
            window,button,_=self.window()
            health=BrowserHealth(LoadGate(now=lambda:100),now=lambda:100)
            valid=Mock(side_effect=[True,False]) if case=='ownership' else Mock(return_value=True)
            if case=='error':
                with patch('core.browser_health.window_failure',return_value=None):
                    self.assertIsNone(health.recover('a',window,'memory',valid,Mock()))
            elif case=='changed_target':
                with patch('core.browser_health.reload_target',side_effect=[button,Element('Button','Reload')]):
                    self.assertIsNone(health.recover('a',window,'memory',valid,Mock()))
            else:self.assertIsNone(health.recover('a',window,'memory',valid,Mock()))
            button.iface_invoke.Invoke.assert_not_called();window.close.assert_not_called()

    def test_all_accounts_share_atomic_load_spacing(self):
        clock=[0];gate=LoadGate(now=lambda:clock[0]);barrier=threading.Barrier(6);results=[]
        def attempt():barrier.wait();results.append(gate.claim())
        threads=[threading.Thread(target=attempt) for _ in range(6)]
        for thread in threads:thread.start()
        for thread in threads:thread.join(timeout=2)
        self.assertEqual(results.count(True),1)
        clock[0]=7;self.assertFalse(gate.claim())
        clock[0]=8;self.assertTrue(gate.claim())

    def test_memory_pressure_releases_failed_window_and_defers_new_loads(self):
        window,button,_=self.window()
        health=BrowserHealth(LoadGate(now=lambda:0),now=lambda:0)
        self.assertEqual(health.recover('a',window,'memory',lambda:True,Mock(),memory_low=True),'restart')
        window.close.assert_called_once();button.iface_invoke.Invoke.assert_not_called()
        repo=Mock()
        with patch('core.native_browser.Recovery'):
            native=NativeBrowsers(repo)
        with patch('core.native_browser.memory_status',return_value={'low':True,'availableMB':200}):
            self.assertFalse(native.permit_load('a'))
        self.assertIn('200 MB',str(repo.set_state.call_args_list))
        with patch('psutil.virtual_memory',return_value=SimpleNamespace(available=200*1024*1024,total=4*1024**3,percent=96)):
            self.assertEqual(memory_status(),{'availableMB':200,'totalMB':4096,'percent':96,'low':True})

    def test_worker_recovers_native_out_of_memory_without_discarding_sessions(self):
        with tempfile.TemporaryDirectory() as directory:
            repo=Repository(directory);aid=repo.save_account({'alias':'Fixture','email':'fixture@example.com'})
            account=repo.accounts()[0];native=NativeBrowsers(repo)
            clock=[datetime(2026,12,9,12,tzinfo=timezone.utc).timestamp()]
            iso=lambda:datetime.fromtimestamp(clock[0],timezone.utc).isoformat().replace('+00:00','Z')
            native.load_gate.now=lambda:clock[0];native.health.now=lambda:clock[0]
            text='Active sessions\nChatGPT Web\nComputer · windows · Dec 6, 2026 at 12:14 PM · Lima, LMA\nCurrent session'
            payload={'accountId':aid,'clientId':'00000000-0000-0000-0000-000000000001',
                     'url':SESSION_URL,'timezone':'America/Lima','rows':parse_sessions(text)}
            with patch('core.browser_provider.utc_now',side_effect=iso):
                native.provider.ingest(payload);clock[0]+=3;native.provider.ingest(payload)
            saved=repo.browser_state(aid)['sessions']
            window,button,_=self.window()
            document=Element('Document',children=[Element('Text',line) for line in text.splitlines()])
            document.iface_value=SimpleNamespace(CurrentValue=SESSION_URL)
            def loaded():window.children=[document];document.owner=window
            button.iface_invoke.Invoke.side_effect=loaded
            window.process_id=lambda:77
            profile=repo.directory/'profiles'/aid/'normal-chrome'
            process=SimpleNamespace(info={'name':'chrome.exe'},pid=77,cmdline=lambda:['--user-data-dir='+str(profile)],
                name=lambda:'chrome.exe',children=lambda **_:[],is_running=lambda:True,parent=lambda:None)
            psutil=SimpleNamespace(process_iter=lambda _:[process],Process=lambda _:process,Error=OSError)
            desktop=Mock();desktop.return_value.windows.return_value=[window]
            com=SimpleNamespace(CoInitialize=Mock(),CoUninitialize=Mock())
            original=builtins.__import__
            def importing(name,*args,**kwargs):
                if name=='pythoncom':return com
                if name=='psutil':return psutil
                if name=='pywinauto':return SimpleNamespace(Desktop=desktop)
                return original(name,*args,**kwargs)
            native.revoker=Mock();native.revoker.can_act.return_value=True
            native.revoker.check.return_value=False;native.revoker.last_synchronized={}
            states=[];stop=Mock();stop.is_set.side_effect=lambda:len(states)>=3
            def waiting(seconds):
                states.append(repo.browser_state(aid));self.assertEqual(states[-1]['sessions'],saved);clock[0]+=seconds
            stop.wait.side_effect=waiting
            lock=Mock();lock.acquire.return_value=True
            presentation=Mock();presentation.apply.return_value={}
            with patch('builtins.__import__',side_effect=importing),patch('core.native_browser.InstanceLock',return_value=lock), \
                 patch('core.native_browser.WindowBackground',return_value=presentation), \
                 patch('core.native_browser.utc_now',side_effect=iso),patch('core.browser_provider.utc_now',side_effect=iso):
                native.account_loop(account,stop)
            self.assertEqual([s['status'] for s in states],['SIN CONFIRMAR','LEYENDO','OBSERVANDO'])
            button.iface_invoke.Invoke.assert_called_once()
            self.assertEqual(native.revoker.check.call_count,1)


if __name__=='__main__':unittest.main()
