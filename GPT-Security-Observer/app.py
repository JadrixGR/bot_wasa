"""Administrador local. El observador es un proceso independiente."""
import json
import os
import subprocess
import sys
import threading
import time
import webbrowser
from datetime import datetime
from pathlib import Path
from tkinter import filedialog, messagebox, ttk
import customtkinter as ctk
from core.repository import Repository, STATES
from core.security import LoginVault, Vault
from core.render_client import RenderClient

ctk.set_appearance_mode("dark")
ctk.set_default_color_theme("dark-blue")
ROOT = Path(sys.executable).parent if getattr(sys, "frozen", False) else Path(__file__).parent
SECTIONS = ["Panel principal", "Cuentas registradas", "Monitor de seguridad", "Historial de eventos",
            "Notificaciones", "Conexión con Render", "Configuración", "Registros del sistema", "Bloqueos"]


class App(ctk.CTk):
    def __init__(self):
        super().__init__()
        self.repo = Repository()
        self.vault = LoginVault(self.repo.directory)
        self.title("GPT Security Observer · Administrador")
        self.geometry("1220x780")
        self.minsize(980, 650)
        self.configure(fg_color="#0b1020")
        self.grid_columnconfigure(1, weight=1)
        self.grid_rowconfigure(0, weight=1)
        side = ctk.CTkFrame(self, width=235, fg_color="#141b31", corner_radius=0)
        side.grid(row=0, column=0, sticky="nsew")
        ctk.CTkLabel(side, text="◈  GPT SECURITY", font=("Segoe UI", 21, "bold")).pack(padx=18, pady=(30, 2))
        ctk.CTkLabel(side, text="OBSERVER  ·  LOCAL", text_color="#9ca9c9").pack(pady=(0, 25))
        for section in SECTIONS:
            ctk.CTkButton(side, text=section, anchor="w", fg_color="transparent", hover_color="#303b60",
                          command=lambda s=section: self.show(s)).pack(fill="x", padx=13, pady=5)
        ctk.CTkLabel(side, text="Las credenciales permanecen\ncifradas en esta PC.", text_color="#a7b3d2").pack(side="bottom", pady=25)
        self.main = ctk.CTkFrame(self, fg_color="transparent")
        self.main.grid(row=0, column=1, padx=30, pady=25, sticky="nsew")
        style = ttk.Style()
        style.theme_use("clam")
        style.configure("Treeview", background="#151d34", foreground="#e4e9fb", fieldbackground="#151d34", rowheight=33)
        style.configure("Treeview.Heading", background="#283451", foreground="white", font=("Segoe UI", 10, "bold"))
        style.map("Treeview", background=[("selected", "#5945a5")])
        self.page = SECTIONS[0]
        self.tray = None
        self.protocol("WM_DELETE_WINDOW", self.on_close)
        self.show(self.page)
        self.after(5000,self.refresh_status)

    def refresh_status(self):
        if self.page in {"Panel principal","Monitor de seguridad"} and self.winfo_viewable():
            self.show(self.page)
        self.after(5000,self.refresh_status)

    def button(self, parent, text, command):
        b = ctk.CTkButton(parent, text=text, command=command, fg_color="#7356d9", hover_color="#8669eb")
        b.pack(side="left", padx=(0, 10), pady=8)
        return b

    def line(self, parent, text, muted=True):
        label=ctk.CTkLabel(parent, text=text, anchor="w", justify="left", wraplength=500,
                     text_color="#aab7d5" if muted else "#f2f4ff")
        label.pack(fill="x", pady=5)
        label.bind("<Configure>",lambda event:label.configure(wraplength=max(200,event.width-20)))

    def bar(self, parent=None):
        bar = ctk.CTkFrame(parent or self.main, fg_color="transparent")
        bar.pack(fill="x", pady=8)
        return bar

    def table(self, columns, rows, ids=None):
        frame = ctk.CTkFrame(self.main, fg_color="#151d34")
        frame.pack(fill="both", expand=True, pady=12)
        tree = ttk.Treeview(frame, columns=columns, show="headings", selectmode="browse")
        for col in columns:
            tree.heading(col, text=col)
            tree.column(col, width=130, minwidth=75)
        scroll = ttk.Scrollbar(frame, orient="vertical", command=tree.yview)
        tree.configure(yscrollcommand=scroll.set)
        scroll.pack(side="right", fill="y")
        tree.pack(fill="both", expand=True)
        for i, row in enumerate(rows): tree.insert("", "end", iid=str(ids[i]) if ids else str(i), values=row)
        return tree

    def show(self, page):
        self.page = page
        for child in self.main.winfo_children(): child.destroy()
        ctk.CTkLabel(self.main, text=page, font=("Segoe UI", 28, "bold"), anchor="w").pack(fill="x", pady=(0, 8))
        getattr(self, ["dashboard", "accounts", "monitor", "history", "notifications", "connection", "settings", "logs", "blocked_devices"][SECTIONS.index(page)])()

    def dashboard(self):
        alive = time.time() - self.repo.state("worker_seen", 0) < 20
        connection = self.repo.state("connection", "SIN CONFIGURAR")
        if connection == "CONECTADO":
            try:
                age = time.time() - datetime.fromisoformat(self.repo.state("last_sync", "").replace("Z", "+00:00")).timestamp()
            except (ValueError, TypeError):
                age = float("inf")
            if not alive or not 0 <= age < 180:
                connection = "SIN CONFIRMACIÓN RECIENTE"
        self.line(self.main, "Observador: " + ("EN EJECUCIÓN" if alive else "DETENIDO") + "     ·     Render: " + connection, False)
        accounts, events = self.repo.accounts(), self.repo.events()
        self.line(self.main, f"{len(accounts)} cuentas registradas   ·   {sum(bool(a['enabled']) for a in accounts)} habilitadas   ·   {self.repo.stats()['pending']} eventos pendientes")
        self.line(self.main, "Última sincronización: " + str(self.repo.state("last_sync", "Sin sincronizar")))
        b = self.bar()
        self.button(b, "Iniciar observador", self.start_worker)
        self.button(b, "Detener observador", lambda: self.repo.set_state("stop", True))
        self.button(b, "Sincronizar ahora", lambda: self.repo.set_state("sync_now", True))
        self.button(b, "Actualizar", lambda: self.show(self.page))
        self.table(["Cuenta", "Evento", "Estado", "Fecha UTC"], [[e["alias"], e["eventType"], e["state"], e["detectedAt"]] for e in events[:15]])

    def accounts(self):
        self.line(self.main, "Al iniciar el observador se abre un perfil exclusivo por cuenta habilitada. No requiere extensiones.")
        b = self.bar()
        self.button(b, "Agregar cuenta", lambda: self.account_dialog())
        self.button(b, "Editar", lambda: self.selected_account(self.account_dialog))
        self.button(b, "Recuperación local", lambda: self.selected_account(self.credentials_dialog))
        self.button(b, "Archivar", lambda: self.selected_account(self.archive))
        profile_bar=self.bar()
        self.button(profile_bar,"Ver navegador",lambda:self.selected_account(lambda a:self.repo.set_state("browser_visible_"+a["id"],True)))
        self.button(profile_bar,"Segundo plano",lambda:self.selected_account(lambda a:self.repo.set_state("browser_visible_"+a["id"],False)))
        accounts = self.repo.accounts()
        self.accounts_tree = self.table(["Alias", "Correo", "Comando del bot", "Monitoreo", "Recuperación"],
          [[a["alias"], a["email"], a["command"], "Activo" if a["enabled"] else "Desactivado", "Configurada" if self.vault.exists(a["id"]) else "Sin credenciales"] for a in accounts], [a["id"] for a in accounts])

    def selected_account(self, fn):
        ids = self.accounts_tree.selection()
        if not ids: return messagebox.showinfo("Selecciona una cuenta", "Selecciona una fila primero.")
        fn(next(a for a in self.repo.accounts() if a["id"] == ids[0]))

    def account_dialog(self, account=None):
        account = account or {}
        window = ctk.CTkToplevel(self); window.title("Cuenta del observador"); window.geometry("550x490"); window.transient(self); window.grab_set()
        fields = {}
        for key, label in [("alias", "Alias"), ("email", "Correo"), ("service", "Servicio"), ("command", "Comando del autenticador, por ejemplo /gpt01")]:
            self.line(window, label)
            fields[key] = ctk.CTkEntry(window, width=490)
            fields[key].pack(padx=25, pady=3)
            fields[key].insert(0, account.get(key, "ChatGPT Plus" if key == "service" else ""))
        enabled = ctk.BooleanVar(value=bool(account.get("enabled", True)))
        ctk.CTkCheckBox(window, text="Observar esta cuenta", variable=enabled).pack(pady=14)
        def save():
            try:
                self.repo.save_account({**{k: e.get() for k,e in fields.items()}, "enabled": enabled.get()}, account.get("id"))
                window.destroy(); self.show("Cuentas registradas")
            except Exception:
                messagebox.showerror("No se guardó", "Revisa el alias, el correo y el comando. El alias no debe repetirse.", parent=window)
        self.button(self.bar(window), "Guardar cuenta", save)

    def credentials_dialog(self, account):
        window = ctk.CTkToplevel(self); window.title("Recuperación local · " + account["alias"]); window.geometry("610x590"); window.transient(self); window.grab_set()
        self.line(window, "Solo se guardan cifradas con tu usuario de Windows. No se envían al bot ni a Render.")
        fields = {}
        for key, label in [("email", "Correo de inicio de sesión"), ("password", "Contraseña"), ("secret", "Clave permanente del autenticador (Base32)")]:
            self.line(window, label)
            fields[key] = ctk.CTkEntry(window, width=550, show="" if key == "email" else "●")
            fields[key].pack(padx=20, pady=6)
        fields["email"].insert(0, account["email"])
        enabled = ctk.BooleanVar(value=self.repo.state("recovery_config_" + account["id"], {}).get("enabled", False))
        ctk.CTkCheckBox(window, text="Permitir recuperación automática en el perfil vinculado", variable=enabled).pack(pady=20)
        self.line(window, "Máximo 2 intentos en 30 minutos. Los CAPTCHA, códigos por correo y aprobaciones externas requieren tu intervención.")
        self.line(window, "No se importan credenciales desde archivos ni se muestran las guardadas. Para cambiarlas, vuelve a escribirlas.")
        def save():
            try:
                if fields["password"].get() or fields["secret"].get():
                    self.vault.save(account["id"], fields["email"].get(), fields["password"].get(), fields["secret"].get())
                if enabled.get() and not self.vault.exists(account["id"]): raise ValueError()
                self.repo.set_state("recovery_config_" + account["id"], {"enabled":enabled.get()})
                self.repo.set_state("recovery_" + account["id"], {})
                self.repo.log("Configuración local de recuperación actualizada")
                for e in fields.values(): e.delete(0,"end")
                window.destroy(); self.show("Cuentas registradas")
            except Exception:
                messagebox.showerror("No se guardó", "Revisa correo, contraseña y clave Base32 permanente. No uses un código temporal.", parent=window)
        def forget():
            self.vault.remove(account["id"]); self.repo.set_state("recovery_config_" + account["id"], {"enabled":False}); window.destroy(); self.show("Cuentas registradas")
        b = self.bar(window); self.button(b, "Guardar cifrado", save); self.button(b, "Olvidar credenciales", forget)

    def archive(self, account):
        if messagebox.askyesno("Archivar cuenta", "Se detendrá su monitoreo. El historial se conserva. ¿Archivar?"):
            self.repo.delete_account(account["id"]); self.vault.remove(account["id"]); self.show("Cuentas registradas")

    def monitor(self):
        self.line(self.main, "Una fuente no disponible no significa que los clientes cerraron sesión. La hora visible puede tener precisión de un minuto.")
        self.button(self.bar(), "Actualizar lecturas", lambda:self.show(self.page))
        rows=[]
        for a in self.repo.accounts():
            s=self.repo.browser_state(a["id"]); recovery=self.repo.state("recovery_"+a["id"],{})
            status=s.get("status","SIN CONFIRMAR")
            if s.get("capturedAt"):
                from datetime import datetime
                if time.time()-datetime.fromisoformat(s["capturedAt"].replace("Z","+00:00")).timestamp()>300: status="SIN CONFIRMAR · lectura antigua"
            rows.append([a["alias"],status,len(s.get("sessions",[])),s.get("capturedAt","—"),recovery.get("status","—"),self.repo.state("browser_diagnostic_"+a["id"],"—")])
        self.table(["Cuenta", "Estado", "Sesiones", "Última lectura UTC", "Recuperación", "Detalle"],rows)

    def history(self):
        b=self.bar(); self.button(b,"Exportar JSON",self.export); self.button(b,"Importar JSON",self.import_events);self.button(b,"Registrar revisión",self.manual_event)
        self.line(self.main,"VERIFICADO requiere revisión manual de evidencia. Los eventos del navegador no prueban qué código se utilizó.")
        filters=self.bar();query=ctk.CTkEntry(filters,placeholder_text="Cuenta, fecha o dispositivo",width=270);query.pack(side="left",padx=5)
        state=ctk.CTkOptionMenu(filters,values=["Todos los estados"]+STATES);state.pack(side="left",padx=5)
        source=ctk.CTkOptionMenu(filters,values=["Todas las fuentes","browser","manual","import"]);source.pack(side="left",padx=5)
        tree=self.table(["Cuenta","Evento","Estado","Fuente","Fecha local","Sincronizado"],[])
        def refresh():
            from datetime import datetime
            from zoneinfo import ZoneInfo
            children=tree.get_children()
            if children:tree.delete(*children)
            q=query.get().strip().casefold()
            for e in self.repo.events(20000):
                date=datetime.fromisoformat((e["occurredAt"] or e["detectedAt"]).replace("Z","+00:00")).astimezone(ZoneInfo(self.repo.config()["timezone"])).strftime("%Y-%m-%d %H:%M:%S")
                if q and q not in " ".join([e["alias"],e["device"],e["os"],date]).casefold():continue
                if state.get()!="Todos los estados" and state.get()!=e["state"]:continue
                if source.get()!="Todas las fuentes" and source.get()!=e["source"]:continue
                tree.insert("","end",values=[e["alias"],e["eventType"],e["state"],e["source"],date,"Sí" if e["synced"] else "Pendiente"])
        query.bind("<KeyRelease>",lambda _:refresh());state.configure(command=lambda _:refresh());source.configure(command=lambda _:refresh());refresh()

    def manual_event(self):
        accounts=self.repo.accounts()
        if not accounts:return messagebox.showinfo("Cuenta requerida","Agrega una cuenta primero.")
        window=ctk.CTkToplevel(self);window.title("Revisión manual");window.geometry("620x680");window.transient(self);window.grab_set()
        account=ctk.CTkOptionMenu(window,values=[a["alias"] for a in accounts]);account.pack(pady=12)
        fields={}
        for key,label in [("eventType","Tipo de evento"),("occurredAt","Fecha local: AAAA-MM-DD HH:MM:SS (opcional)"),("device","Dispositivo"),("os","Sistema operativo"),("browser","Navegador"),("location","Ubicación aproximada")]:
            self.line(window,label);field=ctk.CTkEntry(window,width=540);field.pack();fields[key]=field
        fields["eventType"].insert(0,"revision_manual")
        state=ctk.CTkOptionMenu(window,values=STATES);state.set("PENDIENTE");state.pack(pady=10)
        reviewed=ctk.BooleanVar(value=False);ctk.CTkCheckBox(window,text="Revisé evidencia oficial de este evento",variable=reviewed).pack(pady=10)
        def save():
            try:
                from datetime import datetime
                from zoneinfo import ZoneInfo
                values={key:field.get() for key,field in fields.items()}
                if values["occurredAt"]:values["occurredAt"]=datetime.strptime(values["occurredAt"],"%Y-%m-%d %H:%M:%S").replace(tzinfo=ZoneInfo(self.repo.config()["timezone"])).isoformat()
                self.repo.event({**values,"accountId":next(a["id"] for a in accounts if a["alias"]==account.get()),"source":"manual","state":state.get(),"evidenceReviewed":reviewed.get()})
                window.destroy();self.show("Historial de eventos")
            except Exception:messagebox.showerror("Revisa el evento","Comprueba la fecha y la evidencia. No introduzcas contraseñas ni códigos.",parent=window)
        self.button(self.bar(window),"Guardar revisión",save)

    def export(self):
        filename=filedialog.asksaveasfilename(defaultextension=".json",filetypes=[("Eventos JSON","*.json")])
        if filename: Path(filename).write_text(json.dumps(self.repo.events(20000),ensure_ascii=False,indent=2),encoding="utf-8")

    def import_events(self):
        filename=filedialog.askopenfilename(filetypes=[("Eventos JSON","*.json")])
        if not filename:return
        processed=0
        try:
            data=json.loads(Path(filename).read_text(encoding="utf-8"))
            if not isinstance(data,list) or len(data)>1000:raise ValueError()
            for item in data:
                self.repo.event({**item,"source":"import","state":"SIN CONFIRMAR","evidenceReviewed":False})
                processed+=1
            self.show(self.page)
        except Exception:
            if processed:
                self.show(self.page)
                detail=f"Se procesaron {processed} de {len(data)} registros antes del error y se conservaron. Los registros restantes no se importaron."
            else:detail="No se importó ningún registro."
            messagebox.showerror("Importación incompleta",detail+" Revisa las cuentas, fechas con zona horaria y campos permitidos; puedes volver a importar sin duplicar los mismos eventos.")

    def notifications(self):
        self.line(self.main,"Las alertas salen únicamente del bot +51 918 511 721 hacia +51 921 444 991.",False)
        self.line(self.main,"La cola de envío está en Render. La PC debe estar vinculada y el bot autorizado conectado.")
        self.button(self.bar(),"Abrir panel del bot",lambda:webbrowser.open(self.repo.config()["url"]))
        self.table(["Cuenta","Evento","Estado"],[[e["alias"],e["eventType"],e["state"]] for e in self.repo.events(100) if e["eventType"]!="referencia_inicial"])

    def blocked_devices(self):
        policy=self.repo.state("security_policy",{})
        self.line(self.main,"Estas reglas se aplican a las sesiones de las cuentas observadas. Al detectar un modelo bloqueado, se solicita su cierre individual y se confirma con una nueva lectura.",False)
        self.line(self.main,"El aviso incluye el WhatsApp asociado cuando existe una coincidencia única; de lo contrario indica que el miembro no está identificado.")
        self.line(self.main,"Última actualización: "+str(policy.get("updatedAt","Pendiente: vincula Render e inicia el observador para cargar la lista.")))
        def refresh():
            self.repo.set_state("sync_now",True)
            self.after(2000,lambda:self.show("Bloqueos") if self.page=="Bloqueos" else None)
        self.button(self.bar(),"Actualizar lista",refresh)
        self.table(["Modelo bloqueado","Acción"],[[model,"Cerrar sesión y avisar por WhatsApp"] for model in policy.get("blockedDevices",[])])

    def connection(self):
        self.line(self.main,"Vincula mediante la cuenta propietaria del panel. Su contraseña se utiliza una sola vez; solo el token del observador se guarda cifrado.")
        entries={}
        for key,label,value in [("url","URL HTTPS de Render",self.repo.config()["url"]),("username","Usuario propietario del panel",""),("password","Contraseña del panel",""),("name","Nombre de esta PC","PC principal")]:
            self.line(self.main,label)
            e=ctk.CTkEntry(self.main,width=600,show="●" if key=="password" else "");e.pack(anchor="w",pady=4);e.insert(0,value);entries[key]=e
        status=ctk.CTkLabel(self.main,text="",wraplength=800);status.pack(pady=10)
        def link():
            values={k:e.get() for k,e in entries.items()};entries["password"].delete(0,"end");status.configure(text="Conectando…")
            def work():
                try:
                    credential=RenderClient.register(**values,observer_id=self.repo.config().get("observer_id"))
                    catalog=credential.pop("catalog",[])
                    for account in self.repo.accounts():
                        matching=[item for item in catalog if item.get("email","").casefold()==account["email"].casefold() and account["email"]]
                        if not account["command"] and len(matching)==1:self.repo.save_account({**account,"command":matching[0]["command"]},account["id"])
                    Vault(self.repo.directory).put("render",credential)
                    self.repo.configure({"url":credential["url"],"observer_id":credential["observerId"]})
                    self.after(0,lambda:status.configure(text="Observador vinculado. Inicia el servicio desde Panel principal."))
                except Exception:self.after(0,lambda:status.configure(text="No se pudo vincular. Revisa la conexión y el usuario propietario; la integración debe estar desplegada en Render."))
            threading.Thread(target=work,daemon=True).start()
        self.button(self.bar(),"Vincular con Render",link)

    def settings(self):
        config=self.repo.config();entries={}
        for key,label in [("timezone","Zona horaria para mostrar el historial"),("source_timezone","Zona horaria de esta PC / Chrome"),("heartbeat_seconds","Comunicación con Render (segundos)"),("poll_seconds","Lectura del navegador (segundos)"),("timeout_seconds","Tiempo de espera HTTPS"),("retries","Intensidad de reintentos (1–10)"),("retention_days","Retención de eventos sincronizados (días)")]:
            row=self.bar();ctk.CTkLabel(row,text=label,width=370,anchor="w").pack(side="left");e=ctk.CTkEntry(row);e.pack(side="left");e.insert(0,str(config[key]));entries[key]=e
        autostart=ctk.BooleanVar(value=bool(config.get("autostart",False)));notifications=ctk.BooleanVar(value=bool(config["notifications"]))
        background=ctk.BooleanVar(value=bool(config["background_browser"]))
        ctk.CTkCheckBox(self.main,text="Iniciar observador al iniciar sesión en Windows",variable=autostart).pack(anchor="w",pady=7)
        ctk.CTkCheckBox(self.main,text="Enviar alertas de seguridad al WhatsApp autorizado",variable=notifications).pack(anchor="w",pady=7)
        ctk.CTkCheckBox(self.main,text="Observar en segundo plano sin mostrar las ventanas de Chrome",variable=background).pack(anchor="w",pady=7)
        def save():
            try:
                self.apply_settings({**{k:e.get() if k in {"timezone","source_timezone"} else int(e.get()) for k,e in entries.items()},"autostart":autostart.get(),"notifications":notifications.get(),"background_browser":background.get()})
                messagebox.showinfo("Configuración","Guardada. Se aplicará en la siguiente consulta.")
            except Exception:messagebox.showerror("Configuración","No se guardó la configuración. Revisa los intervalos, la zona horaria y la disponibilidad del inicio automático de Windows.")
        self.button(self.bar(),"Guardar configuración",save)
        self.line(self.main,"La PC puede tener la pantalla apagada, pero debe permanecer encendida, conectada y sin suspenderse. El observador administra sus propios perfiles de navegador.")

    def apply_settings(self, values):
        # Validate every field before making a change outside the database.
        values=self.repo.validate_configuration(values)
        if values["autostart"]!=bool(self.repo.config().get("autostart",False)):
            from core.autostart import configure
            configure(values["autostart"],ROOT/"Observador.exe")
        # A failed task update must not be recorded as an enabled task.
        self.repo.configure(values)

    def logs(self):self.table(["Fecha UTC","Operación"],[[r["at"],r["action"]] for r in self.repo.logs()])

    def start_worker(self):
        if time.time()-self.repo.state("worker_seen",0)<20:return
        command=[str(ROOT/"Observador.exe")] if getattr(sys,"frozen",False) else [sys.executable,str(ROOT/"observer.py")]
        subprocess.Popen(command,creationflags=subprocess.CREATE_NO_WINDOW,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        self.after(1500,lambda:self.show(self.page))

    def restart_worker(self):
        self.repo.set_state("stop",True)
        def wait_for_stop():
            seen=self.repo.state("worker_seen",0)
            if seen and time.time()-seen<30:self.after(500,wait_for_stop)
            else:self.start_worker()
        self.after(500,wait_for_stop)

    def on_close(self):
        answer=messagebox.askyesnocancel("Cerrar administrador","¿Minimizar a la bandeja?\nSí: bandeja. No: cerrar la interfaz.\nEl observador continúa de forma independiente.")
        if answer is None:return
        if not answer:
            if self.tray:self.tray.stop()
            self.destroy();return
        import pystray
        from PIL import Image,ImageDraw
        icon=Image.new("RGB",(64,64),"#141b31");ImageDraw.Draw(icon).ellipse((12,12,52,52),fill="#9474ff")
        def open_app():self.after(0,self.deiconify)
        menu=pystray.Menu(pystray.MenuItem("Abrir administrador",lambda:open_app()),pystray.MenuItem(lambda _:"Observador: "+("activo" if time.time()-self.repo.state("worker_seen",0)<20 else "detenido"),lambda:self.after(0,lambda:(self.deiconify(),self.show("Panel principal")))),pystray.MenuItem("Sincronizar ahora",lambda:self.repo.set_state("sync_now",True)),pystray.MenuItem("Revisar eventos",lambda:self.after(0,lambda:(self.deiconify(),self.show("Historial de eventos")))),pystray.MenuItem("Reiniciar observador",lambda:self.after(0,self.restart_worker)),pystray.MenuItem("Detener observador",lambda:self.repo.set_state("stop",True)))
        if not self.tray:
            self.tray=pystray.Icon("GPT Security Observer",icon,"GPT Security Observer",menu);self.tray.run_detached()
        self.withdraw()


if __name__ == "__main__":
    application=App()
    if "--connect" in sys.argv:application.show("Conexión con Render")
    application.mainloop()
