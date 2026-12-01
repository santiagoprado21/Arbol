import { query, TODAY, TZ } from './db.js';
import { HttpError } from './auth.js';
import { EVALUATION_PRICE, memberStatus } from './membership.js';

export const LATE_CANCEL_HOURS = 12;
// The first booking of a class must come at least this many minutes ahead; once someone booked, the class is on and
// others can join until it starts. The admin is not limited.
export const BOOKING_CUTOFF_MINUTES = 90;
export const FIRST_BOOKING_CUTOFF_MESSAGE =
  'La primera reserva de una clase debe hacerse con al menos 1 hora y 30 minutos de anticipación';
export const SLOT_GENERATION_DAYS = 21;
export const FLEX_MAX_CAPACITY = 6;
// Only the admin can add a companion to an occupied 1:1; the companion pays with a session from any of their plans.
export const PERSONAL_MAX_WITH_COMPANION = 2;
// Spots the admin can grant above a full FLEX class, only by approving a spot request.
export const FLEX_EXTRA_SPOTS = 1;
export const flexCapacity = (slot, { extraSpot = false } = {}) =>
  Math.min(slot.capacity, FLEX_MAX_CAPACITY) + (extraSpot ? FLEX_EXTRA_SPOTS : 0);

// Statuses that consume a session from the client's plan.
export const CONSUMING = `('booked','attended','no_show','late_cancel')`;
// Statuses that occupy a physical spot in the class.
export const OCCUPYING = `('booked','attended','no_show')`;

export async function ensureSlots(days = SLOT_GENERATION_DAYS) {
  await query(
    `INSERT INTO class_slots (starts_at, ends_at, class_type, capacity, founders_only)
     SELECT (d::date + t.start_time::time) AT TIME ZONE '${TZ}',
            (d::date + t.start_time::time + make_interval(mins => t.duration_min)) AT TIME ZONE '${TZ}',
            t.class_type, t.capacity, t.founders_only
     FROM generate_series(${TODAY}::timestamp, (${TODAY} + $1::int)::timestamp, interval '1 day') d
     JOIN schedule_templates t ON t.active AND t.weekday = extract(dow FROM d)::int
     ON CONFLICT (starts_at, class_type) DO NOTHING`,
    [days],
  );
}

export async function activeMemberships(db, userId) {
  const { rows } = await db.query(
    `SELECT m.id, m.start_date, m.end_date, m.sessions_total, m.amount, m.payment_status, m.price_tier,
            p.name AS plan_name, p.class_type,
            (SELECT count(*)::int FROM reservations r
              WHERE r.membership_id = m.id AND r.status IN ${CONSUMING}) AS sessions_used,
            (m.end_date - ${TODAY})::int AS days_left
     FROM memberships m JOIN plans p ON p.id = m.plan_id
     WHERE m.user_id = $1 AND m.end_date >= ${TODAY}
     ORDER BY m.start_date`,
    [userId],
  );
  return rows;
}

async function lockBookableSlot(db, userId, slotId, { asAdmin }) {
  const { rows: [user] } = await db.query('SELECT id, status FROM users WHERE id = $1', [userId]);
  if (!user) throw new HttpError(404, 'Cliente no encontrado');
  if (user.status !== 'active') throw new HttpError(403, 'Tu cuenta está en pausa. Escríbenos para reactivarla.');

  const { rows: [slot] } = await db.query('SELECT * FROM class_slots WHERE id = $1 FOR UPDATE', [slotId]);
  if (!slot || slot.status !== 'open') throw new HttpError(404, 'Este horario no está disponible');

  const status = await memberStatus(db, userId);
  const startsAt = new Date(slot.starts_at);
  if (startsAt <= new Date()) throw new HttpError(400, 'Este horario ya pasó');
  if (!asAdmin && startsAt - Date.now() > status.booking_horizon_days * 864e5) {
    throw new HttpError(400, `Solo puedes reservar con ${status.booking_horizon_days} días de anticipación`);
  }

  const { rows: [{ taken }] } = await db.query(
    `SELECT count(*)::int AS taken FROM reservations WHERE slot_id = $1 AND status IN ${OCCUPYING}`,
    [slotId],
  );
  if (!asAdmin && taken === 0 && startsAt - Date.now() < BOOKING_CUTOFF_MINUTES * 6e4) {
    throw new HttpError(400, FIRST_BOOKING_CUTOFF_MESSAGE);
  }
  const { rows: [existing] } = await db.query(
    `SELECT id FROM reservations WHERE slot_id = $1 AND user_id = $2 AND status <> 'cancelled'`,
    [slotId, userId],
  );
  if (existing) throw new HttpError(409, 'Ya tienes una reserva en este horario');
  return { slot, taken, status };
}

