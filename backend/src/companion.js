import { TZ } from './db.js';
import { HttpError } from './auth.js';
import { BOOKING_CUTOFF_MINUTES, OCCUPYING, createReservation } from './booking.js';
import { memberStatus } from './membership.js';

async function hasPendingPair(db, reservationId, companionId) {
  const { rows } = await db.query(
    `SELECT 1 FROM companion_requests WHERE reservation_id = $1 AND companion_id = $2 AND status = 'pending'`,
    [reservationId, companionId],
  );
  return rows.length > 0;
}

export async function requestCompanion(db, userId, reservationId, identifier) {
  const { rows: [r] } = await db.query(
    `SELECT r.id, r.user_id, r.status, r.slot_id, s.class_type, s.starts_at,
            EXISTS (SELECT 1 FROM evaluations e WHERE e.reservation_id = r.id) AS is_evaluation,
            (SELECT count(*)::int FROM reservations o WHERE o.slot_id = r.slot_id AND o.status IN ${OCCUPYING}) AS occupants
     FROM reservations r JOIN class_slots s ON s.id = r.slot_id
     WHERE r.id = $1 FOR UPDATE OF r`,
    [reservationId],
  );
  if (!r || r.user_id !== userId) throw new HttpError(404, 'Reserva no encontrada');
  if (r.status !== 'booked' || r.class_type !== 'personal' || r.is_evaluation) {
    throw new HttpError(400, 'El cupo extra solo se solicita en sesiones 1:1 reservadas');
  }
  if (new Date(r.starts_at) <= new Date()) throw new HttpError(400, 'Esta sesión ya pasó');
  if (r.occupants > 1) throw new HttpError(409, 'Esta sesión ya tiene acompañante');

  const { rows: [pending] } = await db.query(
    `SELECT id FROM companion_requests WHERE reservation_id = $1 AND status = 'pending' AND requested_by = 'host'`,
    [reservationId],
  );
  if (pending) throw new HttpError(409, 'Ya tienes una solicitud pendiente para esta sesión');

  const key = String(identifier || '').trim();
  if (!key) throw new HttpError(400, 'Escribe el correo o la cédula de tu acompañante');
  const { rows: [companion] } = await db.query(
    `SELECT id, full_name, status FROM users
     WHERE role = 'client' AND (lower(email) = lower($1) OR cedula = $1)`,
    [key],
  );
  if (!companion || companion.status !== 'active') {
    throw new HttpError(404, 'No encontramos una cuenta activa con ese correo o cédula. Tu acompañante debe registrarse primero.');
  }
  if (companion.id === userId) throw new HttpError(400, 'El acompañante debe ser otra persona');
  if (await hasPendingPair(db, reservationId, companion.id)) {
    throw new HttpError(409, 'Esa persona ya pidió unirse a esta sesión; el estudio la está revisando');
  }

  const { rows: [request] } = await db.query(
    `INSERT INTO companion_requests (reservation_id, companion_id) VALUES ($1, $2) RETURNING *`,
    [reservationId, companion.id],
  );
  return { request, companion_name: companion.full_name };
}

// A client with a 1:1 plan asks to join a 1:1 that someone else already booked; the host's identity stays private.
export async function requestToJoin(db, userId, slotId) {
  const { rows: [slot] } = await db.query('SELECT * FROM class_slots WHERE id = $1 FOR UPDATE', [slotId]);
  if (!slot || slot.status !== 'open' || slot.class_type !== 'personal') throw new HttpError(404, 'Este horario no está disponible');

  const status = await memberStatus(db, userId);
  const msLeft = new Date(slot.starts_at) - Date.now();
  if (msLeft <= 0) throw new HttpError(400, 'Este horario ya pasó');
  if (msLeft < BOOKING_CUTOFF_MINUTES * 6e4) throw new HttpError(400, 'Las reservas cierran 1 hora y 30 minutos antes de la clase');
  if (msLeft > status.booking_horizon_days * 864e5) {
    throw new HttpError(400, `Solo puedes reservar con ${status.booking_horizon_days} días de anticipación`);
  }
  if (slot.founders_only && !status.founder) throw new HttpError(403, 'Este horario es exclusivo para Founders');

  const { rows: occupants } = await db.query(
    `SELECT r.id, r.user_id, e.id IS NOT NULL AS is_evaluation
     FROM reservations r LEFT JOIN evaluations e ON e.reservation_id = r.id
     WHERE r.slot_id = $1 AND r.status IN ${OCCUPYING}`,
    [slotId],
  );
  if (occupants.length === 0) throw new HttpError(409, 'Este horario está libre: puedes reservarlo directamente');
  if (occupants.some((o) => o.user_id === userId)) throw new HttpError(409, 'Ya estás en esta sesión');
  if (occupants.length > 1 || occupants[0].is_evaluation) throw new HttpError(409, 'Esta sesión ya no admite más personas');

  const { rows: [plan] } = await db.query(
    `SELECT 1 FROM memberships m JOIN plans p ON p.id = m.plan_id
     WHERE m.user_id = $1 AND p.class_type = 'personal'
       AND ($2::timestamptz AT TIME ZONE '${TZ}')::date BETWEEN m.start_date AND m.end_date`,
    [userId, slot.starts_at],
  );
  if (!plan) throw new HttpError(402, 'Necesitas un plan 1:1 vigente en esa fecha para solicitar cupo');

  const host = occupants[0];
  if (await hasPendingPair(db, host.id, userId)) throw new HttpError(409, 'Ya enviaste una solicitud para esta sesión');
  const { rows: [request] } = await db.query(
    `INSERT INTO companion_requests (reservation_id, companion_id, requested_by) VALUES ($1, $2, 'companion') RETURNING *`,
    [host.id, userId],
  );
  return { request };
}

// Approving books the companion as the admin would, so plan and capacity rules stay in createReservation.
export async function resolveCompanionRequest(db, requestId, approve) {
  const { rows: [req] } = await db.query(
    `SELECT cr.*, r.slot_id, r.status AS reservation_status
     FROM companion_requests cr JOIN reservations r ON r.id = cr.reservation_id
     WHERE cr.id = $1 FOR UPDATE OF cr`,
    [requestId],
  );
  if (!req) throw new HttpError(404, 'Solicitud no encontrada');
  if (req.status !== 'pending') throw new HttpError(409, 'Esta solicitud ya fue resuelta');

  if (!approve) {
    await db.query(`UPDATE companion_requests SET status = 'rejected', resolved_at = now() WHERE id = $1`, [requestId]);
    return { status: 'rejected' };
  }
  if (req.reservation_status !== 'booked') throw new HttpError(409, 'La reserva original ya no está activa');
  const reservation = await createReservation(db, req.companion_id, req.slot_id, { asAdmin: true });
  await db.query(
    `UPDATE companion_requests SET status = 'approved', resolved_at = now(), companion_reservation_id = $2 WHERE id = $1`,
    [requestId, reservation.id],
  );
  const { rows: others } = await db.query(
    `UPDATE companion_requests SET status = 'rejected', resolved_at = now()
     WHERE reservation_id = $1 AND status = 'pending' RETURNING id`,
    [req.reservation_id],
  );
  return { status: 'approved', reservation, autoRejected: others.map((o) => o.id) };
}
