import os
import tempfile
import unittest
from unittest.mock import patch


class GuiSmokeTest(unittest.TestCase):
    def test_all_admin_sections_render_with_isolated_test_data(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ,{"GSO_DATA_DIR":directory}):
            from app import App,SECTIONS
            application=App()
            application.withdraw()
            try:
                aid=application.repo.save_account({"alias":"CUENTA SIMULADA","email":"test@example.com"})
                application.repo.event({"accountId":aid,"eventType":"prueba_simulada","simulated":True})
                for section in SECTIONS:
                    application.show(section)
                    application.update_idletasks()
                self.assertEqual(len(application.repo.accounts()),1)
            finally:application.destroy()


if __name__=="__main__":unittest.main()
