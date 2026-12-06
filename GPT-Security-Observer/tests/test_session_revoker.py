import unittest
from types import SimpleNamespace
from unittest.mock import Mock
from core.session_revoker import find_close_target,request_individual_logout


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
