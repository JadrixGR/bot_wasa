import unittest
from types import SimpleNamespace
from unittest.mock import Mock,patch
from core.session_revoker import SessionRevoker,find_close_target,request_individual_logout


class Element:
    def __init__(self,kind,name="",children=()):
        self.element_info=SimpleNamespace(control_type=kind,name=name)
        self.children=list(children)
        for child in children:child.owner=self
    def parent(self):return self.owner
    def window_text(self):return self.element_info.name
    def is_enabled(self):return True
    def descendants(self,control_type=None):
        return [node for child in self.children for node in [child]+child.descendants_all() if control_type is None or node.element_info.control_type==control_type]
    def descendants_all(self):return [node for child in self.children for node in [child]+child.descendants_all()]


class RevokerTests(unittest.TestCase):
    def blocked_fixture(self):
        row={"service":"ChatGPT Android App","device":"CRT-LX3","os":"android","sourceTime":"5 dic 2026 a las 11:53 p.m.",
             "current":False,"ambiguousIdentity":True,"fingerprint":"a"*64}
        buttons=[];groups=[]
        for current in (True,False,False):
            button=Element("Button","Cerrar sesión");buttons.append(button)
            texts=[Element("Text",row[k]) for k in ("service","device","os","sourceTime")]
            if current:texts.append(Element("Text","Sesión actual"))
            groups.append(Element("Group",children=texts+[button]))
        document=Element("Document",children=groups)
        repo=Mock();repo.directory="fixture-directory";repo.events.return_value=[];repo.state.return_value={}
        repo.accounts.return_value=[{"id":"account1","enabled":True,"deleted":False}]
        repo.browser_state.return_value={"status":"OBSERVANDO","candidate":"fixture","capturedAt":"2026-12-06T15:00:00Z",
                                         "rows":[{**row,"current":True,"fingerprint":"c"*64},row,{**row,"fingerprint":"b"*64}]}
        job={"id":"job1","accountId":"account1","sessionKey":row["fingerprint"],"reason":"blocked_device","blockedDevice":"crt-lx3"}
        permission={**job,"allowed":True,"validUntil":9999999999999}
        client=Mock()
        def request(method,route,data=None):
            if route=="revocations":return {"jobs":[job]}
            if route.endswith("/claim"):return permission
            if route=="events":return {"accepted":[e["id"] for e in data["events"]]}
            return {"ok":True}
        client.request.side_effect=request
        return document,row,buttons,repo,client,job,permission

    def run_revoker(self,document,repo,client,should_continue=None):
        with patch("core.session_revoker.Vault") as vault,patch("core.session_revoker.RenderClient",return_value=client),patch("core.session_revoker.request_individual_logout",return_value=True) as logout:
            vault.return_value.get.return_value={"token":"fixture-only"}
            result=SessionRevoker(repo,should_continue=should_continue).check(document,"account1")
        return result,logout

    def test_duplicate_blacklisted_model_can_select_only_a_noncurrent_matching_row(self):
        document,row,buttons,*_=self.blocked_fixture()
        self.assertIsNone(find_close_target(document,row),"expiry still refuses ambiguous rows")
        self.assertIs(find_close_target(document,row,allow_matching_duplicates=True),buttons[1])
        self.assertIsNone(find_close_target(document,{**row,"current":True},allow_matching_duplicates=True))
        self.assertIsNone(find_close_target(document,{**row,"device":"23100RN82L"},allow_matching_duplicates=True))

    def test_blacklist_job_uploads_new_evidence_then_claims_and_requests_a_fresh_read(self):
        document,row,buttons,repo,client,job,permission=self.blocked_fixture()
        repo.events.side_effect=[[{"id":"event1"}],[]]
        result,logout=self.run_revoker(document,repo,client)
        self.assertIs(result,True)
        self.assertTrue(logout.call_args.kwargs["allow_matching_duplicates"])
        self.assertEqual(logout.call_args.args[1]["device"],"CRT-LX3")
        routes=[call.args[1] for call in client.request.call_args_list]
        self.assertEqual(routes,["events","snapshots","revocations","revocations/job1/claim","revocations/job1/result"])
        snapshot=client.request.call_args_list[1].args[2]["snapshots"][0]
        self.assertEqual(snapshot["sessions"][1]["device"],"CRT-LX3")
        repo.acknowledge.assert_called_once_with(["event1"])
        self.assertEqual(client.request.call_args_list[-1].args[2],{"state":"awaiting_confirmation"})
        repo.set_state.assert_any_call("sync_now",True)

    def test_wrong_model_current_session_and_unconfirmed_claim_never_close(self):
        changes=[("job",{"blockedDevice":"23100RN82L"}),("job",{"blockedDevice":"CRT-LX3 EXTRA"}),
                 ("job",{"sessionKey":"c"*64}),
                 ("permission",{"blockedDevice":"23100RN82L"}),("permission",{"reason":"membership_expired"}),
                 ("permission",{"accountId":"another"}),("permission",{"sessionKey":"b"*64})]
        for target,update in changes:
            with self.subTest(target=target,update=update):
                document,row,buttons,repo,client,job,permission=self.blocked_fixture()
                (job if target=="job" else permission).update(update)
                result,logout=self.run_revoker(document,repo,client)
                self.assertIsNone(result)
                logout.assert_not_called()
                self.assertTrue(any(call.args[1].endswith("/result") and call.args[2]=={"state":"review"} for call in client.request.call_args_list))

    def test_unrecognized_access_uses_existing_individual_close_protocol_without_duplicate_selection(self):
        document,row,buttons,repo,client,job,permission=self.blocked_fixture()
        document.children=document.children[:2]
        row["ambiguousIdentity"]=False
        repo.browser_state.return_value["rows"]=repo.browser_state.return_value["rows"][:2]
        for item in (job,permission):
            item["reason"]="unrecognized_access"
            item.pop("blockedDevice")
        result,logout=self.run_revoker(document,repo,client)
        self.assertTrue(result)
        self.assertFalse(logout.call_args.kwargs["allow_matching_duplicates"])
        self.assertEqual(logout.call_args.args[1]["fingerprint"],job["sessionKey"])
        self.assertEqual(client.request.call_args_list[-1].args[2],{"state":"awaiting_confirmation"})

    def test_expiry_still_refuses_duplicates_and_invalid_ack_keeps_queue(self):
        document,row,buttons,repo,client,job,permission=self.blocked_fixture()
        job.pop("reason");job.pop("blockedDevice");permission.pop("reason");permission.pop("blockedDevice")
        result,logout=self.run_revoker(document,repo,client)
        self.assertIsNone(result);logout.assert_not_called()
        self.assertFalse(any(call.args[1].endswith("/claim") for call in client.request.call_args_list))
        repo.events.return_value=[{"id":"known"}]
        client.request.reset_mock();client.request.side_effect=lambda *args:{"accepted":["unknown"]}
        with self.assertRaises(ValueError):SessionRevoker(repo).synchronize_current_read(client,"account1",repo.browser_state.return_value)
        repo.acknowledge.assert_not_called()
        self.assertEqual(client.request.call_count,1)

    def test_stop_disabled_account_or_worker_cancellation_during_claim_never_invoke(self):
        for cancel in ("stop","disabled","deleted","worker"):
            with self.subTest(cancel=cancel):
                document,row,buttons,repo,client,job,permission=self.blocked_fixture()
                flags={"stop":False,"worker":True}
                repo.state.side_effect=lambda key,default=None:flags["stop"] if key=="stop" else {}
                original_request=client.request.side_effect
                def request(method,route,data=None):
                    if route.endswith("/claim"):
                        if cancel=="stop":flags["stop"]=True
                        elif cancel=="worker":flags["worker"]=False
                        elif cancel=="disabled":repo.accounts.return_value[0]["enabled"]=False
                        else:repo.accounts.return_value[0]["deleted"]=True
                    return original_request(method,route,data)
                client.request.side_effect=request
                result,logout=self.run_revoker(document,repo,client,should_continue=lambda aid:flags["worker"])
                self.assertIsNone(result)
                logout.assert_not_called()
                self.assertFalse(any(call.args[1].endswith("/result") for call in client.request.call_args_list))

    def test_stop_or_disable_between_dialog_open_and_confirmation_does_not_confirm(self):
        for cancel in ("stop","disabled"):
            with self.subTest(cancel=cancel):
                document,row,target,confirm=self.fixture_dialog()
                repo=Mock();flags={"stop":False};account={"id":"account1","enabled":True,"deleted":False}
                repo.state.side_effect=lambda key,default=None:flags["stop"] if key=="stop" else default
                repo.accounts.return_value=[account]
                revoker=SessionRevoker(repo)
                def pause(_):
                    if cancel=="stop":flags["stop"]=True
                    else:account["enabled"]=False
                self.assertFalse(request_individual_logout(document,row,valid=lambda:revoker.can_act("account1"),pause=pause))
                target.iface_invoke.Invoke.assert_called_once()
                confirm.iface_invoke.Invoke.assert_not_called()

    def fixture_dialog(self,extra=""):
        row={"service":"ChatGPT Web","device":"Computer","os":"windows","sourceTime":"5 dic 2026 a las 11:53 p.m.","current":False}
        target=Element("Button","Cerrar sesión");target.iface_invoke=Mock()
        confirm=Element("Button","Cerrar sesión");confirm.iface_invoke=Mock()
        document=Element("Document",children=[Element("Text",row[k]) for k in ("service","device","os","sourceTime")]+[target])
        window=Element("Window",children=[document]);target.top_level_parent=lambda:window
        dialog=Element("Group",children=[Element("Text","¿Cerrar sesión?"),Element("Text",extra),Element("Button","Cancelar"),confirm])
        def open_dialog():dialog.owner=window;window.children.append(dialog)
        target.iface_invoke.Invoke.side_effect=open_dialog
        return document,row,target,confirm

    def test_confirms_only_individual_dialog_after_selecting_exact_row(self):
        document,row,target,confirm=self.fixture_dialog()
        self.assertTrue(request_individual_logout(document,row,pause=lambda _:None))
        target.iface_invoke.Invoke.assert_called_once()
        confirm.iface_invoke.Invoke.assert_called_once()

    def chrome_dialog(self,kind="Window",trusted=False,button="Log out",extra="",*,title="Log out?",detail=None,echo=False):
        row={"service":"ChatGPT Web","device":"Computer","os":"windows",
             "sourceTime":"Dec 17, 2026 at 11:12 AM","current":False}
        if trusted:row.update(service="ChatGPT Android App",os="android",device="TestPhone")
        target=Element("Button","Log out");target.iface_invoke=Mock()
        confirm=Element("Button",button);confirm.iface_invoke=Mock()
        others=[]
        def other(index):
            b=Element("Button","Log out");b.iface_invoke=Mock();others.append(b)
            return Element("Group",children=[Element("Text","ChatGPT Web"),
                Element("Text",f"Computer · windows · Dec 16, 2026 at {index}:01 PM"),
                Element("Text","Current session" if index==1 else ""),b])
        listing=Element("Group",children=[other(1),Element("Text",row["service"]),
            Element("Text",f'{row["device"]} · {row["os"]} · {row["sourceTime"]} · Lima'),
            Element("Text","Trusted device" if trusted else ""),target]+[other(i) for i in range(2,42)])
        doc=Element("Document",children=[listing])
        win=Element("Window",children=[doc]);target.top_level_parent=lambda:win
        close=Element("Button","Close dialog");close.iface_invoke=Mock()
        cancel=Element("Button","Cancel");cancel.iface_invoke=Mock()
        body="This will immediately log out from your account. You’ll need to log in again to access your account on that device."
        heading=Element("Heading",title,[Element("Text",title)] if echo else [])
        modal=[heading,close,Element("Text",body if detail is None else detail),Element("Text",extra)]
        if kind=="flat":modal.extend([cancel,confirm])
        else:modal=[Element(kind,children=modal+[Element("Group",children=[cancel,confirm])])]
        def show():
            for node in modal:
                node.owner=doc;doc.children.append(node)
        target.iface_invoke.Invoke.side_effect=show
        return listing,doc,row,confirm,[close,cancel,*others]

    def test_real_chrome_modal_with_repeat_buttons_and_close_icon(self):
        for kind in ("Window","Group","flat"):
            with self.subTest(kind=kind):
                root,doc,row,submit,other=self.chrome_dialog(kind)
                check=Mock(return_value=True)
                self.assertTrue(request_individual_logout(root,row,pause=lambda _:None,dialog_root=doc,recheck=check))
                check.assert_called_once()
                submit.iface_invoke.Invoke.assert_called_once()
                for button in other:button.iface_invoke.Invoke.assert_not_called()

    def test_trusted_logout_requires_badge_on_matched_row_and_individual_action(self):
        for badge,button,extra,expected in (
            (True,"Log out and remove","Remove this device from your trusted devices.",True),
            (True,"Cerrar sesión y eliminar","Se quitará de tus dispositivos de confianza.",True),
            (False,"Log out and remove","",False),
            (True,"Remove","",False),
            (True,"Log out and remove","Remove all trusted devices",False),
            (True,"Log out of all devices","",False)):
            with self.subTest(button=button,badge=badge,extra=extra):
                root,doc,row,submit,other=self.chrome_dialog("Group",badge,button,extra)
                self.assertEqual(request_individual_logout(root,row,pause=lambda _:None,dialog_root=doc),expected)
                self.assertEqual(submit.iface_invoke.Invoke.call_count,int(expected))
                for b in other:b.iface_invoke.Invoke.assert_not_called()

    def test_trusted_device_title_with_short_log_out_button(self):
        title="Log out and remove trusted device?"
        detail=("This will log out the device and remove it from your trusted devices. "
                "The device will no longer receive push notifications or be used to unlock your account.")
        for kind in ("Window","Group","flat"):
            for badge,extra,allowed in ((True,"",True),(False,"",False),
                    (True,"Log out of all devices",False),(True,"Remove trusted devices",False),
                    (True,"Current session",False),(True,"ChatGPT iOS App",False)):
                with self.subTest(kind=kind,badge=badge,extra=extra):
                    root,doc,row,submit,others=self.chrome_dialog(kind,badge,"Log out",extra,title=title,detail=detail)
                    recheck=Mock(return_value=True)
                    self.assertEqual(request_individual_logout(root,row,dialog_root=doc,pause=lambda _:None,recheck=recheck),allowed)
                    self.assertEqual(recheck.call_count,int(allowed))
                    self.assertEqual(submit.iface_invoke.Invoke.call_count,int(allowed))
                    for b in others:b.iface_invoke.Invoke.assert_not_called()

    def test_flat_trusted_confirmation_is_bound_to_the_selected_device(self):
        for title,body,button in (
            ("Log out?","This will log you out on that device and remove it from your trusted devices.","Log out and remove"),
            ("Log out and remove trusted device?","This device will be removed from your trusted devices.","Log out and remove"),
            ("¿Cerrar sesión y eliminar?","Se quitará este dispositivo de tus dispositivos de confianza.","Cerrar sesión y eliminar")):
            with self.subTest(title=title):
                root,doc,row,submit,other=self.chrome_dialog("flat",True,button,title=title,detail=body)
                recheck=Mock(return_value=True)
                self.assertTrue(request_individual_logout(root,row,dialog_root=doc,pause=lambda _:None,recheck=recheck))
                recheck.assert_called_once()
                submit.iface_invoke.Invoke.assert_called_once()
                for b in other:b.iface_invoke.Invoke.assert_not_called()

    def test_short_trusted_heading_may_have_a_repeated_accessible_caption(self):
        title="Log out and remove trusted device?"
        root,doc,row,submit,other=self.chrome_dialog("flat",True,title=title,echo=True,
            detail="This will log out the device and remove it from your trusted devices.")
        self.assertTrue(request_individual_logout(root,row,dialog_root=doc,pause=lambda _:None))
        submit.iface_invoke.Invoke.assert_called_once()
        for b in other:b.iface_invoke.Invoke.assert_not_called()

    def test_flat_trusted_confirmation_refuses_unsafe_or_ambiguous_actions(self):
        for mode in ("bulk","current","wrong_device","no_badge","list_only","other_action","renewed","stale","two_cancel"):
            with self.subTest(mode=mode):
                extra={"bulk":"Log out of all trusted devices","current":"Current session",
                       "wrong_device":"AnotherPhone · android · Dec 17, 2026 at 11:12 AM"}.get(mode,"")
                root,doc,row,submit,other=self.chrome_dialog("flat",mode!="no_badge",
                    "Remove" if mode=="other_action" else "Log out and remove",extra,
                    detail="Trusted devices" if mode=="list_only" else "This will log you out of this device and remove it from trusted devices.")
                if mode=="two_cancel":
                    duplicate=Element("Button","Cancel");duplicate.owner=doc;doc.children.append(duplicate)
                def recheck():
                    if mode=="stale":doc.children.pop()
                    return mode!="renewed"
                self.assertFalse(request_individual_logout(root,row,dialog_root=doc,pause=lambda _:None,recheck=recheck))
                submit.iface_invoke.Invoke.assert_not_called()
                for b in other:b.iface_invoke.Invoke.assert_not_called()

    def test_no_submit_after_renewal_or_dialog_change(self):
        for change in ("renewal","replacement","bulk"):
            with self.subTest(change=change):
                root,doc,row,submit,other=self.chrome_dialog("flat" if change=="bulk" else "Window",
                    extra="Log out of all sessions" if change=="bulk" else "")
                def check():
                    if change=="replacement":doc.children.pop()
                    return change!="renewal"
                self.assertFalse(request_individual_logout(root,row,pause=lambda _:None,dialog_root=doc,recheck=check))
                submit.iface_invoke.Invoke.assert_not_called()

    def test_both_reasons_recheck_live_permission_and_reload_on_ui_failure(self):
        for reason in ("unrecognized_access",None):
            with self.subTest(reason=reason):
                document,row,buttons,repo,client,job,permission=self.blocked_fixture()
                document.children=document.children[:2]
                row["ambiguousIdentity"]=False
                for item in (job,permission):
                    item.pop("blockedDevice");item["reason"]=reason
                permission["attempt"]=1
                def try_submit(*args,**kwargs):
                    self.assertFalse(kwargs["recheck"]())
                    kwargs["diagnostic"]["outcome"]="permission_expired"
                    return False
                with patch("core.session_revoker.Vault") as vault,patch("core.session_revoker.RenderClient",return_value=client),patch("core.session_revoker.request_individual_logout",side_effect=try_submit):
                    vault.return_value.get.return_value={"token":"fixture-only"}
                    self.assertTrue(SessionRevoker(repo).check(document,"account1"))
                self.assertEqual(client.request.call_args_list[-2].args,("POST","revocations/job1/recheck",{"attempt":1}))
                self.assertEqual(client.request.call_args_list[-1].args[2],{"state":"awaiting_confirmation","attempt":1,"outcome":"permission_expired"})

    def test_delayed_individual_trusted_device_prompt_in_english_and_spanish(self):
        for prompt in ("Log out of this device?", "Log out of trusted device",
                       "Are you sure you want to log out of this session?",
                       "¿Cerrar sesión en este dispositivo de confianza?"):
            with self.subTest(prompt=prompt):
                document,row,target,confirm=self.fixture_dialog()
                window=target.top_level_parent()
                open_dialog=target.iface_invoke.Invoke.side_effect
                target.iface_invoke.Invoke.side_effect=None
                ticks=[]
                def pause(_):
                    ticks.append(1)
                    if len(ticks)==7:
                        open_dialog()
                        header=window.children[-1].children[0]
                        header.element_info.control_type="Heading"
                        header.element_info.name=prompt
                        confirm.element_info.name="Log out"
                self.assertTrue(request_individual_logout(document,row,pause=pause))
                confirm.iface_invoke.Invoke.assert_called_once()

    def test_no_action_is_reported_for_unchanged_row_or_an_unrelated_confirmation(self):
        for mode in ("no_modal","previous","unknown","global"):
            with self.subTest(mode=mode):
                document,row,target,confirm=self.fixture_dialog()
                window=target.top_level_parent()
                open_dialog=target.iface_invoke.Invoke.side_effect
                if mode=="no_modal":target.iface_invoke.Invoke.side_effect=None
                elif mode=="previous":open_dialog()
                else:
                    def prompt():
                        open_dialog()
                        window.children[-1].children[0].element_info.name=(
                            "Log out of all devices?" if mode=="global" else "Delete?")
                    target.iface_invoke.Invoke.side_effect=prompt
                self.assertFalse(request_individual_logout(document,row,pause=lambda _:None))
                if mode=="previous":target.iface_invoke.Invoke.assert_not_called()
                confirm.iface_invoke.Invoke.assert_not_called()

    def test_direct_individual_logout_still_needs_server_verification(self):
        document,row,target,confirm=self.fixture_dialog()
        target.iface_invoke.Invoke.side_effect=lambda:document.children.remove(target)
        self.assertTrue(request_individual_logout(document,row,pause=lambda _:None))
        confirm.iface_invoke.Invoke.assert_not_called()

    def test_no_orders_no_ui_scans(self):
        document,row,buttons,repo,client,job,permission=self.blocked_fixture()
        client.request.side_effect=lambda *args:{"jobs":[]}
        with patch("core.session_revoker.find_close_target") as scan:
            self.run_revoker(document,repo,client)
        scan.assert_not_called()
        self.assertEqual(client.request.call_args_list[0].args[2]["snapshots"][0]["closeVersion"],3)
        self.assertTrue(client.request.call_args_list[0].args[2]["snapshots"][0]["shortTrustedLogout"])

    def test_never_confirms_all_devices_or_an_expired_permission(self):
        document,row,target,confirm=self.fixture_dialog("Cerrar sesión en todos los dispositivos")
        self.assertFalse(request_individual_logout(document,row,pause=lambda _:None))
        confirm.iface_invoke.Invoke.assert_not_called()
        document,row,target,confirm=self.fixture_dialog()
        validity=iter([True,False])
        self.assertFalse(request_individual_logout(document,row,valid=lambda:next(validity),pause=lambda _:None))
        confirm.iface_invoke.Invoke.assert_not_called()

    def test_selects_only_the_exact_noncurrent_unique_row(self):
        target=Element("Button","Cerrar sesión")
        row={"service":"ChatGPT Web","device":"Computer","os":"windows","sourceTime":"5 dic 2026 a las 11:53 p.m.","current":False}
        data=[Element("Text",row[k]) for k in ("service","device","os","sourceTime")]
        current=Element("Group",children=[Element("Text","ChatGPT Web"),Element("Text","Sesión actual"),Element("Button","Cerrar sesión")])
        document=Element("Document",children=[current,Element("Group",children=data+[target])])
        self.assertIs(find_close_target(document,row),target)
        self.assertIsNone(find_close_target(document,{**row,"current":True}))
        self.assertIsNone(find_close_target(document,{**row,"ambiguousIdentity":True}))
        self.assertIsNone(find_close_target(document,{**row,"sourceTime":"6 dic 2026 a las 11:53 p.m."}))
        duplicate=Element("Group",children=[Element("Text",row[k]) for k in ("service","device","os","sourceTime")]+[Element("Button","Cerrar sesión")])
        duplicate.owner=document;document.children.append(duplicate)
        self.assertIsNone(find_close_target(document,row))


if __name__=="__main__":unittest.main()
