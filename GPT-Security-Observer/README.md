# GPT Security Observer

Administrador de Windows y observador independiente para cuentas propias autorizadas. Se integra con el bot existente: no reemplaza clientes, cobros, WhatsApp ni DICloak.

## Arranque y perfiles propios

1. Para instalar en otra PC, ejecuta `GPT-Security-Observer-Instalador-1.0.15.exe` y sigue la guía incluida. Requiere Windows de 64 bits y Google Chrome; no requiere Python. Para compilar desde código, usa `scripts/install.ps1` con Python 3.13. El instalador de distribución se genera con `scripts/package.ps1` a partir de los ejecutables actualizados de `release/`.
2. Abre `Administrador.exe`, agrega alias y correo en **Cuentas registradas**. El comando es el del autenticador del bot; deja vacío si todavía no quieres correlación.
3. En **Recuperación local**, introduce la contraseña y la clave permanente Base32 del autenticador. Activa la recuperación si deseas que el programa intente entrar automáticamente. Un código temporal de seis dígitos no sirve como clave permanente.
4. Pulsa **Iniciar observador**. El proceso abre un perfil de navegador exclusivo por cuenta habilitada, reutiliza su sesión y abre la pantalla oficial de sesiones activas. No requiere extensión ni utiliza los perfiles personales de Chrome.
5. Consulta **Monitor de seguridad**. `OBSERVANDO` exige una lectura estable de la pantalla; abrir el navegador no demuestra que la cuenta esté conectada.

La distribución incluye desde 1.0.3 la biblioteca Microsoft MFC que utiliza `win32ui`, con las dependencias de este build dentro del observador. Su origen oficial, firma y arquitectura se verifican al preparar el paquete. La PC de destino no necesita descargar DLL por separado. Desde 1.0.4, el instalador abre el panel principal cuando ya existe la vinculación local con Render; solo abre la pantalla de vinculación si falta el archivo local `render.dpapi`, sin leer ni descifrar su contenido. La versión 1.0.5 reconoce fechas de sesiones en español e inglés y títulos combinados de aplicaciones en una misma sesión.

El programa utiliza Google Chrome y la accesibilidad de Windows, sin extensión ni conexión de depuración. Requiere una sesión de escritorio abierta. El modo de segundo plano está activado por defecto: conserva la lectura sin ocupar la pantalla ni tomar el foco. En **Cuentas registradas**, **Ver navegador** permite intervenir y **Segundo plano** vuelve a ocultar ese perfil. El funcionamiento con Windows bloqueado aún debe verificarse en la PC de destino; una lectura no disponible se indica como tal. No debe suspenderse, apagarse ni perder Internet. Cerrar únicamente el administrador no detiene el observador. **Detener observador** cierra sus navegadores conservando los perfiles.

## Bloqueos y avisos técnicos

La lista de modelos bloqueados empieza vacía. **Bloqueos** muestra la lista sincronizada con Render. Si el propietario agrega un modelo, el bloqueo se aplica a las sesiones que coincidan exactamente con él, incluida la referencia inicial. Se excluye la sesión actual del observador. Al quitar un modelo se cancelan las órdenes de cierre pendientes por ese bloqueo. Los controles de vencimiento y acceso sin código siguen activos.

`fuente_no_disponible` significa que el observador no pudo leer la pantalla, no que un cliente haya iniciado sesión o pedido un código. La notificación técnica espera tres minutos de interrupción sostenida, se cancela si vuelve una lectura válida y no se repite durante el mismo episodio. Entre episodios del mismo tipo se exige un mínimo de diez minutos. La pérdida de la propia sesión del observador tiene un aviso separado. Todos estos eventos se conservan en el historial; las alertas de accesos nuevos y bloqueos mantienen su tratamiento independiente.

## Recuperación

