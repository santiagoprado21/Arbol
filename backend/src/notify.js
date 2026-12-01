import { query, TODAY, TZ } from './db.js';
import { CONSUMING } from './booking.js';
import { BONUS_GRACE_DAYS, memberStatus } from './membership.js';

// Email is optional: without SMTP_HOST nothing is sent. nodemailer is loaded lazily because it needs Node 20+.
const {
  SMTP_HOST,
  SMTP_PORT = '465',
  SMTP_USER,
  SMTP_PASS,
  MAIL_FROM,
  NOTIFY_EMAIL = '',
  APP_URL = '',
} = process.env;

const studioEmails = NOTIFY_EMAIL.split(',').map((e) => e.trim()).filter(Boolean);
const appUrl = APP_URL.replace(/\/$/, '');
let transportPromise;

function transport() {
  if (!SMTP_HOST) return null;
  transportPromise ||= import('nodemailer').then(({ default: nodemailer }) =>
    nodemailer.createTransport({
      host: SMTP_HOST,
      port: Number(SMTP_PORT),
      secure: Number(SMTP_PORT) === 465,
      auth: SMTP_USER ? { user: SMTP_USER, pass: SMTP_PASS } : undefined,
    }),
  );
  return transportPromise;
}

const RED = '#e30613';
const FONT = `Inter,'Helvetica Neue',Helvetica,Arial,sans-serif`;
const escapeHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

// Email clients only support table layouts with inline styles; the logo is served by the frontend at APP_URL.
function renderHtml({ preheader, eyebrow, title, intro, details, note, noteAlert, cta }) {
  const logo = appUrl
    ? `<img src="${appUrl}/brand/full.png" width="150" alt="Árbol Private Studio" style="display:block;margin:0 auto;width:150px;max-width:150px;height:auto;border:0">`
    : `<p style="margin:0;font-family:${FONT};font-size:22px;letter-spacing:8px;color:#ffffff;font-weight:600">ÁRBOL</p>`;
  const rows = details
    .map(
      ([k, v], i) => `<tr>
        <td style="padding:${i ? '12px' : '0'} 0 0;font-family:${FONT};font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#737373">${escapeHtml(k)}</td>
      </tr><tr>
        <td style="padding:2px 0 0;font-family:${FONT};font-size:16px;color:#ffffff;font-weight:500">${escapeHtml(v)}</td>
      </tr>`,
    )
    .join('');
  const button = cta
    ? `<tr><td align="center" style="padding:28px 0 4px">
        <a href="${cta.href}" style="display:inline-block;background:${RED};color:#ffffff;font-family:${FONT};font-size:14px;font-weight:600;text-decoration:none;padding:14px 32px;border-radius:999px">${escapeHtml(cta.label)}</a>
      </td></tr>`
    : '';
  return `<!DOCTYPE html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark"><title>${escapeHtml(title)}</title></head>
<body style="margin:0;padding:0;background:#000000">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#000000">
  <tr><td align="center" style="padding:32px 16px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px">
      <tr><td align="center" style="padding:8px 0 28px">${logo}</td></tr>
      <tr><td style="background:#0a0a0a;border:1px solid #1f1f1f;border-top:3px solid ${RED};border-radius:16px;padding:32px 28px">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
          <tr><td style="font-family:${FONT};font-size:11px;letter-spacing:3px;text-transform:uppercase;color:${RED};font-weight:600">${escapeHtml(eyebrow)}</td></tr>
          <tr><td style="padding:10px 0 0;font-family:${FONT};font-size:24px;line-height:1.3;color:#ffffff;font-weight:600">${escapeHtml(title)}</td></tr>
          <tr><td style="padding:12px 0 0;font-family:${FONT};font-size:15px;line-height:1.6;color:#a3a3a3">${escapeHtml(intro)}</td></tr>
          <tr><td style="padding:24px 0 0">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#151515;border-left:3px solid ${RED};border-radius:10px">
              <tr><td style="padding:18px 20px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rows}</table></td></tr>
            </table>
          </td></tr>
          ${note ? `<tr><td style="padding:20px 0 0;font-family:${FONT};font-size:13px;line-height:1.6;color:${noteAlert ? '#f87171' : '#737373'}">${escapeHtml(note)}</td></tr>` : ''}
          ${button}
        </table>
      </td></tr>
      <tr><td align="center" style="padding:28px 0 0;font-family:${FONT};font-size:12px;line-height:1.7;color:#737373">
        Entrena con intención. Crece desde la raíz.<br>
        <span style="color:#3a3a3a;letter-spacing:2px">ÁRBOL · PRIVATE STUDIO</span>
      </td></tr>
    </table>
  </td></tr>
</table>
</body></html>`;
}

