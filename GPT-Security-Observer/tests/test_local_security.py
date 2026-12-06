import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from core.security import LoginVault, current_totp
from core.repository import Repository
from core.recovery import Recovery
from core.browser_provider import BrowserProvider, source_date
from core.session_parser import parse_sessions

PUBLIC_RFC_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"


class LocalSecurityTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.repo = Repository(self.tmp.name)
        self.account = self.repo.save_account({"alias":"Prueba simulada", "email":"test@example.com"})
        self.client = "00000000-0000-0000-0000-000000000001"
        self.repo.set_browser_state(self.account, {"clientId":self.client})
        self.vault=LoginVault(self.tmp.name)

    def tearDown(self): self.tmp.cleanup()

    def test_totp_public_rfc_vector(self):
        self.assertEqual(current_totp(PUBLIC_RFC_SECRET,59),{"code":"287082","expiresAt":60})
        self.assertEqual(current_totp(PUBLIC_RFC_SECRET,1111111109)["code"],"081804")

    def test_visible_sessions_parser(self):
        rows=parse_sessions("Sesiones activas\nChatGPT Web\nComputer · windows · 5 dic 2026 a las 15:53 · Rosario, S\nSesión actual\nCerrar sesión\nChatGPT Android App\n23090RA98G · android · 5 dic 2026 a las 22:18 · Huánuco, HUC\nDispositivo de confianza\nCerrar sesión")
        self.assertEqual(len(rows),2)
        self.assertTrue(rows[0]["current"])
        self.assertEqual(rows[1]["os"],"android")
        with self.assertRaises(ValueError):parse_sessions("Sesiones activas\nCargando")
        self.assertEqual(len(parse_sessions("Menú\nMostrar más\nSesiones activas\nChatGPT Web\nComputer · windows · 5 dic 2026 a las 15:53 · Rosario, S\nSesión actual\nCerrar sesión")),1)

    def test_spanish_twelve_hour_clock(self):
        rows=parse_sessions("Sesiones activas\nChatGPT Web\nComputer · windows · 5 dic 2026 a las 11:53 p.m. · Lima\nSesión actual\nCerrar sesión")
        self.assertEqual(source_date(rows[0]["sourceTime"],"America/Lima"),"2026-12-06T04:53:00Z")
        self.assertEqual(source_date("6 dic 2026 a las 12:01 a. m.","America/Lima"),"2026-12-06T05:01:00Z")
        self.assertEqual(source_date("6 dic 2026 a las 12:01 p. m.","America/Lima"),"2026-12-06T17:01:00Z")

    def test_dpapi_no_plaintext_in_database_or_vault(self):
        password="fixture-password-not-real"
        self.vault.save(self.account,"test@example.com",password,PUBLIC_RFC_SECRET)
        self.assertEqual(self.vault.get(self.account)["password"],password)
        for filename in Path(self.tmp.name).iterdir():
            data=filename.read_bytes()
            self.assertNotIn(password.encode(),data)
            self.assertNotIn(PUBLIC_RFC_SECRET.encode(),data)
        self.vault.remove(self.account)
        self.assertFalse(self.vault.exists(self.account))

    def test_recovery_origin_profile_order_and_rate_limit(self):
        self.vault.save(self.account,"test@example.com","fixture-password",PUBLIC_RFC_SECRET)
        self.repo.set_state("recovery_config_"+self.account,{"enabled":True})
        now=[1000.0]
        recovery=Recovery(self.repo,self.vault,lambda:now[0])
        payload={"accountId":self.account,"clientId":self.client,"url":"https://auth.openai.com/log-in","phase":"email"}
        self.assertNotIn("value",recovery.action({**payload,"url":"https://auth.openai.com.evil.example/log-in"}))
        self.assertNotIn("value",recovery.action({**payload,"clientId":"wrong"}))
        self.assertNotIn("value",recovery.action({**payload,"phase":"password"}))
        self.assertEqual(recovery.action(payload)["value"],"test@example.com")
        self.assertNotIn("value",recovery.action(payload))
        self.assertEqual(recovery.action({**payload,"phase":"password"})["value"],"fixture-password")
        self.assertIn("value",recovery.action({**payload,"phase":"totp"}))
        now[0]+=190
        self.assertIn("value",recovery.action(payload))
        now[0]+=190
        self.assertNotIn("value",recovery.action(payload))
        self.assertEqual(recovery.action({**payload,"phase":"challenge"})["status"],"REQUIERE_INTERVENCION")
        now[0]+=3600
        self.assertNotIn("value",recovery.action(payload))

    def test_recovery_rejects_another_accounts_credentials_in_every_login_phase(self):
        self.vault.save(self.account,"other@example.com","fixture-password",PUBLIC_RFC_SECRET)
        self.repo.set_state("recovery_config_"+self.account,{"enabled":True})
        recovery=Recovery(self.repo,self.vault,lambda:1000.0)
        payload={"accountId":self.account,"clientId":self.client,"url":"https://auth.openai.com/log-in"}
        for phase,steps in [("email",[]),("password",["email"]),("totp",["email","password"])]:
            with self.subTest(phase=phase):
                state={"attempts":[990.0],"until":1170.0,"steps":steps,"status":"RECONECTANDO"}
                self.repo.set_state("recovery_"+self.account,state)
                with patch("core.recovery.current_totp") as generate_code:
                    result=recovery.action({**payload,"phase":phase})
                self.assertEqual(result,{"status":"REQUIERE_INTERVENCION"})
                generate_code.assert_not_called()
                self.assertEqual(self.repo.state("recovery_"+self.account),state)

    def test_expiring_code_is_not_submitted(self):
        self.vault.save(self.account,"test@example.com","fixture-password",PUBLIC_RFC_SECRET)
        self.repo.set_state("recovery_config_"+self.account,{"enabled":True})
        r=Recovery(self.repo,self.vault,lambda:119.0)
        p={"accountId":self.account,"clientId":self.client,"url":"https://auth.openai.com/log-in","phase":"email"}
        r.action(p);r.action({**p,"phase":"password"})
        self.assertEqual(r.action({**p,"phase":"totp"})["retryAt"],121)

    def test_monitor_resumes_without_erasing_previous_sessions(self):
        provider=BrowserProvider(self.repo)
        payload={"accountId":self.account,"clientId":self.client,"url":"https://chatgpt.com/settings/security?view=sessions","timezone":"America/Lima",
                 "rows":[{"service":"ChatGPT Web","device":"Computer","os":"windows","sourceTime":"5 dic 2026 a las 12:01","location":"Lima","current":True}]}
        with patch("core.browser_provider.utc_now",return_value="2026-12-05T18:00:00Z"):provider.ingest(payload)
        with patch("core.browser_provider.utc_now",return_value="2026-12-05T18:00:03Z"):provider.ingest(payload)
        self.assertEqual(len(self.repo.browser_state(self.account)["sessions"]),1)
        provider.ingest({**payload,"error":"signed_out"})
        self.assertEqual(len(self.repo.browser_state(self.account)["sessions"]),1)
        self.repo.set_state("recovery_"+self.account,{"status":"RECONECTANDO"})
        with patch("core.browser_provider.utc_now",return_value="2026-12-05T18:10:00Z"):provider.ingest(payload)
        with patch("core.browser_provider.utc_now",return_value="2026-12-05T18:10:03Z"):provider.ingest(payload)
        self.assertEqual(self.repo.state("recovery_"+self.account)["status"],"RECUPERADA")
        self.assertEqual(len([e for e in self.repo.events() if e["eventType"]=="referencia_inicial"]),1)
        self.assertEqual(source_date("5 dic 2026 a las 12:01","America/Lima"),"2026-12-05T17:01:00Z")

if __name__=="__main__":unittest.main()
