import { TZ } from './db.js';
import { HttpError } from './auth.js';
import { BOOKING_CUTOFF_MINUTES, OCCUPYING, createReservation, flexCapacity } from './booking.js';
import { memberStatus } from './membership.js';

const occupied = async (db, slotId) => {
  const { rows: [{ taken }] } = await db.query(
    `SELECT count(*)::int AS taken FROM reservations WHERE slot_id = $1 AND status IN ${OCCUPYING}`,
    [slotId],
  );
  return taken;
};

export async function requestSpot(db, userId, slotId) {
  const { rows: [slot] } = await db.query('SELECT * FROM class_slots WHERE id = $1 FOR UPDATE', [slotId]);
  if (!slot || slot.status !== 'open' || slot.class_type !== 'semi') throw new HttpError(404, 'Este horario no está disponible');

  const status = await memberStatus(db, userId);
  const msLeft = new Date(slot.starts_at) - Date.now();
  if (msLeft <= 0) throw new HttpError(400, 'Este horario ya pasó');
  if (msLeft < BOOKING_CUTOFF_MINUTES * 6e4) throw new HttpError(400, 'Las reservas cierran 1 hora y 30 minutos antes de la clase');
  if (msLeft > status.booking_horizon_days * 864e5) {
    throw new HttpError(400, `Solo puedes reservar con ${status.booking_horizon_days} días de anticipación`);
  }
  if (slot.founders_only && !status.founder) throw new HttpError(403, 'Este horario es exclusivo para Founders');

  const { rows: [mine] } = await db.query(
    `SELECT 1 FROM reservations WHERE slot_id = $1 AND user_id = $2 AND status <> 'cancelled'`,
    [slotId, userId],
  );
  if (mine) throw new HttpError(409, 'Ya tienes una reserva en este horario');
  const taken = await occupied(db, slotId);
  if (taken < flexCapacity(slot)) throw new HttpError(409, 'Esta clase tiene cupos libres: puedes reservarla directamente');
  if (taken >= flexCapacity(slot, { extraSpot: true })) throw new HttpError(409, 'Esta clase ya no admite más personas');

  const { rows: [plan] } = await db.query(
    `SELECT 1 FROM memberships m JOIN plans p ON p.id = m.plan_id
     WHERE m.user_id = $1 AND p.class_type = 'semi'
       AND ($2::timestamptz AT TIME ZONE '${TZ}')::date BETWEEN m.start_date AND m.end_date`,
    [userId, slot.starts_at],
  );
  if (!plan) throw new HttpError(402, 'Necesitas un plan FLEX vigente en esa fecha para solicitar cupo');

  const { rows: [pending] } = await db.query(
    `SELECT 1 FROM spot_requests WHERE slot_id = $1 AND user_id = $2 AND status = 'pending'`,
    [slotId, userId],
  );
  if (pending) throw new HttpError(409, 'Ya enviaste una solicitud para esta clase');
  const { rows: [request] } = await db.query(
    `INSERT INTO spot_requests (slot_id, user_id) VALUES ($1, $2) RETURNING *`,
    [slotId, userId],
  );
  return { request };
}

// Once the class reaches its cap with the extra spot, the remaining pending requests are rejected.
export async function resolveSpotRequest(db, requestId, approve) {
  const { rows: [req] } = await db.query(`SELECT * FROM spot_requests WHERE id = $1 FOR UPDATE`, [requestId]);
  if (!req) throw new HttpError(404, 'Solicitud no encontrada');
  if (req.status !== 'pending') throw new HttpError(409, 'Esta solicitud ya fue resuelta');

  if (!approve) {
    await db.query(`UPDATE spot_requests SET status = 'rejected', resolved_at = now() WHERE id = $1`, [requestId]);
    return { status: 'rejected' };
  }
  const reservation = await createReservation(db, req.user_id, req.slot_id, { asAdmin: true, extraSpot: true });
  await db.query(
    `UPDATE spot_requests SET status = 'approved', resolved_at = now(), reservation_id = $2 WHERE id = $1`,
    [requestId, reservation.id],
  );
  const { rows: [slot] } = await db.query('SELECT * FROM class_slots WHERE id = $1', [req.slot_id]);
  let autoRejected = [];
  if ((await occupied(db, req.slot_id)) >= flexCapacity(slot, { extraSpot: true })) {
    const { rows } = await db.query(
      `UPDATE spot_requests SET status = 'rejected', resolved_at = now()
       WHERE slot_id = $1 AND status = 'pending' RETURNING id`,
      [req.slot_id],
    );
    autoRejected = rows.map((r) => r.id);
  }
  return { status: 'approved', reservation, autoRejected };
}
