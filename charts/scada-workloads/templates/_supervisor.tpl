{{- define "scada.workloads.supervisor" -}}
{{- if .values.config }}
apiVersion: v1
kind: ConfigMap
metadata:
  name: {{ .release.Name }}-config
  namespace: {{ .release.Namespace }}
data:
  application.conf: |
{{ .values.config | indent 4 }}
---
{{- end }}
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ .release.Name }}
  {{- with .runtime }}
  {{- include "scada.workloads.runtimeBinding" (dict "container" "supervisor" "binding" .) | nindent 2 }}
  {{- end }}
  namespace: {{ .release.Namespace }}
  labels:
    app: {{ .values.app | default .release.Name }}
spec:
  replicas: 1
  strategy:
    type: Recreate
  selector:
    matchLabels:
      app: {{ .values.app | default .release.Name }}
  template:
    metadata:
      {{- if or .values.config .values.podAnnotations }}
      annotations:
        {{- if .values.config }}
        checksum/config: {{ .values.config | sha256sum | quote }}
        {{- end }}
        {{- with .values.podAnnotations }}
        {{- toYaml . | nindent 8 }}
        {{- end }}
      {{- end }}
      labels:
        app: {{ .values.app | default .release.Name }}
    spec:
      {{- with .values.pullSecret }}
      imagePullSecrets:
        - name: {{ . | quote }}
      {{- end }}
      containers:
        - name: supervisor
          image: {{ required "image is required" .values.image | quote }}
          args: [/app/config/application.conf]
          {{- with .values.env }}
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
          {{- with .values.resources }}
          resources:
            {{- toYaml . | nindent 12 }}
          {{- end }}
          {{- if or .values.config .values.volumeMounts }}
          volumeMounts:
            {{- if .values.config }}
            - name: config
              mountPath: /app/config/application.conf
              subPath: application.conf
              readOnly: true
            {{- end }}
            {{- with .values.volumeMounts }}
            {{- toYaml . | nindent 12 }}
            {{- end }}
          {{- end }}
      {{- if or .values.config .values.volumes }}
      volumes:
        {{- if .values.config }}
        - name: config
          configMap:
            name: {{ .release.Name }}-config
        {{- end }}
        {{- with .values.volumes }}
        {{- toYaml . | nindent 8 }}
        {{- end }}
      {{- end }}
{{- end -}}
