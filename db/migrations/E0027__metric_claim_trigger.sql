-- Install a claim-preserving metric trigger function for applications to select.
-- The existing metrics_history binding remains the default.
CREATE OR REPLACE FUNCTION history_from_metric_claim()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
DECLARE
    mapping RECORD;
    moment BIGINT;
    inserted INTEGER;
BEGIN
    moment := floor(extract(epoch FROM NEW.ts) * 1000)::bigint;
    FOR mapping IN SELECT * FROM history_topics WHERE topic = NEW.topic ORDER BY machine LOOP
        INSERT INTO history_observations(machine, channel, time_ms, event_id, value)
            VALUES (mapping.machine, mapping.channel, moment, md5(NEW.topic || ':' || moment::text || ':' || NEW.value::text), NEW.value)
            ON CONFLICT DO NOTHING;
        GET DIAGNOSTICS inserted = ROW_COUNT;

        IF inserted > 0 AND NEW.ts >= now() - make_interval(days => mapping.retention_days) THEN
            -- The bucket row serializes producers. A recorded cursor or end invalidates the token.
            INSERT INTO history_work(id, machine, from_ms, until_ms)
                VALUES (md5(mapping.machine || ':' || (moment / mapping.bucket_ms)::text)::uuid, mapping.machine, moment, moment)
                ON CONFLICT (id) DO UPDATE SET
                    token = CASE WHEN history_work.cursor_ms IS NULL AND history_work.end_ms IS NULL
                        THEN history_work.token ELSE gen_random_uuid() END,
                    cursor_ms = NULL,
                    end_ms = NULL,
                    from_ms = least(history_work.from_ms, excluded.from_ms),
                    until_ms = greatest(history_work.until_ms, excluded.until_ms);
        END IF;
    END LOOP;
    RETURN NEW;
END $function$;
