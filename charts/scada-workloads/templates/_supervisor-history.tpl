{{- define "scada.workloads.supervisorHistory" -}}
apiVersion: v1
kind: ConfigMap
metadata:
  name: {{ .name }}
data:
  application.conf: |
    include required(file("/app/config/application.conf"))
    history.enabled = true
    history.writer-epoch = {{ required "writerEpoch required for local history" .writerEpoch }}
    checkpoint-api.base-url = {{ required "checkpointUrl required for local history" .checkpointUrl | quote }}
{{- end -}}
