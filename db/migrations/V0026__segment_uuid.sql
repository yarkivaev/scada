-- Run transactionally as the schema migration owner, before starting UUID readers.
SET LOCAL lock_timeout = '5s';
LOCK TABLE segments, phase_identity, segment_worker_projection IN ACCESS EXCLUSIVE MODE;
ALTER TABLE segments ADD COLUMN segment_id uuid;
CREATE INDEX segment_worker_projection_start ON segment_worker_projection(machine,kind,projected_start,name);

-- Metadata only. Never enqueue a historical export or invalidate a live revision.
-- Do not accidentally enable a trigger configured as disabled/replica/always.
DO $$ BEGIN
    IF EXISTS (SELECT FROM pg_trigger WHERE tgrelid='segments'::regclass AND NOT tgisinternal AND tgenabled <> 'O') THEN
        RAISE EXCEPTION 'Unexpected segments trigger mode';
    END IF;
END $$;
ALTER TABLE segments DISABLE TRIGGER USER;
UPDATE segments s SET segment_id=i.segment_id FROM phase_identity i
WHERE (i.machine,i.kind,i.start_time,i.name)=(s.machine,s.kind,s.start_time,s.name);
-- A changed name retires the previous binding, just as the old reader did.
CREATE UNIQUE INDEX segments_segment_id_key ON segments(segment_id);
WITH candidates AS (
    SELECT w.machine,w.kind,w.projected_start,w.name,(array_agg(w.segment_id))[1] AS id
    FROM segment_worker_projection w
    WHERE w.kind='phase' AND NOT EXISTS (SELECT FROM segments s WHERE s.segment_id=w.segment_id)
    GROUP BY w.machine,w.kind,w.projected_start,w.name HAVING count(*)=1
)
UPDATE segments s SET segment_id=c.id FROM candidates c
WHERE s.segment_id IS NULL AND (s.machine,s.kind,s.start_time,s.name)=(c.machine,c.kind,c.projected_start,c.name);
UPDATE segments SET segment_id=gen_random_uuid() WHERE segment_id IS NULL;
ALTER TABLE segments ENABLE TRIGGER USER;
ALTER TABLE segments ALTER COLUMN segment_id SET NOT NULL;
ALTER TABLE segments ADD CONSTRAINT segments_segment_id_key UNIQUE USING INDEX segments_segment_id_key;

-- A buffered worker phase may become visible long after its delivery.
CREATE FUNCTION assign_segment_uuid() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
    IF TG_OP='UPDATE' THEN
        IF NEW.segment_id IS DISTINCT FROM OLD.segment_id OR
           (NEW.name IS NOT DISTINCT FROM OLD.name AND NEW.machine IS NOT DISTINCT FROM OLD.machine
            AND NEW.kind IS NOT DISTINCT FROM OLD.kind) THEN RETURN NEW; END IF;
        NEW.segment_id := NULL;
    END IF;
    -- Replica-only writers can insert legacy rows without worker table privileges.
    IF NEW.segment_id IS NULL AND NEW.kind='phase'
       AND has_table_privilege('segment_worker_projection','SELECT')
       AND has_table_privilege('segments','SELECT') THEN
        SELECT (array_agg(w.segment_id))[1] INTO NEW.segment_id FROM segment_worker_projection w
        WHERE w.machine=NEW.machine AND w.kind=NEW.kind AND w.projected_start=NEW.start_time AND w.name=NEW.name
          AND NOT EXISTS (SELECT FROM segments s WHERE s.segment_id=w.segment_id)
        HAVING count(*)=1;
    END IF;
    NEW.segment_id := coalesce(NEW.segment_id,gen_random_uuid());
    RETURN NEW;
END $$;
CREATE TRIGGER segments_assign_uuid BEFORE INSERT OR UPDATE OF machine,kind,name ON segments
    FOR EACH ROW EXECUTE FUNCTION assign_segment_uuid();
DROP TABLE phase_identity;
