import { Router } from 'express';
import { query, tx, TODAY, TZ } from '../db.js';
import { HttpError, requireAuth } from '../auth.js';
import {
  BOOKING_CUTOFF_MINUTES,
  LATE_CANCEL_HOURS,
  OCCUPYING,
  activeMemberships,
  cancelReservation,
  createEvaluation,
  createReservation,
  ensureSlots,
} from '../booking.js';
import {
  BOOKING_HORIZON_DAYS,
  EVALUATION_PRICE,
  FOUNDER_BOOKING_HORIZON_DAYS,
  FREEZE_POLICY,
  creditableEvaluation,
  freezeMembership,
  memberStatus,
  membershipFreezes,
} from '../membership.js';
import { notifyCompanionRequest, notifyReservation, notifySpotRequest } from '../notify.js';
import { requestSpot } from '../spots.js';
import { requestCompanion, requestToJoin } from '../companion.js';
import { loadProgress } from '../progress.js';

const router = Router();

router.get('/plans', async (_req, res) => {
  const { rows } = await query(
    `SELECT id, code, name, class_type, sessions, duration_months, price_regular, price_founder, price_founder_bonus
     FROM plans WHERE active ORDER BY class_type DESC, sessions`,
  );
  res.json({ plans: rows });
});

router.get('/config', (_req, res) => {
  res.json({
    lateCancelHours: LATE_CANCEL_HOURS,
    bookingCutoffMinutes: BOOKING_CUTOFF_MINUTES,
    bookingHorizonDays: BOOKING_HORIZON_DAYS,
    founderBookingHorizonDays: FOUNDER_BOOKING_HORIZON_DAYS,
    evaluationPrice: EVALUATION_PRICE,
    freezePolicy: FREEZE_POLICY,
  });
});

router.use(requireAuth);

router.get('/slots', async (req, res) => {
  await ensureSlots();
  const status = await memberStatus({ query }, req.user.id);
  const { rows: [{ has_personal }] } = await query(
    `SELECT EXISTS (SELECT 1 FROM memberships m JOIN plans p ON p.id = m.plan_id
                    WHERE m.user_id = $1 AND p.class_type = 'personal' AND m.end_date >= ${TODAY}) AS has_personal`,
    [req.user.id],
  );
  const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 22);
  const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '') ? req.query.from : null;
  const { rows } = await query(
    `SELECT s.id, s.starts_at, s.ends_at, s.class_type, s.capacity, s.founders_only,
            (SELECT count(*)::int FROM reservations r WHERE r.slot_id = s.id AND r.status IN ${OCCUPYING}) AS taken,
            (SELECT r.id FROM reservations r WHERE r.slot_id = s.id AND r.user_id = $3 AND r.status = 'booked' LIMIT 1)
              AS my_reservation_id,
            (SELECT cr.id FROM companion_requests cr JOIN reservations r ON r.id = cr.reservation_id
             WHERE r.slot_id = s.id AND cr.companion_id = $3 AND cr.requested_by = 'companion' AND cr.status = 'pending'
             LIMIT 1) AS my_join_request_id,
            (SELECT sr.id FROM spot_requests sr WHERE sr.slot_id = s.id AND sr.user_id = $3 AND sr.status = 'pending'
             LIMIT 1) AS my_spot_request_id
     FROM class_slots s
     WHERE s.status = 'open' AND (NOT s.founders_only OR $4::bool)
       AND (s.class_type = 'semi' OR ($5::bool AND (
             SELECT count(*) FILTER (WHERE e.id IS NULL) <= 1 AND count(*) FILTER (WHERE e.id IS NOT NULL) = 0
             FROM reservations r LEFT JOIN evaluations e ON e.reservation_id = r.id
             WHERE r.slot_id = s.id AND r.user_id <> $3 AND r.status IN ${OCCUPYING})))
       AND s.starts_at >= (coalesce($1::date, ${TODAY}))::timestamp AT TIME ZONE '${TZ}'
       AND s.starts_at < (coalesce($1::date, ${TODAY}) + $2::int)::timestamp AT TIME ZONE '${TZ}'
     ORDER BY s.starts_at, s.class_type`,
    [from, days, req.user.id, status.founder, has_personal],
  );
  res.json({ slots: rows });
});

router.get('/evaluation/slots', async (req, res) => {
  await ensureSlots();
  const status = await memberStatus({ query }, req.user.id);
  const { rows } = await query(
    `SELECT s.id, s.starts_at, s.ends_at
     FROM class_slots s
     WHERE s.status = 'open' AND s.class_type = 'personal' AND NOT s.founders_only
       AND s.starts_at > now() + make_interval(mins => ${BOOKING_CUTOFF_MINUTES})
       AND s.starts_at <= now() + make_interval(days => $1)
       AND NOT EXISTS (SELECT 1 FROM reservations r WHERE r.slot_id = s.id AND r.status IN ${OCCUPYING})
     ORDER BY s.starts_at`,
    [status.booking_horizon_days],
  );
  res.json({ slots: rows });
});

