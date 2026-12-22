{{- define "scada.workloads.historyMaintenance" -}}
apiVersion: batch/v1
kind: CronJob
metadata:
  name: {{ .name }}
  {{- with .runtime }}
  {{- include "scada.workloads.runtimeBinding" (dict "container" "history-retention" "binding" .) | nindent 2 }}
  {{- end }}
spec:
  schedule: {{ .schedule | quote }}
  concurrencyPolicy: Forbid
  successfulJobsHistoryLimit: 1
  failedJobsHistoryLimit: 2
  jobTemplate:
    spec:
      backoffLimit: 2
      activeDeadlineSeconds: 300
      template:
        spec:
          {{- if or .alwaysPullSecret .pullSecret }}
          imagePullSecrets:
            - name: {{ if .alwaysPullSecret }}{{ .pullSecret }}{{ else }}{{ .pullSecret | quote }}{{ end }}
          {{- end }}
          restartPolicy: Never
          containers:
            - name: history-retention
              image: {{ required "history maintenance image required" .image | quote }}
              command: [node, --input-type=module, -e]
              args:
                - |
                  const response = await fetch(`${process.env.HISTORY_URL}/v1/history/purge`, {
                    method: 'POST', signal: AbortSignal.timeout(240000),
                    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.HISTORY_TOKEN}` },
                    body: JSON.stringify({ machine: 'maintenance' })
                  });
                  if (!response.ok) { throw new Error(`History purge failed: ${response.status}`); }
              env:
                - name: HISTORY_URL
                  value: {{ .url | quote }}
                - name: HISTORY_TOKEN
                  valueFrom:
                    secretKeyRef:
                      name: {{ required "history token secret required" .tokenSecret }}
                      key: {{ .tokenKey }}
              resources:
                {{- toYaml .resources | nindent 16 }}
{{- end -}}