function renderText({ title, intro, details, note, cta }) {
  return [
    title,
    '',
    intro,
    '',
    ...details.map(([k, v]) => `${k}: ${v}`),
    ...(note ? ['', note] : []),
    ...(cta ? ['', `${cta.label}: ${cta.href}`] : []),
    '',
    'Árbol · Private Studio',
  ].join('\n');
}

async function send(to, subject, email) {
  const t = transport();
  if (!t || !to || (Array.isArray(to) && to.length === 0)) return;
  await (await t).sendMail({
    from: MAIL_FROM || SMTP_USER,
    to,
    subject,
    text: renderText(email),
    html: renderHtml(email),
  });
}

const fmt = (date, opts) => new Intl.DateTimeFormat('es-CO', { timeZone: TZ, ...opts }).format(new Date(date));
const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const money = (n) => `$${Number(n).toLocaleString('es-CO')}`;

async function loadReservation(reservationId) {
  const { rows: [r] } = await query(
    `SELECT r.status, s.starts_at, s.class_type, u.full_name, u.email, u.phone,
            e.amount AS evaluation_amount
     FROM reservations r JOIN class_slots s ON s.id = r.slot_id JOIN users u ON u.id = r.user_id
     LEFT JOIN evaluations e ON e.reservation_id = r.id
     WHERE r.id = $1`,
    [reservationId],
  );
  return r;
}

// event: 'booked' | 'cancelled'. `byAdmin` skips the studio copy, since the studio made the change itself.
export function notifyReservation(reservationId, event, { byAdmin = false } = {}) {
  if (!SMTP_HOST) return;
  (async () => {
    const r = await loadReservation(reservationId);
    if (!r) return;
    const isEvaluation = r.evaluation_amount != null;
    const what = isEvaluation ? 'Valoración Biomecánica y Prueba' : r.class_type === 'personal' ? 'Sesión 1:1' : 'Clase FLEX';
    const day = capitalize(fmt(r.starts_at, { weekday: 'long', day: 'numeric', month: 'long' }));
    const time = fmt(r.starts_at, { hour: 'numeric', minute: '2-digit' });
    const at = `${day}, ${time}`;
    const first = r.full_name.split(' ')[0];
    const details = [
      ['Sesión', what],
      ['Fecha', day],
      ['Hora', time],
      ...(isEvaluation && event === 'booked' ? [['Valor', `${money(r.evaluation_amount)} · abonables a tu plan`]] : []),
    ];
    const clientCta = appUrl ? { label: 'Ver mis reservas', href: `${appUrl}/app` } : null;
    const studioCta = appUrl ? { label: 'Abrir agenda', href: `${appUrl}/admin/agenda` } : null;
    const contact = [['Contacto', [r.email, r.phone].filter(Boolean).join(' · ')]];

    if (event === 'booked') {
      await send(r.email, `Reserva confirmada · ${what} · ${at}`, {
        preheader: `${what} · ${at}. Te esperamos en Árbol.`,
        eyebrow: 'Reserva confirmada',
        title: `¡Listo, ${first}!`,
        intro: 'Tu lugar está apartado. Te esperamos en el estudio.',
        details,
        note: 'Si no puedes asistir, cancela con al menos 12 horas de anticipación para no perder la sesión.',
        cta: clientCta,
      });
      if (!byAdmin) {
        await send(studioEmails, `Nueva reserva: ${r.full_name} · ${what} · ${at}`, {
          preheader: `${r.full_name} reservó ${what} · ${at}`,
          eyebrow: 'Nueva reserva',
          title: r.full_name,
          intro: 'Reservó desde la app.',
          details: [...contact, ...details.slice(0, 3)],
          cta: studioCta,
        });
      }
    } else {
      const late = r.status === 'late_cancel';
      await send(r.email, `Reserva cancelada · ${what} · ${at}`, {
        preheader: `Cancelamos tu ${what.toLowerCase()} del ${at}.`,
        eyebrow: 'Reserva cancelada',
        title: `Hola, ${first}`,
        intro: 'Tu reserva quedó cancelada.',
        details,
        note: late
          ? 'Como faltaban menos de 12 horas, la sesión se descuenta de tu plan.'
          : isEvaluation
            ? 'Puedes agendar otra fecha cuando quieras.'
            : 'La sesión vuelve a tu plan. ¡Te esperamos pronto!',
        noteAlert: late,
        cta: clientCta,
      });
      if (!byAdmin) {
        await send(studioEmails, `Cancelación: ${r.full_name} · ${what} · ${at}`, {
          preheader: `${r.full_name} canceló ${what} · ${at}`,
          eyebrow: late ? 'Cancelación tardía' : 'Cancelación',
          title: r.full_name,
          intro: 'Canceló su reserva. El cupo quedó libre.',
          details: [...contact, ...details.slice(0, 3)],
          note: late ? 'Faltaban menos de 12 horas: la sesión se descontó de su plan.' : null,
          noteAlert: late,
          cta: studioCta,
        });
      }
    }
  })().catch((err) => console.error('[notify] No se pudo enviar el correo:', err.message));
}

