.PHONY: test-fast test-deep test-deep-node test-deep-persistence test-deep-tools test-deep-services test-heavy test-functional

# Keep local checks independent of the container-backed persistence and broker fixtures.
test-fast:
	npm run lint
	./node_modules/.bin/mocha --exit 'test/application/dsl/test*.js' 'test/application/monitoring/test*.js' test/application/test_plantServerTimeline.js \
		test/domain/timeline/test_taggedCycleWindows.js \
		test/infrastructure/persistence/sqlite/test_metricBlock.js \
		test/infrastructure/persistence/clickhouse/test_metricsQuery.js \
		test/infrastructure/persistence/clickhouse/test_gapMetricsQuery.js \
		'test/application/segmentState/test*.js' \
		'test/application/streamProcessing/test*.js' \
		test/infrastructure/http/plant/streams/test_timelineStream.js \
		test/infrastructure/http/plant/routes/test_timelineRoute.js \
		test/infrastructure/http/plant/routes/test_operationRoute.js \
		test/infrastructure/fleet/testFleet.js test/application/control/testQueueMonitor.js \
		test/application/control/testServices.js test/application/control/testEdgeController.js \
		test/application/control/testMemberBudget.js \
		test/charts/test_etcdMember.js \
		test/application/control/testScheduler.js test/application/control/testAssignmentHold.js test/application/control/testSelectiveHold.js \
		test/application/control/testSchedulerCoverage.js \
		test/application/runtime/testCollectorControlObserver.js \
		test/application/runtime/testModbusDelivery.js test/application/runtime/testDeliveryProgress.js test/application/runtime/testAdmissionAccounting.js test/infrastructure/persistence/pg/test_pgOperations.js \
		test/application/control/testTopologyLifecycle.js \
		test/infrastructure/deploy/test_highAvailability.js test/infrastructure/deploy/test_queueInventory.js \
		test/infrastructure/deploy/test_stagingClassifyCheckpoint.js \
		test/infrastructure/deploy/test_verifyCollectorCoverage.js \
		test/infrastructure/deploy/test_edgeTelemetryApplication.js \
		'test/infrastructure/ingest/codecs/test*.js' \
		test/infrastructure/ingest/mysql40/test_scramble.js \
		test/infrastructure/ingest/sinks/test_alertSink.js \
		test/infrastructure/ingest/sinks/test_userDecisionSink.js \
		test/infrastructure/persistence/pg/test_phaseReplicaCoverage.js \
		test/infrastructure/persistence/pg/test_segmentStateArchive.js \
		test/infrastructure/ingest/telemetry/testHistoryTelemetry.js \
		test/infrastructure/ingest/db/test_migrationProfile.js \
		test/infrastructure/persistence/clickhouse/test_clickhouseLocalHistory.js \
		test/infrastructure/persistence/pg/test_historyCheckpoint.js \
		test/infrastructure/streams/test_lokiBounds.js \
		test/infrastructure/streams/test_modbusDial.js \
		test/infrastructure/streams/test_amqpSink.js \
		test/infrastructure/streams/test_replayTLS.js \
		test/infrastructure/streams/testBrokerDeadlines.js \
		test/infrastructure/deploy/test_segmentPublish.js \
		test/infrastructure/sync/test_operationAmqp.js test/infrastructure/sync/test_telemetryBatch.js \
		test/application/siteRuntime/testTelemetryIntervals.js \
		test/infrastructure/sync/test_operationPacket.js test/infrastructure/sync/test_operationTransaction.js \
		test/infrastructure/streams/test_amqpSource.js \
		'test/infrastructure/messaging/stomp/**/test*.js'

# Run in a clean checkout on the GitLab VM with the project test dependencies installed.
test-deep:
	@test "$$(uname -s)" = Linux || { echo 'Run test-deep on the Linux GitLab VM' >&2; exit 1; }
	@test -n "$$ETCD_TEST_URL" || { echo 'Supply a disposable etcd service' >&2; exit 1; }
	timeout 300 $(MAKE) -k test-functional test-deep-tools

# Run every Node test except the explicit slow fixture groups. The full Node
# suite also remains mandatory in the main release workflow.
test-functional:
	npm run lint
	./node_modules/.bin/mocha --exit 'test/**/test*.js' $(addprefix --exclude=,$(shell cat scripts/container-fixtures.txt))
	node test/integration/controlProtocol.js
	node test/integration/fleetEtcd.js
	node test/integration/indexedTimeline.js

test-heavy:
	@test "$$GITHUB_REF" = refs/heads/main && test "$$GITHUB_REF_PROTECTED" = true && test "$$GITHUB_EVENT_NAME" = push
	$(MAKE) -k test-deep-node test-deep-persistence test-deep-services

test-deep-node:
	env -u CONTIGUOUS_TEST_PG_URL npm test

test-deep-persistence:
	env -u HISTORY_TEST_POSTGRES_URL -u SCADA_WRITE_FENCE_TEST_DATABASE_URL \
		./node_modules/.bin/mocha --exit 'test/integration/*Container.js' \
		test/integration/historyWriteFencePg.js test/integration/historyOutbox.js

test-deep-tools:
	PYTHONPATH=src/infrastructure/deploy/ci python3 -m unittest discover -s test/infrastructure/deploy/ci -p 'test_*.py'
	python3 -m unittest discover -s test/kiosk -p 'test_*.py'

test-deep-services:
	sh scripts/test-deep-services.sh