El acceso automático escribe el correo y la contraseña carácter por carácter y el código del autenticador dígito por dígito, con una pausa de 120 milisegundos entre caracteres. Elige **Continuar con contraseña** cuando se ofrece y usa exclusivamente el sitio oficial de OpenAI y el perfil asignado a la cuenta. Limita los intentos a dos en treinta minutos y espera un código nuevo cuando quedan menos de ocho segundos de vigencia. Un CAPTCHA, un código por correo obligatorio sin alternativa de contraseña, una contraseña rechazada o aprobación adicional requiere intervención del propietario; no se eluden esas verificaciones.

La versión 1.0.6 reconoce el aviso oficial de sesión vencida sobre la página de configuración y abre su botón de inicio de sesión cuando la recuperación local está habilitada. Comprueba el dominio, el aviso y el botón antes de actuar; mantiene los bloqueos y límites de recuperación existentes.

La versión 1.0.7 descarta avisos de actualización de pago en la pantalla oficial de configuración cuando reconoce un único botón «Cerrar», «Ahora no» o «Más tarde» (también en inglés). Solo pulsa esa opción dentro del aviso, comprueba que el documento y el botón no hayan cambiado y vuelve a leer las sesiones. No pulsa acciones de pago ni completa formularios de facturación; si no encuentra una opción inequívoca, conserva el bloqueo de lectura y requiere revisión.

Las credenciales están cifradas con DPAPI del usuario de Windows fuera del repositorio, en `%LOCALAPPDATA%/GPT Security Observer`. No se sincronizan con Render, GitHub ni WhatsApp. Los datos de sesión permanecen en el perfil del navegador; el programa no exporta cookies ni tokens. La actualización del alcance para permitir credenciales locales fue solicitada expresamente por el propietario.

La versión 1.0.9 reconoce también el aviso **Review payment method / Plus plan failed to renew**, aunque incluya **Add new**, opciones de tarjeta y **Pay now**. Exige un único cierre con nombre accesible dentro del mismo aviso, el texto de renovación fallida y la acción de pago como contexto; nunca invoca acciones de facturación. Revalida documento, dominio, botón y cuenta antes de cerrar y admite que el aviso reaparezca tras una recarga. Si reconoce el aviso pero falta un cierre seguro, no publica la lista tapada como una lectura reciente. La lectura se recupera mediante las comprobaciones estables habituales. Cerrar el aviso no renueva la suscripción ni resuelve el pago pendiente.

Una lectura fallida o una sesión del observador cerrada no se interpreta como cierre de las sesiones de los clientes. La sesión actual del observador se diferencia de las demás.

La versión 1.0.10 corrige un fallo de empaquetado de 1.0.9: el ejecutable conservaba una variante anterior de `payment_notice_target` que rechazaba el tipo accesible `Window`, aunque las fuentes ya admitían diálogos dentro del documento oficial. Se reconstruye con `PyInstaller --clean`. Antes de generar cada instalador, `scripts/verify_worker.py` compara el código de todos los módulos propios incluidos en `Observador.exe` con las fuentes actuales y rechaza diferencias, incluidas las funciones anidadas. Las pruebas del aviso de pago también se ejecutan contra el módulo extraído del ejecutable de distribución.

La versión 1.0.11 reconoce ambas variantes observadas del aviso de pago: **Review payment method** y **Plus plan failed to renew** con **Change / Try again**. La identificación exige el título y su explicación dentro del mismo aviso, sin depender del nombre de los botones de facturación. Solo invoca un cierre explícito. Un aviso nuevo o que reaparece después de desaparecer se atiende en la siguiente lectura; la espera entre intentos solo se aplica al mismo diálogo que siga abierto. Una prueba del ciclo del observador verifica el cierre de ambas variantes, la recuperación de dos lecturas estables y la conservación de las sesiones existentes. El diagnóstico distingue solicitar el cierre de confirmar la lectura posterior.

## Integración con Render

