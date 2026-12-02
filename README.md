# Árbol · Private Studio

App web del gimnasio privado Árbol: landing pública, registro de atletas, reservas con cupos y panel administrativo.

- `frontend/` — React + Vite + Tailwind. Se despliega en **Vercel**.
- `backend/` — API Node/Express + Postgres. Se despliega en **Render** (web service + Postgres).

## Desarrollo local

```bash
# API (sin DATABASE_URL usa PGlite, un Postgres embebido en backend/.pglite)
cd backend && npm install && npm run dev      # http://localhost:4000

# Frontend
cd frontend && npm install && npm run dev     # http://localhost:5173
```

Admin local por defecto: `admin@arbol.co` / `arbol123`. Para empezar de cero, borra `backend/.pglite`.

## Reglas de negocio actuales

- Modalidades: **Personalizado 1:1** y **FLEX** (antes semi-personalizado, cupo máximo 6). FLEX ya no tiene plan de 4 clases.
- Los clientes reservan desde la app clases FLEX y, si tienen un plan 1:1 vigente, también las franjas 1:1 libres (el admin también puede registrarlas en la agenda).
- Para reservar, el cliente necesita un plan vigente de esa modalidad con sesiones disponibles (y no congelado en esa fecha).
- Se puede reservar hasta 14 días adelante (21 para Founders). La primera reserva de cada clase debe hacerse al menos 1 h 30 min antes; si ya hay alguien reservado, los demás pueden reservar (o solicitar cupo) hasta que empiece. La valoración siempre necesita 1 h 30 min, porque ocupa un horario vacío. El admin puede agregar reservas sin ese límite. Las clases se generan automáticamente desde las franjas semanales (pestaña Horarios).
- Cancelar con 12 h o más devuelve la sesión; con menos de 12 h queda como cancelación tardía y la sesión se descuenta. Las inasistencias también descuentan.
- Tipos de cliente: **Regular**, **Founder**, **Founder Lite** e **Invitado Founder** (cada Founder puede tener uno).
- Los beneficios Founder se activan con la **Membresía Founder · Anual** (plan de 12 meses sin sesiones). Al activarla, el cliente pasa a Founder automáticamente. Beneficios: tarifas Founder (con bono mensual), reservas con 21 días, franjas **Founders Only**, un invitado y congelamiento flexible.
- **Membresía Founder Lite · Anual**: al activarla, el cliente pasa a Founder Lite. Solo da la tarifa Founder (sin bono mensual) y el congelamiento flexible; no tiene prioridad de reserva, Founders Only ni invitado.
- Tarifas por plan: regular, Founder (también para Founder Lite e Invitados Founder) y Founder con bono mensual. El bono se mantiene si cada plan nuevo empieza a más tardar 5 días después de que vence el anterior; si no, se pierde (el admin puede reactivarlo en el perfil).
- Congelamiento por plan: regulares 1 vez hasta 7 días; Founders y Founder Lite 2 veces hasta 21 días. El cliente lo solicita desde la app (desde mañana); el admin puede congelar sin límites. Los días congelados extienden el vencimiento y cancelan las reservas de esas fechas sin descontar sesiones.
- **Valoración biomecánica y prueba**: $50.000, se agenda solo en franjas 1:1 libres (no Founders Only). Una vez pagada, se abona al siguiente plan que compre el cliente.
- Ajustes rápidos (días, límites, precio de la valoración) en `backend/src/membership.js`.
- **Check-in con QR**: cada atleta tiene su QR en "Mi QR". En el panel (Check-in QR) el admin lo escanea con la cámara: confirma (marca "Asistió") la reserva de una clase que empieza dentro de 60 min o empezó hace menos de 90 min; si no hay, muestra "No tenía reserva".
- **QR de la entrada**: `/enlaces` es una página pública con accesos a la web, Instagram (`VITE_INSTAGRAM`) y WhatsApp. Su QR se descarga desde la página de Check-in.
- **Correos de reservas**: al reservar o cancelar, el cliente recibe un correo y el estudio (`NOTIFY_EMAIL`) otro aviso. Si el cambio lo hace el admin, solo se avisa al cliente. Se configura con `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM` y `APP_URL` en Render; sin `SMTP_HOST` no se envía nada. Requiere Node 20+.
- **Aviso de vencimiento**: cada hora (entre 8 a. m. y 8 p. m.) la API revisa los planes y le escribe al cliente cuando faltan 5 días para que venza su plan, cuando le queda 1 sesión o ninguna, o 15 días antes de que venza su membresía anual. Cada aviso sale una sola vez por plan y no se envía si el cliente ya tiene un plan nuevo de esa modalidad. Los umbrales están en `backend/src/notify.js`.
- **Acompañante en clases 1:1**: solo el admin, desde la Agenda, puede agregar una segunda persona a una clase 1:1 ya reservada (máximo 2). Debe tener cuenta y un plan 1:1 o FLEX vigente; se le descuenta una sesión, primero del plan 1:1 si lo tiene. Los clientes no pueden sumarse por su cuenta, pero quien reservó la sesión 1:1 puede "Solicitar cupo extra" desde su app indicando el correo o la cédula de su acompañante: el estudio recibe un correo y la aprueba o rechaza arriba en la Agenda, y el cliente recibe la respuesta por correo. Si el titular cancela, la solicitud pendiente se anula. Además, un cliente con plan 1:1 vigente ve las sesiones 1:1 reservadas por una sola persona (sin ver quién) y puede "Solicitar cupo"; el admin la aprueba o rechaza en la misma sección y, si se aprueba, se le descuenta una sesión de su plan 1:1. Al aprobar una solicitud, las demás pendientes de esa sesión se rechazan solas.
- **Cupo extra en FLEX**: cuando una clase FLEX está llena (6/6), los clientes con plan FLEX vigente ven "Solicitar cupo". El estudio recibe un correo y aprueba o rechaza en la Agenda; al aprobar, la persona entra como cupo extra (máximo 7 por clase, `FLEX_EXTRA_SPOTS` en `backend/src/booking.js`) y se le descuenta una sesión FLEX. Al llegar a 7, las demás solicitudes pendientes se rechazan solas.
- **Progreso del atleta**: en la ficha del cliente el admin registra mediciones (peso, % grasa, % músculo, cintura, cadera, pecho, brazo, pierna; todas opcionales) y marcas de fuerza (ejercicio, peso y repeticiones), y define su objetivo. El cliente lo ve en "Mi progreso" con el cambio desde el primer registro y gráficas de evolución. Las observaciones de cada registro y el objetivo los ve el cliente; las notas internas no.
- Cambios de esquema o de datos van en `backend/src/migrations.js` y se aplican una sola vez al arrancar la API.

## Despliegue

### Backend en Render

1. Sube el repo a GitHub.
2. Crea la base en [Neon](https://neon.tech) (región AWS us-east-1) y copia la connection string **directa** (sin "Connection pooling": la API fija la zona horaria por sesión).
3. En Render: **New → Blueprint** y selecciona el repo. `render.yaml` crea el servicio `arbol-api`.
4. Completa las variables: `DATABASE_URL` (la de Neon), `CORS_ORIGINS` (URL de Vercel, ej. `https://arbol.vercel.app`), `ADMIN_EMAIL`, `ADMIN_PASSWORD`.
5. Las tablas, planes y franjas por defecto se crean solos al arrancar.

### Frontend en Vercel

1. **Add New → Project**, selecciona el repo y define **Root Directory = `frontend`** (Vite se detecta solo).
2. Variables de entorno: `VITE_API_URL` (URL de Render, ej. `https://arbol-api.onrender.com`), `VITE_WHATSAPP` (ej. `573001234567`), `VITE_INSTAGRAM` (opcional).
