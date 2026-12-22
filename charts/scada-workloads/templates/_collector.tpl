{{- define "scada.workloads.collector" -}}
{{- $collector := .collector }}
apiVersion: v1
kind: Service
metadata:
  name: {{ .name }}
spec:
  selector: {app: {{ .app }}}
  ports:
    - {name: health, port: 9091, targetPort: health}
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ .name }}
  {{- with .runtime }}
  {{- include "scada.workloads.runtimeBinding" (dict "container" "collector" "binding" .) | nindent 2 }}
  {{- end }}
  labels:
    {{- .labels | nindent 4 }}
spec:
  replicas: 1
  strategy:
    type: Recreate
    rollingUpdate: null
  selector:
    matchLabels: {app: {{ .app }}}
  template:
    metadata:
      labels:
        {{- .labels | nindent 8 }}
      annotations:
        checksum/assignments: {{ $collector.env | toJson | sha256sum }}
    spec:
      imagePullSecrets:
        - name: {{ .pullSecret }}
{{- if $collector.hostDevices }}
      securityContext: {fsGroup: {{ .hostDeviceGroup }}}
{{- end }}
      containers:
        - name: collector
          image: {{ $collector.image | quote }}
          command: {{ $collector.command | toJson }}
{{- if or $collector.hostDevices $collector.readOnlyRootFilesystem }}
          securityContext:
            {{- if $collector.hostDevices }}
            privileged: true
            {{- end }}
            {{- if $collector.readOnlyRootFilesystem }}
            readOnlyRootFilesystem: true
            {{- end }}
{{- end }}
          {{- with .envFrom }}
          envFrom:
            {{- toYaml . | nindent 12 }}
          {{- end }}
          env:
            {{- range $key, $value := $collector.env }}
            - name: {{ $key }}
              {{- if kindIs "map" $value }}
              {{- toYaml $value | nindent 14 }}
              {{- else }}
              value: {{ $value | quote }}
              {{- end }}
            {{- end }}
            {{- with .extraEnv }}
            {{- toYaml . | nindent 12 }}
            {{- end }}
          ports:
            - name: health
              containerPort: 9091
          readinessProbe:
            httpGet: {path: /ready, port: health}
            initialDelaySeconds: 5
          livenessProbe:
            httpGet: {path: /live, port: health}
            initialDelaySeconds: 15
{{- with $collector.startupProbe }}
          startupProbe:
            {{- toYaml . | nindent 12 }}
{{- end }}
          resources:
            {{- toYaml $collector.resources | nindent 12 }}
{{- if or $collector.hostDevices $collector.volumeMounts }}
          volumeMounts:
            {{- with $collector.volumeMounts }}
            {{- toYaml . | nindent 12 }}
            {{- end }}
            {{- range $index, $path := $collector.hostDevices }}
            - name: serial-{{ add1 $index }}
              mountPath: {{ $path | quote }}
            {{- end }}
{{- end }}
{{- if or $collector.hostDevices $collector.volumes }}
      volumes:
        {{- with $collector.volumes }}
        {{- toYaml . | nindent 8 }}
        {{- end }}
        {{- range $index, $path := $collector.hostDevices }}
        - name: serial-{{ add1 $index }}
          hostPath:
            path: {{ $path | quote }}
            type: CharDevice
        {{- end }}
{{- end }}
{{- end -}}