La versión 1.0.12 recupera errores nativos de Chrome (**Aw, Snap!**, **Out of Memory** y fallos de pestaña), incluidos los casos en los que desaparece el documento de accesibilidad. También reconoce errores habituales de conexión. Recarga con esperas crecientes y, tras dos intentos sin una lectura estable, cierra y vuelve a abrir únicamente la ventana afectada del perfil propio, verificando su proceso y directorio antes de actuar. Una página ausente o una lectura incompleta tiene 90 segundos de margen antes de la recuperación. Mantiene cookies, perfiles, sesiones e historial; exige dos lecturas estables para volver a observar. Los certificados inválidos y las verificaciones humanas requieren intervención.

Las aperturas y recargas de todas las cuentas comparten una separación mínima de ocho segundos. Con menos de 384 MB disponibles o al menos 95% de memoria usada, las nuevas cargas esperan y el diagnóstico muestra la memoria disponible. El fallo de una ventana bajo esa presión permite cerrarla para liberar recursos antes de volver a cargar su perfil. Este control reduce picos de carga, pero una PC sin recursos suficientes puede requerir más memoria. La verificación del instalador incluye las pruebas de recuperación del navegador y del cierre de avisos, usando los módulos extraídos del ejecutable.

Desde 1.0.8, volver a vincular esta PC rota su credencial existente y conserva su identificador; si falla, no crea una segunda vinculación. El panel actualiza el estado cada cinco segundos y deja de mostrar una conexión confirmada si el proceso se detuvo o la sincronización tiene más de tres minutos. La señal de disponibilidad precede a los demás envíos y los reintentos de sincronización tienen un máximo de 60 segundos de espera.

Para registros duplicados de una misma instalación, el propietario puede abrir `/observer-repair.html`. La reparación exige los mismos identificadores de cuentas, el origen inactivo y lecturas recientes del destino; conserva asociaciones, reservas, historial y pruebas de relevos anteriores. Guarda una copia previa en `backups/observer-registration-*.json`, revoca la credencial anterior y mantiene la actual. No combina PCs distintas por coincidir sus comandos.

El backend de este repositorio incorpora `/api/observer`. En **Conexión con Render**, usa el usuario propietario del panel para registrar la PC. Esa contraseña se usa durante el registro; el programa conserva solamente un token exclusivo cifrado. No hay integración con Gmail porque el propietario no dispone de acceso a ese correo.

Las alertas salen exclusivamente del bot **+51 918 511 721** hacia **+51 921 444 991**. El emisor debe estar conectado y coincidir con ese número. No se utiliza el bot argentino de DICloak como sustituto.

La base SQLite conserva los eventos pendientes durante cortes de Internet. Los envíos son idempotentes. El bot mantiene sus registros del observador en `security-observer.json`, separado del archivo de clientes.

Antes de activar el módulo, el servidor conserva una copia inicial de los archivos de clientes y usuarios en `backups/pre-security-observer-v1`. El registro de la PC no envía alertas por eventos anteriores a esa vinculación. Cuando el correo coincide con una única cuenta del autenticador del bot, la aplicación propone su comando automáticamente en una cuenta local que aún no lo tiene.

## Límite de sesiones por miembro

En **Clientes → Nuevo registro** o **Editar** y en **Autenticador → Accesos**, configura **Dispositivos por WhatsApp** (1 por defecto, hasta 20). El mismo número comparte un límite entre todas las cuentas vinculadas y habilitadas, incluso entre tiendas. Dos cupos permiten dos sesiones en una cuenta o una en cada una de dos cuentas. Cada tienda conserva sus propios clientes, permisos y fechas de vencimiento.

Los límites anteriores de un mismo número se consolidan tomando el mayor, sin sumarlos. A partir de entonces se usa el último cambio explícito. Reducir el límite impide nuevas sesiones mientras se ocupen todos los cupos y conserva las sesiones existentes. El recuento se basa en sesiones asociadas, por lo que un mismo equipo con dos sesiones consume dos cupos. Las sesiones anteriores al monitoreo no se asignan a personas sin evidencia.

