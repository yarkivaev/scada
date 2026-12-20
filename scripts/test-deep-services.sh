#!/bin/sh
set -eu

test "$(uname -s)" = Linux || { echo 'Run these fixtures on the Linux GitLab VM' >&2; exit 1; }

etcd_container=
checkpoint_control_container=
postgres_container=
rabbitmq_container=
second_input_broker=
rabbitmq_plugins=
cleanup() {
    status=$?
    if [ "$status" -ne 0 ] && [ -n "$rabbitmq_container" ]; then
        docker logs --tail 100 "$rabbitmq_container" >&2 || true
    fi
    if [ -n "$rabbitmq_container" ]; then docker rm -f "$rabbitmq_container" >/dev/null || true; fi
    if [ -n "$rabbitmq_plugins" ]; then rm -f "$rabbitmq_plugins"; fi
    for container in "$second_input_broker" "$postgres_container" "$checkpoint_control_container" "$etcd_container"; do
        if [ -n "$container" ]; then docker rm -f "$container" >/dev/null || true; fi
    done
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

wait_for() {
    attempts=0
    until "$@" >/dev/null 2>&1; do
        attempts=$((attempts + 1))
        if [ "$attempts" -ge 60 ]; then
            echo "Test fixture failed to become ready: $1 $2" >&2
            return 1
        fi
        sleep 1
    done
}

SCADA_TEST_ETCD_IMAGE=${SCADA_TEST_ETCD_IMAGE:-gcr.io/etcd-development/etcd:v3.5.17}
export SCADA_TEST_ETCD_IMAGE
etcd_container=$(docker run -d -p 127.0.0.1::2379 --entrypoint /usr/local/bin/etcd "$SCADA_TEST_ETCD_IMAGE" \
    --listen-client-urls http://0.0.0.0:2379 \
    --advertise-client-urls http://127.0.0.1:2379)
ETCD_TEST_URL="http://$(docker port "$etcd_container" 2379/tcp)"
export ETCD_TEST_URL
wait_for curl -fsS --max-time 2 "$ETCD_TEST_URL/health"
node test/integration/controlEtcd.js
node test/integration/controlQuorum.js
node test/integration/indexedTimeline.js

PGUSER=scada_test
PGPASSWORD=scada_test
SCADA_HISTORY_TEST_STOMP_LOGIN=history_test
SCADA_HISTORY_TEST_STOMP_PASSCODE=history_test
postgres_container=$(docker run -d -p 127.0.0.1::5432 -e "POSTGRES_USER=$PGUSER" \
    -e "POSTGRES_PASSWORD=$PGPASSWORD" -e POSTGRES_DB=scada_test postgres:16)
rabbitmq_plugins=$(mktemp)
printf '%s\n' '[rabbitmq_management,rabbitmq_stomp].' > "$rabbitmq_plugins"
chmod 644 "$rabbitmq_plugins"
rabbitmq_container=$(docker create -p 127.0.0.1::5672 -p 127.0.0.1::61613 -p 127.0.0.1::15672 \
    -e "RABBITMQ_DEFAULT_USER=$SCADA_HISTORY_TEST_STOMP_LOGIN" \
    -e "RABBITMQ_DEFAULT_PASS=$SCADA_HISTORY_TEST_STOMP_PASSCODE" rabbitmq:3.13-management-alpine)
docker cp "$rabbitmq_plugins" "$rabbitmq_container:/etc/rabbitmq/enabled_plugins"
docker start "$rabbitmq_container" >/dev/null
wait_for docker exec "$postgres_container" pg_isready -h 127.0.0.1 -U "$PGUSER" -d scada_test
SEGMENT_STATE_TEST_AMQP_URL="amqp://$SCADA_HISTORY_TEST_STOMP_LOGIN:$SCADA_HISTORY_TEST_STOMP_PASSCODE@$(docker port "$rabbitmq_container" 5672/tcp)"
export SEGMENT_STATE_TEST_AMQP_URL
wait_for node -e 'require("amqplib").connect(process.env.SEGMENT_STATE_TEST_AMQP_URL, { timeout: 1500 })
    .then(connection => connection.close()).catch(() => { process.exitCode = 1; })'
wait_for docker exec --user rabbitmq "$rabbitmq_container" rabbitmq-diagnostics -q check_port_connectivity
node test/integration/orderedTimeline.js
SCADA_HISTORY_TEST_STOMP_PORT=$(docker port "$rabbitmq_container" 61613/tcp | cut -d: -f2)
export SCADA_HISTORY_TEST_STOMP_PORT SCADA_HISTORY_TEST_STOMP_LOGIN SCADA_HISTORY_TEST_STOMP_PASSCODE
wait_for node --input-type=module -e '
    import stompit from "stompit";
    const env = process.env;
    stompit.connect({ host: "127.0.0.1", port: Number(env.SCADA_HISTORY_TEST_STOMP_PORT), timeout: 2000,
        connectHeaders: { host: "/", login: env.SCADA_HISTORY_TEST_STOMP_LOGIN, passcode: env.SCADA_HISTORY_TEST_STOMP_PASSCODE }
    }, (error, client) => {
        if (error) { process.exitCode = 1; return; }
        client.disconnect();
    });'
for migration in V0001__baseline V0013__contiguous_phase_inbox V0015__segment_write_receipts \
    V0020__segment_state_archive V0021__segment_state_archive_inbox V0022__segment_state_archive_projection_error \
    V0023__segment_state_archive_snapshot E0034__segment_command_archive \
    E0018__stream_worker_checkpoint E0019__segment_write_fence E0029__classifier_late_input \
    E0031__classifier_observation_journal E0033__canonical_late_observation_dispatch; do
    docker exec -i "$postgres_container" psql -v ON_ERROR_STOP=1 -U "$PGUSER" -d scada_test < "db/migrations/$migration.sql"
done
PGPORT="$(docker port "$postgres_container" 5432/tcp | cut -d: -f2)" PGDATABASE=scada_test PGHOST=127.0.0.1 \
    PGUSER="$PGUSER" PGPASSWORD="$PGPASSWORD" \
    node test/integration/segmentStateE2e.js
SCADA_STREAM_WORKER_TEST_JDBC="jdbc:postgresql://$(docker port "$postgres_container" 5432/tcp)/scada_test"
management_port=$(docker port "$rabbitmq_container" 15672/tcp | cut -d: -f2)
checkpoint_control_container=$(docker run -d -p 127.0.0.1::2379 --entrypoint /usr/local/bin/etcd "$SCADA_TEST_ETCD_IMAGE" \
    --listen-client-urls http://0.0.0.0:2379 --advertise-client-urls http://127.0.0.1:2379 --initial-cluster-token checkpoint-control-test)
EDGE_CHECKPOINT_CONTROL_TEST_URL="http://$(docker port "$checkpoint_control_container" 2379/tcp)"
SCADA_EDGE_CHECKPOINT_TEST_TOKEN=edge_checkpoint_fixture
SCADA_EDGE_CHECKPOINT_TEST_TARGET=fixture/phase
export EDGE_CHECKPOINT_CONTROL_TEST_URL SCADA_EDGE_CHECKPOINT_TEST_TOKEN SCADA_EDGE_CHECKPOINT_TEST_TARGET
wait_for curl -fsS --max-time 2 "$EDGE_CHECKPOINT_CONTROL_TEST_URL/health"
node test/integration/streamProcessorE2e.js
export PGUSER PGPASSWORD SCADA_STREAM_WORKER_TEST_JDBC
cd stream-processing
./resolve-dependencies.sh
sbt test assembly
second_input_broker=$(docker create -p 127.0.0.1::5672 -p 127.0.0.1::61613 -p 127.0.0.1::15672 \
    -e "RABBITMQ_DEFAULT_USER=$SCADA_HISTORY_TEST_STOMP_LOGIN" \
    -e "RABBITMQ_DEFAULT_PASS=$SCADA_HISTORY_TEST_STOMP_PASSCODE" rabbitmq:3.13-management-alpine)
docker cp "$rabbitmq_plugins" "$second_input_broker:/etc/rabbitmq/enabled_plugins"
docker start "$second_input_broker" >/dev/null
wait_for docker exec --user rabbitmq "$second_input_broker" rabbitmq-diagnostics -q check_port_connectivity
STREAM_REPLAY_SECOND_AMQP_URL="amqp://$SCADA_HISTORY_TEST_STOMP_LOGIN:$SCADA_HISTORY_TEST_STOMP_PASSCODE@$(docker port "$second_input_broker" 5672/tcp)" \
    node ../test/integration/rabbitStreamReplayE2e.js
EDGE_CHECKPOINT_TEST_SECOND_BROKER="$second_input_broker" \
EDGE_CHECKPOINT_TEST_MANAGEMENT_PORT="$management_port" \
    EDGE_CHECKPOINT_TEST_RABBIT_CONTAINER="$rabbitmq_container" \
    EDGE_CHECKPOINT_TEST_STATE_CONTAINER="$etcd_container" \
    EDGE_CHECKPOINT_TEST_CONTROL_CONTAINER="$checkpoint_control_container" \
    node ../test/integration/supervisorCheckpointHandoff.js target/scala-3.5.2/scada-stream-processing.jar
management_port=$(docker port "$rabbitmq_container" 15672/tcp | cut -d: -f2)
SCADA_HISTORY_TEST_STOMP_PORT=$(docker port "$rabbitmq_container" 61613/tcp | cut -d: -f2)
SCADA_SATURATION_LEASE_URL="postgresql://$PGUSER:$PGPASSWORD@$(docker port "$postgres_container" 5432/tcp)/scada_test" \
    python3 saturation_test.py --jar target/scala-3.5.2/scada-stream-processing.jar \
        --stomp-port "$SCADA_HISTORY_TEST_STOMP_PORT" --management-port "$management_port"
