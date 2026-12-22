{{- define "scada.workloads.siteServer" -}}
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ .name }}
  {{- with .runtime }}
  {{- include "scada.workloads.runtimeBinding" (dict "container" "site-server" "binding" .) | nindent 2 }}
  {{- end }}
  labels:
    {{- toYaml .labels | nindent 4 }}
spec:
  replicas: 1
  strategy:
    type: Recreate
  selector:
    matchLabels: {app: {{ .app }}}
  template:
    metadata:
      labels:
        {{- toYaml .labels | nindent 8 }}
    spec:
      imagePullSecrets:
        - name: {{ .pullSecret }}
      containers:
        - name: site-server
          image: {{ .site.image | quote }}
          command: {{ include "scada.workloads.runtimeCommand" . }}
          ports:
            - {name: http, containerPort: 3000}
            - {name: state-http, containerPort: 8081}
          {{- with .site.envFrom }}
          envFrom:
            {{- toYaml . | nindent 12 }}
          {{- end }}
          env:
            {{- range $key, $value := .site.env }}
            - name: {{ $key }}
              {{- if kindIs "map" $value }}
              {{- toYaml $value | nindent 14 }}
              {{- else }}
              value: {{ $value | quote }}
              {{- end }}
            {{- end }}
          readinessProbe:
            httpGet: {path: /api/v1/machines, port: http}
            initialDelaySeconds: 5
            periodSeconds: 10
          livenessProbe:
            httpGet: {path: /api/v1/machines, port: http}
            initialDelaySeconds: 15
            periodSeconds: 30
          resources:
            {{- toYaml .resources | nindent 12 }}
---
apiVersion: v1
kind: Service
metadata:
  name: {{ .name }}
spec:
  selector: {app: {{ .app }}}
  ports:
    - {name: http, port: 3000, targetPort: http}
    - {name: state-http, port: 8081, targetPort: state-http}
---
apiVersion: v1
kind: Service
metadata:
  name: {{ .nodePortName }}
spec:
  type: NodePort
  selector: {app: {{ .app }}}
  ports:
    - name: http
      port: 3000
      targetPort: http
      nodePort: {{ .site.nodePort }}
{{- end -}}
