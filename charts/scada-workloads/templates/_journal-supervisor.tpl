{{- define "scada.workloads.journalSupervisor" -}}
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: {{ .claim }}
spec:
  accessModes: [ReadWriteOnce]
  storageClassName: {{ .supervisor.storageClass | quote }}
  resources:
    requests:
      storage: {{ .supervisor.journalStorage | quote }}
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: {{ .name }}
data:
  application.conf: {{ .supervisor.config | quote }}
{{- if .supervisor.enabled }}
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ .name }}
  {{- with .runtime }}
  {{- include "scada.workloads.runtimeBinding" (dict "container" "supervisor" "binding" .) | nindent 2 }}
  {{- end }}
spec:
  replicas: 1
  strategy:
    type: Recreate
  selector:
    matchLabels:
      app: {{ .app }}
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
          image: {{ .image | quote }}
          args: [/app/config/application.conf]
          {{- with .extraEnv }}
          {{- . | nindent 10 }}
          {{- end }}
          ports:
            - name: health
              containerPort: 9092
          readinessProbe:
            httpGet: {path: /ready, port: health}
            initialDelaySeconds: 15
          livenessProbe:
            httpGet: {path: /health, port: health}
            initialDelaySeconds: 30
          resources:
            {{- toYaml .resources | nindent 12 }}
          volumeMounts:
            - name: config
              mountPath: /app/config
              readOnly: true
            - name: journal
              mountPath: /var/lib/supervisor
            {{- with .supervisor.volumeMounts }}
            {{- toYaml . | nindent 12 }}
            {{- end }}
      volumes:
        - name: config
          configMap:
            name: {{ .name }}
        - name: journal
          persistentVolumeClaim:
            claimName: {{ .claim }}
        {{- with .supervisor.volumes }}
        {{- toYaml . | nindent 8 }}
        {{- end }}
{{- end }}
{{- end -}}