Una sesión nueva asociada de forma única por horario ocupa el cupo del solicitante probable. Una lectura estable posterior que ya no incluya esa sesión libera el cupo. Mientras se comprueba el último código enviado, se reserva temporalmente un cupo para impedir solicitudes simultáneas. Las coincidencias ambiguas requieren revisión; no se atribuyen automáticamente a una persona.

Al vencer el código se solicita una lectura adicional de esa cuenta, sin esperar la consulta habitual. El observador consulta estas solicitudes cada cinco segundos y vuelve a cargar la lista al llegar la hora de vencimiento exacta del código. Si la nueva lectura confirma que no apareció una sesión compatible, el cupo queda libre para pedir otro código. Una sesión de otra hora no retiene ese cupo. Si la lectura no está disponible o una sesión es ambigua, el bot explica la comprobación pendiente o la revisión necesaria; el cronómetro por sí solo no demuestra que nadie entró.

Si falta una lectura fiable de los últimos cinco minutos de la cuenta solicitada, el acceso queda pendiente. Desactivar el monitoreo de esa cuenta suspende este control. Tanto las solicitudes del cliente como los envíos del propietario por comando respetan el mismo límite. Un nuevo registro del mismo WhatsApp conserva el límite ya configurado.

## Cierre de accesos sin código

La versión 1.0.13 revisa los cambios visibles sin esperar la siguiente recarga periódica. Las instalaciones nuevas consultan cada 60 segundos por defecto. Se respeta el intervalo ya guardado y se escalonan las recargas si hay varios perfiles.

Render puede autorizar un cierre individual al recibir la primera lectura estable y reciente de una sesión nueva sin envío compatible. Vuelve a comprobar la autorización antes de actuar. Se excluyen la sesión del observador, las referencias iniciales, los dispositivos ambiguos y los envíos pendientes.