export async function createReservation(db, userId, slotId, { asAdmin = false, extraSpot = false } = {}) {
  const { slot, taken, status } = await lockBookableSlot(db, userId, slotId, { asAdmin });
  if (slot.founders_only && !status.founder && !asAdmin) {
    throw new HttpError(403, 'Este horario es exclusivo para Founders');
  }
  const companion = asAdmin && slot.class_type === 'personal' && taken > 0;
  const capacity = slot.class_type === 'semi'
    ? flexCapacity(slot, { extraSpot: asAdmin && extraSpot })
    : companion ? Math.max(slot.capacity, PERSONAL_MAX_WITH_COMPANION) : slot.capacity;
  if (taken >= capacity) {
    throw new HttpError(409, companion ? `Una clase 1:1 admite máximo ${capacity} personas` : 'Este horario ya está lleno');
  }
  const planTypes = companion ? ['personal', 'semi'] : [slot.class_type];

  const { rows: memberships } = await db.query(
    `SELECT m.id, m.sessions_total,
            (SELECT count(*)::int FROM reservations r
              WHERE r.membership_id = m.id AND r.status IN ${CONSUMING}) AS used,
            EXISTS (SELECT 1 FROM membership_freezes f WHERE f.membership_id = m.id
                    AND ($3::timestamptz AT TIME ZONE '${TZ}')::date BETWEEN f.start_date AND f.end_date) AS frozen
     FROM memberships m JOIN plans p ON p.id = m.plan_id
     WHERE m.user_id = $1 AND p.class_type = ANY($2::text[])
       AND ($3::timestamptz AT TIME ZONE '${TZ}')::date BETWEEN m.start_date AND m.end_date
     ORDER BY p.class_type = $4 DESC, m.end_date
     FOR UPDATE OF m`,
    [userId, planTypes, slot.starts_at, slot.class_type],
  );
  if (memberships.length === 0) {
    throw new HttpError(402, companion
      ? 'Esta persona no tiene un plan 1:1 o FLEX vigente en esa fecha'
      : 'No tienes un plan activo para este tipo de clase en esa fecha');
  }
  const usable = memberships.filter((m) => !m.frozen);
  if (usable.length === 0) throw new HttpError(403, 'Tu plan está congelado en esa fecha');
  const membership = usable.find((m) => m.used < m.sessions_total);
  if (!membership) throw new HttpError(402, 'Ya usaste todas las sesiones de tu plan');

  const { rows: [reservation] } = await db.query(
    `INSERT INTO reservations (slot_id, user_id, membership_id) VALUES ($1, $2, $3) RETURNING *`,
    [slotId, userId, membership.id],
  );
  return reservation;
}

export async function createEvaluation(db, userId, slotId, { asAdmin = false } = {}) {
  const { slot, taken } = await lockBookableSlot(db, userId, slotId, { asAdmin });
  if (slot.class_type !== 'personal' || (slot.founders_only && !asAdmin)) {
    throw new HttpError(400, 'La valoración solo se agenda en horarios 1:1 libres');
  }
  if (taken > 0) throw new HttpError(409, 'Este horario 1:1 ya no está libre');

  const { rows: [pending] } = await db.query(
    `SELECT r.id FROM evaluations e JOIN reservations r ON r.id = e.reservation_id
     JOIN class_slots s ON s.id = r.slot_id
     WHERE e.user_id = $1 AND r.status = 'booked' AND s.starts_at > now()`,
    [userId],
  );
  if (pending) throw new HttpError(409, 'Ya tienes una valoración agendada');

  const { rows: [reservation] } = await db.query(
    `INSERT INTO reservations (slot_id, user_id) VALUES ($1, $2) RETURNING *`,
    [slotId, userId],
  );
  const { rows: [evaluation] } = await db.query(
    `INSERT INTO evaluations (reservation_id, user_id, amount) VALUES ($1, $2, $3) RETURNING *`,
    [reservation.id, userId, EVALUATION_PRICE],
  );
  return { reservation, evaluation };
}

export async function cancelReservation(db, reservationId, { userId, asAdmin = false }) {
  const { rows: [r] } = await db.query(
    `SELECT r.*, s.starts_at, EXISTS (SELECT 1 FROM evaluations e WHERE e.reservation_id = r.id) AS is_evaluation
     FROM reservations r JOIN class_slots s ON s.id = r.slot_id
     WHERE r.id = $1 FOR UPDATE OF r`,
    [reservationId],
  );
  if (!r || (!asAdmin && r.user_id !== userId)) throw new HttpError(404, 'Reserva no encontrada');
  if (r.status !== 'booked') throw new HttpError(400, 'Esta reserva ya no se puede cancelar');

  const hoursLeft = (new Date(r.starts_at) - Date.now()) / 36e5;
  if (hoursLeft <= 0 && !asAdmin) throw new HttpError(400, 'La clase ya comenzó');

  const status = asAdmin || hoursLeft >= LATE_CANCEL_HOURS ? 'cancelled' : 'late_cancel';
  await db.query(`UPDATE reservations SET status = $2, cancelled_at = now() WHERE id = $1`, [r.id, status]);
  await db.query(
    `UPDATE companion_requests SET status = 'cancelled', resolved_at = now() WHERE reservation_id = $1 AND status = 'pending'`,
    [r.id],
  );
  const messages = r.is_evaluation
    ? {
        cancelled: 'Valoración cancelada.',
        late_cancel: `Cancelaste con menos de ${LATE_CANCEL_HOURS} horas: la valoración se cobra igualmente.`,
      }
    : {
        cancelled: 'Reserva cancelada. La sesión vuelve a tu plan.',
        late_cancel: `Cancelaste con menos de ${LATE_CANCEL_HOURS} horas: la sesión se descuenta de tu plan.`,
      };
  return { status, message: messages[status] };
}
