from urllib.parse import urlsplit
import re
import requests


def validate_url(value):
    url = str(value).strip().rstrip("/")
    parts = urlsplit(url)
    if parts.scheme != "https" or not parts.hostname or parts.username or parts.password or parts.query or parts.fragment or parts.path:
        raise ValueError("Usa la dirección HTTPS del servidor, sin rutas, usuario ni parámetros.")
    return url


class SyncError(Exception):
    pass


class RenderClient:
    def __init__(self, config, credential):
        self.url = validate_url(config["url"])
        if not credential or credential.get("url") != self.url:
            raise SyncError("Vincula este servidor desde Conexión con Render.")
        self.timeout = int(config["timeout_seconds"])
        self.session = requests.Session()
        self.session.headers.update({"Authorization": f"Bearer {credential['token']}", "Accept": "application/json"})

    def request(self, method, route, data=None):
        try:
            response = self.session.request(method, self.url + "/api/observer/" + route, json=data,
                                            timeout=self.timeout, allow_redirects=False)
            if response.status_code in {401, 403}:
                raise SyncError("Credencial vencida o revocada. Vuelve a vincular Render.")
            if not response.ok or response.is_redirect:
                raise SyncError(f"Render no aceptó la solicitud (HTTP {response.status_code}).")
            return response.json()
        except requests.RequestException:
            raise SyncError("No se pudo conectar con Render por HTTPS.") from None
        except ValueError:
            raise SyncError("Render devolvió una respuesta inválida.") from None

    @staticmethod
    def register(url, username, password, name, timeout=20, observer_id=None):
        url = validate_url(url)
        if observer_id and not re.fullmatch(r"[a-zA-Z0-9_-]{8,80}",str(observer_id)):
            raise SyncError("El identificador guardado no es válido. Revisa esta instalación.")
        with requests.Session() as session:
            response = session.post(url + "/api/auth/login", json={"username": username, "password": password}, timeout=timeout, allow_redirects=False)
            if response.status_code != 200 or response.json().get("user", {}).get("id") != "owner":
                raise SyncError("Se requiere la cuenta propietaria del panel de Render.")
            try:
                route = f"/{observer_id}/rotate" if observer_id else "/register"
                result = session.post(url + "/api/observer" + route, json={} if observer_id else {"name": name}, timeout=timeout, allow_redirects=False)
                if result.status_code != (200 if observer_id else 201):
                    raise SyncError("No se pudo recuperar la vinculación existente." if observer_id else "No se pudo registrar el observador.")
                catalog=[]
                try:
                    catalog_response=session.get(url+"/api/observer/catalog",timeout=timeout,allow_redirects=False)
                    if catalog_response.status_code==200:catalog=catalog_response.json()
                except (requests.RequestException,ValueError):pass
                return {**result.json(), "url": url, "catalog":catalog if isinstance(catalog,list) else []}
            finally:
                try:
                    session.post(url + "/api/auth/logout", timeout=timeout, allow_redirects=False)
                except requests.RequestException:
                    pass
