.PHONY: test-fast test-deep

# Keep local checks independent of the container-backed persistence and broker fixtures.
test-fast:
	npm run lint
	./node_modules/.bin/mocha --exit test/application/test_plantServerTimeline.js \
		test/application/control/testQueueMonitor.js \
		test/application/control/testSchedulerCoverage.js \
		test/application/control/testTopologyLifecycle.js \
		test/infrastructure/deploy/test_highAvailability.js \
		test/infrastructure/deploy/test_verifyCollectorCoverage.js \
		test/infrastructure/deploy/test_edgeTelemetryApplication.js \
		'test/infrastructure/ingest/codecs/test*.js' \
		test/infrastructure/ingest/sinks/test_alertSink.js \
		test/infrastructure/ingest/sinks/test_userDecisionSink.js \
		test/infrastructure/ingest/telemetry/testHistoryTelemetry.js \
		test/infrastructure/ingest/db/test_migrationProfile.js \
		test/infrastructure/persistence/clickhouse/test_clickhouseLocalHistory.js \
		test/infrastructure/persistence/pg/test_historyCheckpoint.js \
		test/infrastructure/streams/test_lokiBounds.js \
		test/infrastructure/streams/test_amqpSink.js \
		test/infrastructure/streams/testBrokerDeadlines.js \
		test/infrastructure/deploy/test_segmentPublish.js \
		test/infrastructure/sync/test_operationAmqp.js \
		'test/infrastructure/messaging/stomp/**/test*.js'

# Run in a clean checkout on the GitLab VM with the project test dependencies installed.
test-deep:
	@test "$$(uname -s)" = Linux || { echo 'Run test-deep on the Linux GitLab VM' >&2; exit 1; }
	$(MAKE) test-fast
	env -u CONTIGUOUS_TEST_PG_URL npm test
	env -u HISTORY_TEST_POSTGRES_URL -u SCADA_WRITE_FENCE_TEST_DATABASE_URL \
		./node_modules/.bin/mocha --exit 'test/integration/*Container.js' \
		test/integration/historyWriteFencePg.js test/integration/historyOutbox.js
	PYTHONPATH=src/infrastructure/deploy/ci python3 -m unittest discover -s test/infrastructure/deploy/ci -p 'test_*.py'
	python3 -m unittest discover -s test/kiosk -p 'test_*.py'
	sh scripts/test-deep-services.sh