// event: 'requested' goes to the studio; 'approved' | 'rejected' go to the client who asked. A join request
// (requested_by 'companion') never names the host, and its approval is covered by the regular booking email.
export function notifyCompanionRequest(requestId, event) {
  if (!SMTP_HOST) return;
  (async () => {
    const { rows: [q] } = await query(
      `SELECT cr.requested_by, s.starts_at, u.full_name, u.email, u.phone,
              c.full_name AS companion_name, c.email AS companion_email, c.phone AS companion_phone
       FROM companion_requests cr JOIN reservations r ON r.id = cr.reservation_id
       JOIN class_slots s ON s.id = r.slot_id JOIN users u ON u.id = r.user_id JOIN users c ON c.id = cr.companion_id
       WHERE cr.id = $1`,
      [requestId],
    );
    if (!q) return;
    const day = capitalize(fmt(q.starts_at, { weekday: 'long', day: 'numeric', month: 'long' }));
    const time = fmt(q.starts_at, { hour: 'numeric', minute: '2-digit' });
    const at = `${day}, ${time}`;
    const session = [['Sesión', 'Sesión 1:1'], ['Fecha', day], ['Hora', time]];
    const details = [...session, ['Acompañante', q.companion_name]];

    if (q.requested_by === 'companion') {
      if (event === 'requested') {
        await send(studioEmails, `Solicitud de cupo: ${q.companion_name} · ${at}`, {
          preheader: `${q.companion_name} quiere unirse a la sesión 1:1 de ${q.full_name}.`,
          eyebrow: 'Solicitud de cupo',
          title: q.companion_name,
          intro: `Pidió unirse a la sesión 1:1 de ${q.full_name}. Apruébala o recházala desde la agenda.`,
          details: [['Contacto', [q.companion_email, q.companion_phone].filter(Boolean).join(' · ')], ...session, ['Reservada por', q.full_name]],
          note: 'Al aprobarla se le descuenta una sesión de su plan 1:1.',
          cta: appUrl ? { label: 'Revisar solicitud', href: `${appUrl}/admin/agenda` } : null,
        });
      } else if (event === 'rejected') {
        await send(q.companion_email, `Solicitud de cupo no aprobada · ${at}`, {
          preheader: 'Tu solicitud de cupo no fue aprobada.',
          eyebrow: 'Solicitud de cupo',
          title: `Hola, ${q.companion_name.split(' ')[0]}`,
          intro: 'Esta vez no pudimos sumarte a esa sesión 1:1. Puedes reservar otro horario libre desde la app.',
          details: session,
          cta: appUrl ? { label: 'Ver horarios', href: `${appUrl}/app` } : null,
        });
      }
      return;
    }

    if (event === 'requested') {
      await send(studioEmails, `Solicitud de cupo extra: ${q.full_name} · ${at}`, {
        preheader: `${q.full_name} quiere agregar a ${q.companion_name} a su sesión 1:1.`,
        eyebrow: 'Solicitud de cupo extra',
        title: q.full_name,
        intro: `Pidió agregar a ${q.companion_name} a su sesión 1:1. Apruébala o recházala desde la agenda.`,
        details: [['Contacto', [q.email, q.phone].filter(Boolean).join(' · ')], ...details],
        note: 'Al aprobarla se le descuenta una sesión del plan 1:1 o FLEX al acompañante.',
        cta: appUrl ? { label: 'Revisar solicitud', href: `${appUrl}/admin/agenda` } : null,
      });
      return;
    }
    const approved = event === 'approved';
    await send(q.email, `${approved ? 'Cupo extra aprobado' : 'Cupo extra no aprobado'} · ${at}`, {
      preheader: approved ? `${q.companion_name} entrena contigo el ${at}.` : 'Tu solicitud de cupo extra no fue aprobada.',
      eyebrow: approved ? 'Cupo extra aprobado' : 'Cupo extra',
      title: `Hola, ${q.full_name.split(' ')[0]}`,
      intro: approved
        ? `${q.companion_name} quedó agregado a tu sesión 1:1. ¡Los esperamos!`
        : `Esta vez no pudimos agregar a ${q.companion_name} a tu sesión 1:1. Tu reserva sigue igual.`,
      details,
      note: approved ? null : 'Escríbenos por WhatsApp si tienes dudas.',
      cta: appUrl ? { label: 'Ver mis reservas', href: `${appUrl}/app` } : null,
    });
  })().catch((err) => console.error('[notify] No se pudo enviar el correo:', err.message));
}

