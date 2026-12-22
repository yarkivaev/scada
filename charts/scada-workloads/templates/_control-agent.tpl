{{- define "scada.workloads.controlAgent" -}}
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ .name }}
  {{- with .runtime }}
  {{- include "scada.workloads.runtimeBinding" (dict "container" "collector" "binding" .) | nindent 2 }}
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
        - name: collector
          image: {{ required "agent image required" .values.agent.image | quote }}
          command: {{ include "scada.workloads.runtimeCommand" . }}
          env:
            {{- range $key, $value := .values.agent.env }}
            - name: {{ $key }}
              {{- if kindIs "map" $value }}
              {{- toYaml $value | nindent 14 }}
              {{- else }}
              value: {{ $value | quote }}
              {{- end }}
            {{- end }}
            - name: COLLECTOR_CONTROL_USERNAME
              valueFrom:
                secretKeyRef:
                  name: {{ required "agent control auth secret required" .values.agent.authSecret }}
                  key: {{ .values.agent.authUsernameKey }}
            - name: COLLECTOR_CONTROL_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: {{ .values.agent.authSecret }}
                  key: {{ .values.agent.authPasswordKey }}
          envFrom:
            - secretRef:
                name: {{ .values.agent.deliverySecret }}
          ports:
            - {name: health, containerPort: 9091}
          startupProbe:
            {{- toYaml (required "collector startup recovery probe required" .values.agent.startupProbe) | nindent 12 }}
          livenessProbe:
            httpGet: {path: /live, port: health}
            periodSeconds: 10
          readinessProbe:
            httpGet: {path: /ready, port: health}
          securityContext:
            readOnlyRootFilesystem: true
            {{- if .values.agent.hostDevices }}
            privileged: true
            {{- end }}
          resources:
            {{- toYaml (.values.agent.resources | default .values.resources) | nindent 12 }}
          volumeMounts:
            - {name: tls, mountPath: /tls, readOnly: true}
            {{- with .values.agent.volumeMounts }}
              {{- toYaml . | nindent 12 }}
            {{- end }}
            {{- range $index, $device := .values.agent.hostDevices }}
            - {name: serial-{{ $index }}, mountPath: {{ $device | quote }}}
            {{- end }}
      volumes:
        - name: tls
          secret:
            secretName: {{ .values.agent.tlsSecret }}
        {{- with .values.agent.volumes }}
          {{- toYaml . | nindent 8 }}
        {{- end }}
        {{- range $index, $device := .values.agent.hostDevices }}
        - name: serial-{{ $index }}
          hostPath: {path: {{ $device | quote }}, type: CharDevice}
        {{- end }}
{{- end -}}
