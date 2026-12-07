{{- define "scada.workloads.telemetry" -}}
{{- $telemetry := .telemetry }}
apiVersion: v1
kind: ConfigMap
metadata:
  name: {{ .databaseName }}
data:
  edge.xml: {{ $telemetry.config | quote }}
  users.xml: {{ $telemetry.users | quote }}
  schema.sql: {{ $telemetry.schema | quote }}
  history.sh: {{ $telemetry.retentionMigration | quote }}
  client.xml: {{ printf `<clickhouse><host>%s</host><user from_env="CLICKHOUSE_USER"/><password from_env="CLICKHOUSE_PASSWORD"/></clickhouse>` .databaseName | quote }}
---
apiVersion: v1
kind: Service
metadata:
  name: {{ .databaseName }}
spec:
  selector: {app: {{ .databaseApp }}}
  ports:
    - {name: http, port: 8123, targetPort: http}
    - {name: native, port: 9000, targetPort: native}
    - {name: metrics, port: 9363, targetPort: metrics}
---
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: {{ .databaseName }}
spec:
  serviceName: {{ .databaseName }}
  replicas: 1
  selector:
    matchLabels: {app: {{ .databaseApp }}}
  template:
    metadata:
      labels:
        {{- toYaml .databaseLabels | nindent 8 }}
      annotations:
        checksum/config: {{ printf "%s%s" $telemetry.config $telemetry.users | sha256sum }}
        prometheus.io/scrape: "true"
        prometheus.io/port: "9363"
    spec:
      imagePullSecrets:
        - name: {{ .pullSecret }}
      containers:
        - name: clickhouse
          image: {{ $telemetry.serverImage | quote }}
          env:
            - {name: CLICKHOUSE_DB, value: {{ .database | quote }}}
            - name: CLICKHOUSE_USER
              valueFrom:
                secretKeyRef: {name: {{ $telemetry.secret }}, key: user}
            - name: CLICKHOUSE_PASSWORD
              valueFrom:
                secretKeyRef: {name: {{ $telemetry.secret }}, key: password}
            - {name: CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT, value: "1"}
          ports:
            - {name: http, containerPort: 8123}
            - {name: native, containerPort: 9000}
            - {name: metrics, containerPort: 9363}
          startupProbe:
            httpGet: {path: /ping, port: http}
            periodSeconds: 5
            failureThreshold: 60
          readinessProbe:
            httpGet: {path: /ping, port: http}
            periodSeconds: 5
          livenessProbe:
            httpGet: {path: /ping, port: http}
            periodSeconds: 15
            failureThreshold: 5
          resources:
            {{- toYaml .resources.database | nindent 12 }}
          volumeMounts:
            - {name: data, mountPath: /var/lib/clickhouse}
            - {name: config, mountPath: /etc/clickhouse-server/config.d/edge.xml, subPath: edge.xml, readOnly: true}
            - {name: config, mountPath: /etc/clickhouse-server/users.d/edge.xml, subPath: users.xml, readOnly: true}
            - {name: config, mountPath: /docker-entrypoint-initdb.d/00-telemetry.sql, subPath: schema.sql, readOnly: true}
      volumes:
        - name: config
          configMap: {name: {{ .databaseName }}}
  volumeClaimTemplates:
    - metadata:
        name: data
      spec:
        accessModes: [ReadWriteOnce]
        storageClassName: {{ .storageClass | quote }}
        resources:
          requests:
            storage: {{ $telemetry.storage | quote }}
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ .ingesterName }}
  {{- with .runtime }}
  {{- include "scada.workloads.runtimeBinding" (dict "container" "telemetry" "binding" .) | nindent 2 }}
  {{- end }}
spec:
  replicas: 1
  strategy: {type: Recreate}
  selector:
    matchLabels: {app: {{ .ingesterApp }}}
  template:
    metadata:
      labels:
        {{- toYaml .ingesterLabels | nindent 8 }}
    spec:
      terminationGracePeriodSeconds: 60
      imagePullSecrets:
        - name: {{ .pullSecret }}
      containers:
        - name: telemetry
          image: {{ $telemetry.image | quote }}
          command: {{ include "scada.workloads.runtimeCommand" . }}
          env:
            {{- with .extraEnv }}
            {{- . | nindent 12 }}
            {{- end }}
            - {name: AMQP_METRICS_QUEUE, value: {{ $telemetry.queue | quote }}}
            {{- with $telemetry.consumerTag }}
            - {name: AMQP_CONSUMER_TAG, value: {{ . | quote }}}
            {{- end }}
            - {name: CLICKHOUSE_URL, value: {{ printf "http://%s:8123" .databaseName | quote }}}
            - name: CLICKHOUSE_USER
              valueFrom:
                secretKeyRef: {name: {{ $telemetry.secret }}, key: user}
            - name: CLICKHOUSE_PASSWORD
              valueFrom:
                secretKeyRef: {name: {{ $telemetry.secret }}, key: password}
            - {name: AMQP_PREFETCH, value: {{ $telemetry.prefetch | quote }}}
            - {name: BATCH_SIZE, value: {{ $telemetry.batchSize | quote }}}
            - {name: BATCH_WAIT_MS, value: {{ $telemetry.maxWaitMs | quote }}}
          ports:
            - {name: health, containerPort: 9093}
          readinessProbe:
            httpGet: {path: /ready, port: health}
            periodSeconds: 5
          livenessProbe:
            httpGet: {path: /live, port: health}
            initialDelaySeconds: 30
            periodSeconds: 10
          resources:
            {{- toYaml .resources.ingester | nindent 12 }}
---
apiVersion: batch/v1
kind: Job
metadata:
  name: {{ $telemetry.schemaJob }}
spec:
  backoffLimit: 4
  activeDeadlineSeconds: 300
  ttlSecondsAfterFinished: 86400
  template:
    spec:
      restartPolicy: OnFailure
      imagePullSecrets:
        - name: {{ .pullSecret }}
      containers:
        - name: schema
          image: {{ $telemetry.serverImage | quote }}
          command: [bash, -ec]
          args:
            - |
              for attempt in {1..60}; do
                if clickhouse-client --config-file=/schema/client.xml --query='SELECT 1' >/dev/null 2>&1; then break; fi
                sleep 2
              done
              clickhouse-client --config-file=/schema/client.xml --multiquery < /schema/schema.sql
              {{- if $telemetry.coordinatedRetention }}
              bash /schema/history.sh
              {{- end }}
          env:
            - name: CLICKHOUSE_USER
              valueFrom:
                secretKeyRef: {name: {{ $telemetry.secret }}, key: user}
            - name: CLICKHOUSE_PASSWORD
              valueFrom:
                secretKeyRef: {name: {{ $telemetry.secret }}, key: password}
          volumeMounts:
            - {name: schema, mountPath: /schema, readOnly: true}
          resources:
            {{- toYaml .resources.schemaJob | nindent 12 }}
      volumes:
        - name: schema
          configMap: {name: {{ .databaseName }}}
{{- end -}}