// event: 'requested' goes to the studio; 'rejected' to the client. Approval is covered by the regular booking email.
export function notifySpotRequest(requestId, event) {
  if (!SMTP_HOST || event === 'approved') return;
  (async () => {
    const { rows: [q] } = await query(
      `SELECT s.starts_at, u.full_name, u.email, u.phone,
              (SELECT count(*)::int FROM reservations r WHERE r.slot_id = s.id AND r.status IN ('booked','attended','no_show')) AS taken
       FROM spot_requests sr JOIN class_slots s ON s.id = sr.slot_id JOIN users u ON u.id = sr.user_id
       WHERE sr.id = $1`,
      [requestId],
    );
    if (!q) return;
    const day = capitalize(fmt(q.starts_at, { weekday: 'long', day: 'numeric', month: 'long' }));
    const time = fmt(q.starts_at, { hour: 'numeric', minute: '2-digit' });
    const at = `${day}, ${time}`;
    const session = [['Sesión', 'Clase FLEX'], ['Fecha', day], ['Hora', time]];

    if (event === 'requested') {
      await send(studioEmails, `Solicitud de cupo FLEX: ${q.full_name} · ${at}`, {
        preheader: `${q.full_name} pide un cupo extra en una clase FLEX llena.`,
        eyebrow: 'Solicitud de cupo FLEX',
        title: q.full_name,
        intro: `Pidió un cupo extra en una clase FLEX que ya tiene ${q.taken} personas. Apruébala o recházala desde la agenda.`,
        details: [['Contacto', [q.email, q.phone].filter(Boolean).join(' · ')], ...session],
        note: 'Al aprobarla entra como cupo extra y se le descuenta una sesión de su plan FLEX.',
        cta: appUrl ? { label: 'Revisar solicitud', href: `${appUrl}/admin/agenda` } : null,
      });
    } else {
      await send(q.email, `Solicitud de cupo no aprobada · ${at}`, {
        preheader: 'Tu solicitud de cupo no fue aprobada.',
        eyebrow: 'Solicitud de cupo',
        title: `Hola, ${q.full_name.split(' ')[0]}`,
        intro: 'Esta vez no pudimos sumarte a esa clase FLEX. Puedes reservar otro horario desde la app.',
        details: session,
        cta: appUrl ? { label: 'Ver horarios', href: `${appUrl}/app` } : null,
      });
    }
  })().catch((err) => console.error('[notify] No se pudo enviar el correo:', err.message));
}

// Days before end_date to warn about; session plans are also warned when 1 or 0 sessions remain.
const EXPIRY_NOTICE_DAYS = 5;
const ANNUAL_EXPIRY_NOTICE_DAYS = 15;
const LOW_SESSIONS = 1;
// Reminders only go out during these Bogotá hours, so nobody gets an email at 3 a.m.
const REMINDER_HOURS = [8, 20];

// DATE columns arrive as 'YYYY-MM-DD' text; format them as calendar days, not instants.
const fmtDay = (d, opts) => new Intl.DateTimeFormat('es-CO', { timeZone: 'UTC', ...opts }).format(new Date(`${d}T00:00:00Z`));
const inDays = (n) => (n <= 0 ? 'hoy' : n === 1 ? 'mañana' : `en ${n} días`);

