{{- define "scada.workloads.controller" -}}
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ .name }}
  {{- with .runtime }}
  {{- include "scada.workloads.runtimeBinding" (dict "container" "controller" "binding" .) | nindent 2 }}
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
        - name: controller
          image: {{ required "controllerImage required" .values.controllerImage | quote }}
          {{- with .workingDir }}
          workingDir: {{ . }}
          {{- end }}
          command: {{ .command | toJson }}
          env:
            - {name: CONTROL_NODE_ID, value: {{ .values.member.id | quote }}}
            - {name: CONTROL_ENDPOINTS, value: {{ .values.endpoints | quote }}}
            - {name: CONTROL_PREFIX, value: {{ .values.prefix | quote }}}
            - {name: CONTROL_CLOCK_SKEW_MS, value: {{ .values.clockSkewMs | quote }}}
            - {name: CONTROL_REPLACEMENT_DELAY_MS, value: {{ .values.replacementDelayMs | quote }}}
            - {name: CONTROL_CA, value: /tls/ca.crt}
            - {name: CONTROL_CERT, value: /tls/tls.crt}
            - {name: CONTROL_KEY, value: /tls/tls.key}
            - name: CONTROL_USERNAME
              valueFrom:
                secretKeyRef:
                  name: {{ required "controller auth secret required" .values.controllerAuthSecret }}
                  key: {{ .values.authUsernameKey }}
            - name: CONTROL_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: {{ .values.controllerAuthSecret }}
                  key: {{ .values.authPasswordKey }}
            {{- with .extraEnv }}
            {{- . | nindent 12 }}
            {{- end }}
            {{- with .values.brokerEndpoints }}
            - {name: CONTROL_BROKER_ENDPOINTS, value: {{ . | quote }}}
            {{- end }}
            {{- with .values.rabbitmqManagement }}
            - {name: RABBITMQ_MANAGEMENT, value: {{ . | quote }}}
            {{- end }}
          resources:
            {{- toYaml (.values.controllerResources | default .values.resources) | nindent 12 }}
          volumeMounts:
            - {name: tls, mountPath: /tls, readOnly: true}
            {{- with .volumeMounts }}
            {{- toYaml . | nindent 12 }}
            {{- end }}
      volumes:
        - name: tls
          secret:
            secretName: {{ .tlsSecret | quote }}
        {{- with .volumes }}
        {{- toYaml . | nindent 8 }}
        {{- end }}
{{- end -}}
