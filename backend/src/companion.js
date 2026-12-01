import { HttpError } from './auth.js';
import { OCCUPYING, createReservation } from './booking.js';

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
    `SELECT id FROM companion_requests WHERE reservation_id = $1 AND status = 'pending'`,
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

  const { rows: [request] } = await db.query(
    `INSERT INTO companion_requests (reservation_id, companion_id) VALUES ($1, $2) RETURNING *`,
    [reservationId, companion.id],
  );
  return { request, companion_name: companion.full_name };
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
  return { status: 'approved', reservation };
}
