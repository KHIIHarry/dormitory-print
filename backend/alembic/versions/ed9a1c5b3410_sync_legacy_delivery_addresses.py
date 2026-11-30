"""Synchronize verified same-campus address changes for unstarted deliveries."""
from alembic import op

revision = 'ed9a1c5b3410'
down_revision = 'ce72aa117014'
branch_labels = None
depends_on = None


def upgrade():
    # Prevent the backfill from racing with a change or start on the old API.
    op.execute("""
        LOCK TABLE orders, delivery_slots, delivery_assignments, delivery_batches
        IN EXCLUSIVE MODE NOWAIT
    """)
    op.execute("""
        WITH eligible AS (
            SELECT a.id AS assignment_id, o.id AS order_id, b.id AS batch_id,
                   b.status = 'PUBLISHED' AS published,
                   jsonb_build_object(
                       'locationId', l.id, 'name', l.name, 'type', l.type,
                       'x', l.x, 'y', l.y, 'mapVersion', l.map_version,
                       'campusId', l.campus_id, 'campusName', c.name
                   ) AS location_snapshot
              FROM delivery_assignments a
              JOIN orders o ON o.id = a.order_id
              JOIN delivery_batches b ON b.id = a.batch_id
              JOIN delivery_locations l ON l.id = o.location_id
              JOIN campuses c ON c.id = l.campus_id
              JOIN delivery_locations previous
                ON previous.id = COALESCE(a.data -> 'locationSnapshot' ->> 'locationId',
                                          a.data -> 'locationSnapshot' ->> 'id')
               AND previous.campus_id = c.id
              JOIN delivery_slots s ON s.id = COALESCE(o.confirmed_slot_id, o.requested_slot_id)
              LEFT JOIN delivery_slots batch_slot
                ON batch_slot.id = COALESCE(b.slot_id, b.data ->> 'slotId',
                      b.data ->> 'slot_id', b.data -> 'slotSnapshot' ->> 'id')
              LEFT JOIN delivery_groups g ON g.id = b.group_id
             WHERE a.active AND a.address_review AND o.address_review
               AND a.status = 'PLANNED' AND a.data ->> 'startedAt' IS NULL
               AND o.deleted_at IS NULL AND b.deleted_at IS NULL
               AND o.status IN ('PENDING_CONFIRMATION', 'PENDING_PRINT', 'READY_FOR_DELIVERY')
               AND b.status IN ('PLANNED', 'PUBLISHED', 'POSTPONED')
               AND l.enabled AND previous.id <> l.id
               AND s.campus_id = c.id AND b.campus_id = c.id
               AND (COALESCE(b.slot_id, b.data ->> 'slotId', b.data ->> 'slot_id',
                       b.data -> 'slotSnapshot' ->> 'id') IS NULL
                    OR (batch_slot.id = s.id AND batch_slot.campus_id = c.id))
               AND (b.group_id IS NULL OR (g.campus_id = c.id AND g.slot_id = batch_slot.id))
               AND a.data -> 'addressReviewHistory' -> -1 ->> 'decision' IS DISTINCT FROM 'REJECTED'
               AND NOT EXISTS (
                   SELECT 1 FROM delivery_assignments member
                   JOIN orders member_order ON member_order.id = member.order_id
                   LEFT JOIN delivery_locations destination ON destination.id = member_order.location_id
                   WHERE member.batch_id = b.id AND member.active
                     AND destination.campus_id IS DISTINCT FROM c.id
               )
               AND COALESCE(o.data -> 'locationSnapshot' ->> 'id',
                            o.data -> 'locationSnapshot' ->> 'locationId') = l.id
               AND o.data -> 'locationSnapshot' ->> 'campusId' = c.id
        ), synced AS (
            UPDATE delivery_assignments a
               SET address_review = false,
                   data = a.data || jsonb_build_object('locationSnapshot', e.location_snapshot)
                          || CASE WHEN e.published
                                  THEN jsonb_build_object('locationChangedAt', CURRENT_TIMESTAMP)
                                  ELSE '{}'::jsonb END,
                   version = a.version + 1, updated_at = CURRENT_TIMESTAMP
              FROM eligible e
             WHERE a.id = e.assignment_id
         RETURNING a.order_id, a.batch_id
        ), updated_orders AS (
            UPDATE orders o
               SET address_review = false,
                   data = jsonb_set(o.data, '{history}', jsonb_build_array(jsonb_build_object(
                       'title', '配送楼栋已同步', 'time', CURRENT_TIMESTAMP,
                       'description', '已同步最新配送地址。'
                   )) || COALESCE(o.data -> 'history', '[]'::jsonb)),
                   version = o.version + 1, updated_at = CURRENT_TIMESTAMP
             WHERE o.id IN (SELECT order_id FROM synced)
        )
        UPDATE delivery_batches b
           SET version = b.version + 1, updated_at = CURRENT_TIMESTAMP
         WHERE b.id IN (SELECT batch_id FROM synced)
    """)


def downgrade():
    # Synced destinations represent the customer's intent. Keep them on downgrade.
    pass
