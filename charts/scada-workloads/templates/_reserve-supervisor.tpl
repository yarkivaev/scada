{{- define "scada.workloads.reserveSupervisor" -}}
apiVersion: v1
kind: ConfigMap
metadata:
  name: {{ .name }}
data:
  application.conf: |
{{ .supervisor.config | indent 4 }}
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ .name }}
spec:
  replicas: 1
  strategy: {type: Recreate}
  selector:
    matchLabels: {app: {{ .app }}}
  template:
    metadata:
      labels:
        {{- toYaml .labels | nindent 8 }}
      annotations:
        checksum/config: {{ .supervisor.config | sha256sum }}
        {{- with .supervisor.podAnnotations }}
        {{- toYaml . | nindent 8 }}
        {{- end }}
    spec:
      imagePullSecrets:
        - name: {{ .pullSecret }}
      containers:
        - name: supervisor
          image: {{ .supervisor.image | quote }}
          args: [/app/config/application.conf]
          {{- with .supervisor.env }}
          env:
            {{- range $name, $value := . }}
            - name: {{ $name }}
              {{- if kindIs "map" $value }}
              {{- toYaml $value | nindent 14 }}
              {{- else }}
              value: {{ $value | quote }}
              {{- end }}
            {{- end }}
          {{- end }}
          ports:
            - {name: health, containerPort: 9092}
          readinessProbe:
            httpGet: {path: /health, port: health}
            initialDelaySeconds: 15
          livenessProbe:
            httpGet: {path: /health, port: health}
            initialDelaySeconds: 30
          volumeMounts:
            - {name: config, mountPath: /app/config/application.conf, subPath: application.conf, readOnly: true}
            {{- with .supervisor.volumeMounts }}
            {{- toYaml . | nindent 12 }}
            {{- end }}
      volumes:
        - name: config
          configMap: {name: {{ .name }}}
        {{- with .supervisor.volumes }}
        {{- toYaml . | nindent 8 }}
        {{- end }}
{{- end -}}
