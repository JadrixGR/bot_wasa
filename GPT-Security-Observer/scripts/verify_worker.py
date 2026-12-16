"""Reject a stale PyInstaller worker before it can enter an installer."""
from pathlib import Path
import argparse
import importlib
import marshal
import sys
import types
import unittest

from PyInstaller.archive.readers import CArchiveReader


def code_signature(code):
    # PyInstaller rewrites filenames. Source locations are not behavior, but
    # bytecode, nested functions and every constant must match the checkout.
    def constant(value):
        if isinstance(value, types.CodeType):
            return code_signature(value)
        if isinstance(value, tuple):
            return tuple(constant(item) for item in value)
        return value

    return (code.co_code, tuple(constant(item) for item in code.co_consts),
            code.co_names, code.co_varnames, code.co_freevars, code.co_cellvars,
            code.co_argcount, code.co_posonlyargcount, code.co_kwonlyargcount,
            code.co_flags, code.co_exceptiontable)


def verify(executable, source_root):
    archive = CArchiveReader(str(executable))
    names = [name for name in archive.toc if name.endswith('.pyz')]
    if len(names) != 1:
        raise ValueError('El ejecutable no contiene un archivo Python reconocible.')
    pyz = archive.open_embedded_archive(names[0])
    modules = sorted(name for name in pyz.toc if name == 'core' or name.startswith('core.'))
    if 'core.native_browser' not in modules or 'core.observer_service' not in modules:
        raise ValueError('Faltan módulos obligatorios del observador.')
    stale = []
    for name in modules:
        source = source_root.joinpath(*name.split('.'))
        source = source / '__init__.py' if source.is_dir() else source.with_suffix('.py')
        if not source.is_file():
            raise ValueError('Módulo del ejecutable sin fuente local: ' + name)
        packed = pyz.extract(name)
        expected = compile(source.read_bytes(), packed.co_filename, 'exec', optimize=0)
        if code_signature(packed) != code_signature(expected):
            stale.append(name)
    entry = marshal.loads(archive.extract('observer'))
    expected = compile((source_root / 'observer.py').read_bytes(), entry.co_filename, 'exec', optimize=0)
    if code_signature(entry) != code_signature(expected):
        stale.append('observer')
    if stale:
        raise ValueError('El ejecutable contiene código desactualizado: ' + ', '.join(stale)
                         + '. Reconstruye con PyInstaller --clean antes de empaquetar.')
    print(f'Código incluido: {len(modules) + 1} módulos coinciden con las fuentes actuales.')
    return {name:pyz.extract(name) for name in ('core.browser_health','core.session_revoker','core.native_browser')}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('executable', type=Path)
    parser.add_argument('--test-browser', '--test-payment', dest='test_browser', action='store_true')
    args = parser.parse_args()
    try:
        root = Path(__file__).resolve().parents[1]
        bundled = verify(args.executable, root)
        if args.test_browser:
            # Exercise the code actually shipped, not a source-only stand-in.
            # These tests use fake accessibility nodes; no real browser opens.
            sys.path.insert(0, str(root))
            for name, code in bundled.items():
                module = importlib.import_module(name)
                exec(code, module.__dict__)
            suite = unittest.TestSuite(unittest.defaultTestLoader.discover(str(root / 'tests'), pattern=pattern)
                for pattern in ('test_payment_notice.py','test_browser_health.py','test_session_revoker.py','test_requested_reads.py'))
            if not unittest.TextTestRunner(verbosity=1).run(suite).wasSuccessful():
                parser.exit(1, 'Fallaron las pruebas del módulo incluido en el ejecutable.\n')
    except (ValueError, KeyError, OSError) as error:
        parser.exit(1, str(error) + '\n')