export async function checkMembershipReminders() {
  const remainingSql = `m.sessions_total - (SELECT count(*) FROM reservations r
                          WHERE r.membership_id = m.id AND r.status IN ${CONSUMING})::int`;
  const { rows } = await query(
    `SELECT m.id, m.user_id, m.end_date, m.sessions_total, p.name AS plan_name, p.class_type,
            u.full_name, u.email, (m.end_date - ${TODAY})::int AS days_left, ${remainingSql} AS remaining,
            ARRAY(SELECT n.kind FROM membership_notices n WHERE n.membership_id = m.id) AS sent
     FROM memberships m JOIN plans p ON p.id = m.plan_id JOIN users u ON u.id = m.user_id
     WHERE u.role = 'client' AND u.status = 'active'
       AND ${TODAY} BETWEEN m.start_date AND m.end_date
       AND NOT EXISTS (SELECT 1 FROM memberships nm JOIN plans np ON np.id = nm.plan_id
                       WHERE nm.user_id = m.user_id AND nm.id <> m.id AND np.class_type = p.class_type
                         AND nm.end_date > m.end_date)
       AND ((m.end_date - ${TODAY}) <= CASE WHEN p.class_type = 'membership' THEN $1::int ELSE $2::int END
            OR (p.class_type <> 'membership' AND ${remainingSql} <= $3::int))`,
    [ANNUAL_EXPIRY_NOTICE_DAYS, EXPIRY_NOTICE_DAYS, LOW_SESSIONS],
  );

  let sent = 0;
  for (const m of rows) {
    const annual = m.class_type === 'membership';
    const due = [];
    if (m.days_left <= (annual ? ANNUAL_EXPIRY_NOTICE_DAYS : EXPIRY_NOTICE_DAYS)) due.push('time');
    if (!annual && m.remaining <= LOW_SESSIONS) due.push('sessions');
    const pending = due.filter((k) => !m.sent.includes(k));
    if (pending.length === 0) continue;

    const { rows: claimed } = await query(
      `INSERT INTO membership_notices (membership_id, kind) SELECT $1, unnest($2::text[])
       ON CONFLICT DO NOTHING RETURNING kind`,
      [m.id, pending],
    );
    const kinds = claimed.map((c) => c.kind);
    if (kinds.length === 0) continue;

    try {
      await sendExpiryReminder(m, kinds);
      sent++;
    } catch (err) {
      await query(`DELETE FROM membership_notices WHERE membership_id = $1 AND kind = ANY($2::text[])`, [m.id, kinds]);
      console.error('[notify] No se pudo enviar el aviso de vencimiento:', err.message);
    }
  }
  return sent;
}

async function sendExpiryReminder(m, kinds) {
  const first = m.full_name.split(' ')[0];
  const annual = m.class_type === 'membership';
  const byTime = kinds.includes('time');
  const bySessions = kinds.includes('sessions');
  const ends = capitalize(fmtDay(m.end_date, { weekday: 'long', day: 'numeric', month: 'long' }));
  const sessionsText =
    m.remaining <= 0 ? 'Ya usaste todas las sesiones de tu plan.' : `Te queda ${m.remaining === 1 ? '1 sesión' : `${m.remaining} sesiones`} de tu plan.`;

  const intro = annual
    ? `Tu ${m.plan_name} vence ${inDays(m.days_left)}. Renuévala para mantener tus beneficios.`
    : [bySessions && sessionsText, byTime && `Tu plan vence ${inDays(m.days_left)}.`, 'Renuévalo para seguir entrenando sin pausa.']
        .filter(Boolean)
        .join(' ');
  const subject = annual
    ? `Tu membresía vence ${inDays(m.days_left)}`
    : bySessions && !byTime
      ? m.remaining <= 0 ? 'Usaste todas las sesiones de tu plan' : 'Te queda 1 sesión de tu plan'
      : `Tu plan vence ${inDays(m.days_left)}`;

  let note = 'Escríbenos para renovar o cambiar de plan.';
  if (!annual) {
    const status = await memberStatus({ query }, m.user_id);
    if (status.bonus_active) {
      note = `Renueva a más tardar ${BONUS_GRACE_DAYS} días después del vencimiento para conservar tu bono mensual Founder.`;
    }
  }

  await send(m.email, subject, {
    preheader: intro,
    eyebrow: annual ? 'Tu membresía está por vencer' : bySessions && !byTime ? 'Últimas sesiones' : 'Tu plan está por vencer',
    title: `Hola, ${first}`,
    intro,
    details: [
      ['Plan', m.plan_name],
      ['Vence', ends],
      ...(annual ? [] : [['Sesiones restantes', `${Math.max(m.remaining, 0)} de ${m.sessions_total}`]]),
    ],
    note,
    cta: appUrl ? { label: 'Ver mi plan', href: `${appUrl}/app` } : null,
  });
}

export function startMembershipReminders() {
  if (!SMTP_HOST) return;
  const tick = () => {
    const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', hourCycle: 'h23' }).format(new Date()));
    if (hour < REMINDER_HOURS[0] || hour > REMINDER_HOURS[1]) return;
    checkMembershipReminders()
      .then((n) => n && console.log(`[notify] Avisos de vencimiento enviados: ${n}`))
      .catch((err) => console.error('[notify] Error revisando vencimientos:', err.message));
  };
  setTimeout(tick, 60_000);
  setInterval(tick, 60 * 60_000);
}
