import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from scripts import collect_mfc_runtime as runtime


class RuntimePackagingTests(unittest.TestCase):
    def test_missing_or_modified_runtime_stops_before_signature_or_binary_loading(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with patch.object(runtime, "verify_microsoft_signatures") as verify, patch.object(runtime.pefile, "PE") as loader:
                with self.assertRaisesRegex(RuntimeError, "ausente o modificado"):
                    runtime.validate_runtime(root)
                (root / "mfc140u.dll").write_bytes(b"untrusted fixture")
                with self.assertRaisesRegex(RuntimeError, "ausente o modificado"):
                    runtime.validate_runtime(root)
                verify.assert_not_called()
                loader.assert_not_called()

    def test_invalid_microsoft_signature_is_fatal(self):
        with patch.object(runtime.subprocess, "run", return_value=SimpleNamespace(returncode=1)):
            with self.assertRaisesRegex(RuntimeError, "firma Microsoft"):
                runtime.verify_microsoft_signatures([Path("fixture-runtime.dll")])

    def test_wrong_architecture_and_unbundled_runtime_dependency_are_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in runtime.RUNTIME_SHA256:
                (root / name).write_bytes(b"public fixture")
            binary = Mock()
            for machine, dependencies, error in [(0xAA64, [], "x64"), (0x8664, [SimpleNamespace(dll=b"MSVCP140.dll")], "dependencia transitiva")]:
                with self.subTest(machine=machine):
                    binary.FILE_HEADER.Machine = machine
                    binary.DIRECTORY_ENTRY_IMPORT = dependencies
                    binary.DIRECTORY_ENTRY_DELAY_IMPORT = []
                    with patch.object(runtime, "sha256", side_effect=lambda path: runtime.RUNTIME_SHA256[path.name]), patch.object(runtime.pefile, "PE", return_value=binary), patch.object(runtime, "verify_microsoft_signatures") as verify:
                        with self.assertRaisesRegex(RuntimeError, error):
                            runtime.validate_runtime(root)
                        verify.assert_not_called()

    def test_invalid_cabinet_headers_do_not_create_extraction_payloads(self):
        self.assertEqual(list(runtime.cabinet_slices(b"fixture MSCF\0\0\0\0\xff\xff\xff\xff" + b"\0" * 100)), [])


if __name__ == "__main__":
    unittest.main()
