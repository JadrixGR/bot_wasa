"""Bounded recovery for owned Chrome windows; no cookies or profiles are removed."""
import re
import threading
import time
from urllib.parse import urlsplit


def document_url(document):
    try:
        return str(document.iface_value.CurrentValue)
    except Exception:
        try:
            return str(document.legacy_properties().get('Value', ''))
        except Exception:
            return ''


def window_failure(window):
    """Inspect only settings, browser error documents, or Chrome's native sad tab."""
    documents = []
    for document in window.descendants(control_type='Document'):
        # A billing iframe must not hide the health of its official settings
        # page. Conversely an embedded official frame does not authorize an
        # unrelated top-level page.
        parent = document.parent()
        nested = False
        for _ in range(24):
            kind = parent.element_info.control_type
            if kind == 'Document':
                nested = True
                break
            if kind == 'Window':
                break
            parent = parent.parent()
        else:
            return 'foreign'
        if not nested:
            documents.append(document)
    for document in documents:
        url = urlsplit(document_url(document))
        if url.netloc == 'auth.openai.com' or url.netloc == 'chatgpt.com' and url.path == '/auth/login':
            return 'login'
        if url.scheme == 'https' and url.netloc == 'chatgpt.com' and url.path in {'/', '/auth/callback'}:
            return None
        allowed = (not url.geturl() or url.scheme == 'chrome-error' or
                   url.scheme == 'https' and url.netloc == 'chatgpt.com' and
                   url.path in {'/settings/security', '/settings/general-settings'})
        if not allowed:
            return 'foreign'
    roots = documents or [window]
    text = '\n'.join(node.window_text() for root in roots for node in root.descendants(control_type='Text'))
    if re.search(r'ERR_CERT_|ERR_SSL_|connection is not private|conexi[oó]n no es privada|'
                 r'Verify you are human|Verifique que es un ser humano|Just a moment|Un momento', text, re.I):
        return 'protected'
    crash = re.search(r'Aw,?\s*Snap!?|[¡]?Vaya[!.…]|[¡]?Oh, no[!.…]', text, re.I)
    memory = re.search(r'Out of Memory|Sin memoria|Memoria insuficiente|Not enough memory', text, re.I)
    if crash and memory:
        return 'memory'
    if crash and re.search(r'Something went wrong while displaying|problema al (?:mostrar|cargar)|'
                           r'Error code|C[oó]digo de error|STATUS_ACCESS_VIOLATION|RESULT_CODE_HUNG', text, re.I):
        return 'crash'
    if re.search(r'ERR_(?:INTERNET_DISCONNECTED|NETWORK_CHANGED|CONNECTION_(?:RESET|REFUSED|TIMED_OUT|CLOSED)|'
                 r'NAME_NOT_RESOLVED|TIMED_OUT)|DNS_PROBE_FINISHED_(?:NO_INTERNET|NXDOMAIN)', text):
        return 'network'
    return None


def reload_target(window):
    buttons = window.descendants(control_type='Button')
    toolbar = [b for b in buttons if getattr(b.element_info, 'automation_id', '') == 'view_1003' and b.is_enabled()]
    if len(toolbar) == 1:
        return toolbar[0]
    # Only called after an explicit Chrome crash/network error was recognized.
    named = [b for b in buttons if b.is_enabled() and
             re.fullmatch(r'Reload|Reload page|Recargar|Volver a cargar', b.element_info.name or '', re.I)]
    return named[0] if len(named) == 1 else None


class LoadGate:
    """Space expensive work across all accounts, without blocking worker threads."""
    def __init__(self, now=None, spacing=8):
        self.now = now or time.monotonic
        self.spacing = spacing
        self.next_at = 0
        self.lock = threading.Lock()

    def claim(self):
        with self.lock:
            now = self.now()
            if now < self.next_at:
                return False
            self.next_at = now + self.spacing
            return True


class BrowserHealth:
    def __init__(self, gate, now=None):
        self.gate, self.now = gate, now or time.monotonic
        self.failures = {}

    def healthy(self, account_id):
        self.failures.pop(account_id, None)

    def recover(self, account_id, window, reason, valid, diagnostic, memory_low=False):
        if reason in {'protected', 'foreign', 'login'} or not valid():
            return None
        now = self.now()
        state = self.failures.setdefault(account_id, {'next': now + (90 if reason == 'unavailable' else 0), 'attempts': 0})
        if now < state['next']:
            return None
        current = window_failure(window)
        if current in {'protected', 'foreign', 'login'}:
            return None
        if reason not in {'unavailable', 'incomplete'} and current != reason:
            return None
        target = reload_target(window)
        # Under pressure release only this failed observer window first; its
        # saved profile will be reused once enough memory is available again.
        restart = memory_low or state['attempts'] >= 2 or target is None
        if not valid() or not self.gate.claim():
            return None
        state['attempts'] += 1
        state['next'] = now + min(300, 15 * 2 ** min(state['attempts'], 5))
        try:
            if restart:
                if not valid() or window_failure(window) in {'protected', 'foreign', 'login'}:
                    return None
                window.close()
                diagnostic('Recuperación de Chrome: reabriendo el perfil afectado; sus datos se conservan')
                return 'restart'
            # Re-identify the target after validation; no stale button clicks.
            latest = reload_target(window)
            if latest is None or tuple(latest.element_info.runtime_id) != tuple(target.element_info.runtime_id) or not valid():
                return None
            latest.iface_invoke.Invoke()
            diagnostic('Recuperación de Chrome: página recargada; esperando una lectura válida')
            return 'reload'
        except Exception:
            diagnostic('La recuperación de Chrome no terminó; se reintentará de forma espaciada')
            return None


def memory_status():
    try:
        import psutil
        memory = psutil.virtual_memory()
        available_mb = int(memory.available / (1024 * 1024))
        return {'availableMB': available_mb, 'totalMB': int(memory.total / (1024 * 1024)),
                'percent': round(memory.percent, 1), 'low': memory.percent >= 95 or available_mb < 384}
    except Exception:
        return {'low': False, 'unknown': True}