router.get('/me/memberships', async (req, res) => {
  const db = { query };
  const [memberships, status, credit] = await Promise.all([
    activeMemberships(db, req.user.id),
    memberStatus(db, req.user.id),
    creditableEvaluation(db, req.user.id),
  ]);
  const freezes = await membershipFreezes(db, memberships.map((m) => m.id));
  res.json({
    memberships: memberships.map((m) => ({ ...m, freezes: freezes[m.id] || [] })),
    status,
    evaluation_credit: credit?.amount ?? 0,
  });
});

router.post('/me/memberships/:id/freezes', async (req, res) => {
  const b = req.body || {};
  const result = await tx((db) =>
    freezeMembership(db, Number(req.params.id), {
      startDate: b.start_date,
      days: b.days,
      reason: b.reason,
      userId: req.user.id,
    }),
  );
  res.status(201).json(result);
});

router.get('/me/reservations', async (req, res) => {
  const { rows } = await query(
    `SELECT r.id, r.status, r.created_at, s.starts_at, s.ends_at, s.class_type,
            e.id IS NOT NULL AS is_evaluation, e.amount AS evaluation_amount, e.payment_status AS evaluation_payment,
            (SELECT count(*)::int FROM reservations o WHERE o.slot_id = r.slot_id AND o.status IN ${OCCUPYING}) AS occupants,
            (SELECT json_build_object('id', cr.id, 'status', cr.status, 'companion_name', c.full_name)
             FROM companion_requests cr JOIN users c ON c.id = cr.companion_id
             WHERE cr.reservation_id = r.id AND cr.requested_by = 'host' AND cr.status <> 'cancelled'
             ORDER BY cr.created_at DESC LIMIT 1) AS companion_request
     FROM reservations r JOIN class_slots s ON s.id = r.slot_id
     LEFT JOIN evaluations e ON e.reservation_id = r.id
     WHERE r.user_id = $1 AND s.starts_at >= now() - interval '30 days'
     ORDER BY s.starts_at DESC`,
    [req.user.id],
  );
  res.json({ reservations: rows });
});

router.post('/me/reservations/:id/companion', async (req, res) => {
  const result = await tx((db) => requestCompanion(db, req.user.id, Number(req.params.id), req.body?.identifier));
  notifyCompanionRequest(result.request.id, 'requested');
  res.status(201).json(result);
});

router.post('/slots/:id/join-request', async (req, res) => {
  const result = await tx((db) => requestToJoin(db, req.user.id, Number(req.params.id)));
  notifyCompanionRequest(result.request.id, 'requested');
  res.status(201).json(result);
});

router.post('/slots/:id/spot-request', async (req, res) => {
  const result = await tx((db) => requestSpot(db, req.user.id, Number(req.params.id)));
  notifySpotRequest(result.request.id, 'requested');
  res.status(201).json(result);
});

router.delete('/me/spot-requests/:id', async (req, res) => {
  const { rows: [row] } = await query(
    `UPDATE spot_requests SET status = 'cancelled', resolved_at = now()
     WHERE id = $1 AND user_id = $2 AND status = 'pending' RETURNING id`,
    [Number(req.params.id), req.user.id],
  );
  if (!row) throw new HttpError(404, 'Solicitud no encontrada');
  res.json({ ok: true });
});

router.delete('/me/companion-requests/:id', async (req, res) => {
  const { rows: [row] } = await query(
    `UPDATE companion_requests cr SET status = 'cancelled', resolved_at = now()
     FROM reservations r
     WHERE cr.id = $1 AND r.id = cr.reservation_id AND cr.status = 'pending'
       AND CASE cr.requested_by WHEN 'host' THEN r.user_id = $2 ELSE cr.companion_id = $2 END
     RETURNING cr.id`,
    [Number(req.params.id), req.user.id],
  );
  if (!row) throw new HttpError(404, 'Solicitud no encontrada');
  res.json({ ok: true });
});

router.get('/me/progress', async (req, res) => {
  res.json(await loadProgress({ query }, req.user.id));
});

router.post('/reservations', async (req, res) => {
  const reservation = await tx((db) =>
    createReservation(db, req.user.id, Number(req.body?.slot_id)),
  );
  notifyReservation(reservation.id, 'booked');
  res.status(201).json({ reservation });
});

router.post('/evaluations', async (req, res) => {
  const result = await tx((db) => createEvaluation(db, req.user.id, Number(req.body?.slot_id)));
  notifyReservation(result.reservation.id, 'booked');
  res.status(201).json(result);
});

router.delete('/reservations/:id', async (req, res) => {
  const id = Number(req.params.id);
  const result = await tx((db) => cancelReservation(db, id, { userId: req.user.id }));
  notifyReservation(id, 'cancelled');
  res.json(result);
});

export default router;
