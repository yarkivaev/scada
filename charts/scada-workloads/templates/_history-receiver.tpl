{{- define "scada.workloads.historyReceiver" -}}
{{- $migrations := .values.receiverMigrationsMode | default "verify" }}
{{- if not (has $migrations (list "apply" "verify")) }}{{ fail "Invalid history receiver migration mode" }}{{- end }}
apiVersion: v1
kind: Service
metadata:
  name: {{ .name }}
spec:
  selector: {app: {{ .name }}}
  ports:
    - {name: http, port: 8081, targetPort: http}
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ .name }}
  {{- with .runtime }}
  {{- include "scada.workloads.runtimeBinding" (dict "container" "history-api" "binding" .) | nindent 2 }}
  {{- end }}
spec:
  replicas: 1
  strategy: {type: Recreate}
  selector:
    matchLabels: {app: {{ .name }}}
  template:
    metadata:
      labels: {app: {{ .name }}}
    spec:
      {{- with .values.pullSecret }}
      imagePullSecrets:
        - name: {{ . | quote }}
      {{- end }}
      containers:
        - name: history-api
          image: {{ required "receiverImage required for local history API" .values.receiverImage | quote }}
          command: {{ include "scada.workloads.runtimeCommand" . }}
          env:
            - name: POSTGRES_URL
              valueFrom:
                secretKeyRef:
                  name: {{ required "existing receiver database secret required" .values.receiverDatabaseSecret }}
                  key: {{ .values.receiverPostgresKey }}
            - {name: SUPERVISOR_MIGRATIONS, value: {{ $migrations | quote }}}
            {{- if eq $migrations "apply" }}
            - name: POSTGRES_ADMIN_URL
              valueFrom:
                secretKeyRef:
                  name: {{ .values.receiverDatabaseSecret }}
                  key: {{ .values.receiverAdminKey }}
            {{- end }}
            - name: STATE_HTTP_TOKEN
              valueFrom:
                secretKeyRef:
                  name: {{ required "history token secret required" .values.historyTokenSecret }}
                  key: {{ .values.historyTokenKey }}
            - {name: STATE_HTTP_PORT, value: '8081'}
            - {name: SINK_DB_PROFILE, value: edge}
            - {name: SINK_PIPELINES, value: 'false'}
            - {name: SUPERVISOR_WRITER_EPOCH, value: {{ required "writerEpoch required for segment admission" .values.writerEpoch | quote }}}
            - {name: SEGMENT_ADMIT_QUEUE, value: {{ .admissionQueue | quote }}}
            - {name: SEGMENT_ADMIT_DESTINATION, value: {{ .admissionDestination | quote }}}
            - {name: HISTORY_AMQP_ENABLED, value: 'true'}
            - {name: HISTORY_AMQP_QUEUE, value: {{ required "local history queue required" .values.historyQueue | quote }}}
            - {name: HISTORY_AMQP_BINDINGS, value: {{ .values.historyBindings | toJson | quote }}}
            - name: HISTORY_AMQP_URL
              valueFrom:
                secretKeyRef:
                  name: {{ .deliverySecret }}
                  key: {{ .values.historyAmqpKey }}
            - {name: RETENTION_ENABLED, value: 'false'}
            - {name: HISTORY_RETENTION_DAYS, value: {{ .values.historyRetentionDays | quote }}}
          ports:
            - {name: http, containerPort: 8081}
          # The API opens its listener only after migrations have completed.
          startupProbe:
            tcpSocket: {port: http}
            periodSeconds: 5
            failureThreshold: 180
          readinessProbe:
            tcpSocket: {port: http}
          livenessProbe:
            exec:
              command:
                - node
                - -e
                - "fetch('http://127.0.0.1:8081/', {signal:AbortSignal.timeout(2000)}).then(()=>process.exit(0)).catch(()=>process.exit(1))"
            timeoutSeconds: 4
            periodSeconds: 15
          resources:
            {{- toYaml (.values.historyResources | default .values.resources) | nindent 12 }}
{{- end -}}