Desde 1.0.14, el observador identifica el cuadro individual de la fila y vuelve a consultar a Render antes de confirmar el cierre. Para dispositivos marcados como de confianza admite la acción [Cerrar sesión y eliminar](https://help.openai.com/es-419/articles/20001257-managing-active-sessions-in-chatgpt), que también quita la confianza al dispositivo seleccionado.

La versión 1.0.15 reconoce también el título «Log out and remove trusted device?» con el botón «Log out». Al recibir una recarga reciente de esta versión, Render 4.10.15 puede adelantar una vez el reintento de un cierre individual pendiente por una confirmación no reconocida. Se vuelven a comprobar el permiso y la sesión antes de actuar.

Tras cada acción, el observador recarga la lista y confirma el cierre cuando la fila desaparece en una lectura estable. Si sigue visible, vuelve a intentarlo con un permiso nuevo. Render 4.10.14 comprueba de nuevo las órdenes pendientes por vencimiento o acceso sin código al recibir lecturas recientes de la versión 1.0.14. Si siguen fallando, espacia los intentos en intervalos de 5 minutos, 30 minutos, 2 horas y luego 6 horas. Cada intento requiere una recarga posterior al plazo y que la misma sesión siga cumpliendo las condiciones. Una lectura interrumpida o una cuenta sin iniciar sesión impiden verificar el cierre.

## Vencimientos y cierre individual

En **Autenticador → Accesos**, selecciona el registro de cliente que aporta el vencimiento. Si hay una única coincidencia de WhatsApp y cuenta/producto compatible, se utiliza automáticamente. Con varias compras del mismo cliente se requiere seleccionar el registro correcto. El vínculo lee `expiryDate` en cada comprobación: renovar la compra cambia la fecha efectiva sin copiar fechas antiguas ni basarse en el primer ingreso a ChatGPT.

Se respeta todo el último día pagado según la zona horaria del bot (Lima por defecto). Render prepara el cierre solamente de sesiones asociadas a ese miembro y vuelve a revisar el vencimiento inmediatamente antes de autorizarlo. Una renovación cancela una operación pendiente. El observador identifica una única fila con los mismos datos visibles, protege su propia sesión y solicita únicamente el cierre individual. El resultado se confirma con una lectura estable posterior; una fila ambigua o un cambio de interfaz queda para revisión. Nunca se utiliza «cerrar todas las sesiones».

Las sesiones anteriores al monitoreo no se asignan retroactivamente por conjetura. La asociación temporal de las nuevas sesiones sigue siendo probable; si no hay una correspondencia única no se aplica el cierre automático.

## Precisión y límites

La configuración separa la zona horaria del historial de la zona de esta PC / Chrome (`America/Lima` por defecto): esta última interpreta las horas de las sesiones y debe coincidir con la que muestra el navegador; cambiar la visualización del historial no cambia la correlación.

La emisión de códigos registra segundos y milisegundos, solicitante y vencimiento. La pantalla de ChatGPT puede mostrar solamente minutos: se compara el intervalo de ese minuto con la vigencia exacta del código. Una coincidencia única es una **asociación probable**, no prueba de identidad ni de uso de un TOTP. Varias personas candidatas producen una coincidencia ambigua; los campos desconocidos no se inventan.

La fuente es la interfaz visible, no una API oficial de auditoría. Puede cambiar o mostrar datos aproximados. Ante un formato desconocido el estado es **SIN CONFIRMAR**. El histórico de la aplicación no reconstruye accesos anteriores a su observación.

## API propia

Todas las rutas se encuentran bajo `/api/observer`, requieren HTTPS en producción y evitan caché.

| Ruta | Autorización | Uso |
|---|---|---|
| `POST /register` | Propietario del panel | Crear token para una PC |
| `POST /:id/rotate` | Propietario | Rotar token |
| `POST /:id/revoke` | Propietario | Revocar PC |
| `PATCH /:id/notifications` | Propietario | Activar o pausar avisos |
| `POST /heartbeat` | Token de PC | Disponibilidad del proceso |
| `PUT /accounts` | Token de PC | Alias y comandos, sin secretos |
| `PUT /snapshots` | Token de PC | Lecturas estables y referencias locales de sesiones |
| `GET /read-requests` | Token de PC | Cuentas que necesitan una lectura al vencer un código, sin credenciales ni códigos |
| `PATCH /preferences` | Token de PC | Preferencia de avisos de esa PC |
| `GET /policies` | Propietario o token | Modelos de dispositivos bloqueados |
| `PUT /policies` | Propietario | Modificar la lista de modelos bloqueados |
| `GET /revocations` | Token de PC | Cierres por vencimiento o modelo bloqueado pendientes en sus cuentas |
| `POST /revocations/:id/claim` | Token de PC | Revalidar renovación y obtener permiso de 10 segundos |
| `POST /revocations/:id/result` | Token de PC | Informar intento o revisión; el cierre lo confirma otra lectura |
| `GET /accounts` | Propietario o token | Cuentas dentro de su alcance |
| `GET /catalog` | Propietario | Metadatos del autenticador existente |
| `POST /events` | Token de PC | Lotes idempotentes de hasta 100 eventos |
| `GET /status` | Propietario o token | Estado de observadores autorizados |
| `GET /history` | Propietario o token | Historial dentro de su alcance |
| `GET /notifications` | Propietario | Cola y resultado de avisos |

No registres las cabeceras Authorization ni los datos de los formularios de acceso. Los tokens se rotan o revocan desde una sesión del propietario; nunca se recuperan del historial.

## Inicio con Windows y pruebas

`scripts/startup.ps1 -ExecutablePath "RUTA_COMPLETA\dist\Observador.exe"` configura una tarea al iniciar sesión en Windows, sin privilegios de administrador. Para retirarla utiliza `-Disable`. Mantén el ejecutable y su carpeta en una ubicación estable.

Pruebas locales: `.venv\Scripts\python.exe -m unittest discover -s tests -v`. Pruebas del bot: `npm test` desde la raíz del repositorio. Los datos de las pruebas unitarias usan credenciales públicas de ejemplo en carpetas temporales. Una prueba unitaria exitosa no reemplaza la verificación real de recuperación en el navegador.
