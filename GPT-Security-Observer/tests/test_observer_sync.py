import tempfile
import unittest
from datetime import datetime,timedelta,timezone
from unittest.mock import Mock
from core.repository import Repository
from core.observer_service import ObserverService


class SyncTests(unittest.TestCase):
    def test_disabled_and_archived_sqlite_flags_are_sent_as_false_booleans(self):
        with tempfile.TemporaryDirectory() as directory:
            repo=Repository(directory)
            enabled=repo.save_account({"alias":"Activa"})
            disabled=repo.save_account({"alias":"Desactivada","enabled":False})
            archived=repo.save_account({"alias":"Archivada"});repo.delete_account(archived)
            client=Mock();client.request.return_value={"ok":True}
            ObserverService(repo,Mock(),lambda *_:client).synchronize()
            payload=next(call.args[2] for call in client.request.call_args_list if call.args[1]=="accounts")
            flags={a["id"]:a["enabled"] for a in payload["accounts"]}
            self.assertIs(flags[enabled],True)
            self.assertIs(flags[disabled],False)
            self.assertIs(flags[archived],False)

    def test_offline_queue_survives_and_acknowledges_only_confirmed_events(self):
        with tempfile.TemporaryDirectory() as directory:
            repo=Repository(directory)
            aid=repo.save_account({"alias":"Cuenta simulada"})
            event_id=repo.event({"accountId":aid,"eventType":"revision_manual","simulated":True})
            client=Mock();client.request.side_effect=ConnectionError("offline")
            service=ObserverService(repo,Mock(),lambda *_:client)
            with self.assertRaises(ConnectionError):service.synchronize()
            self.assertEqual(repo.events(pending=True)[0]["id"],event_id)
            calls=[]
            def request(method,route,data=None):
                calls.append(route)
                return {"accepted":[event_id]} if route=="events" else {"ok":True}
            client.request.side_effect=request
            service.synchronize()
            self.assertEqual(repo.events(pending=True),[])
            self.assertLess(calls.index("heartbeat"),calls.index("events"))
            self.assertIn("snapshots",calls)
            self.assertEqual(repo.state("connection"),"CONECTADO")

    def test_retention_keeps_unsent_events(self):
        with tempfile.TemporaryDirectory() as directory:
            repo=Repository(directory);aid=repo.save_account({"alias":"Simulada"})
            old=(datetime.now(timezone.utc)-timedelta(days=200)).isoformat()
            saved=repo.event({"accountId":aid,"detectedAt":old,"eventType":"enviado","simulated":True})
            pending=repo.event({"accountId":aid,"detectedAt":old,"eventType":"pendiente","simulated":True})
            repo.acknowledge([saved]);repo.prune()
            self.assertEqual([e["id"] for e in repo.events()],[pending])


if __name__=="__main__":unittest.main()
