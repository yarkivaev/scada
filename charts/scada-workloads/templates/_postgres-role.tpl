{{- define "scada.workloads.postgresRole" -}}
{{- $role := required "PostgreSQL role is required" .role }}
{{- if not (regexMatch "^[a-z_][a-z0-9_]{0,62}$" $role) }}
{{- fail "PostgreSQL role must be a simple unquoted role name" }}
{{- end }}
apiVersion: batch/v1
kind: Job
metadata:
  name: {{ .name }}
spec:
  backoffLimit: 3
  activeDeadlineSeconds: 180
  template:
    spec:
      restartPolicy: OnFailure
      imagePullSecrets:
        - name: {{ .pullSecret }}
      containers:
        - name: roles
          image: {{ .image | quote }}
          command: [sh, -ec]
          args:
            - |
              until pg_isready -q; do sleep 2; done
              psql -v ON_ERROR_STOP=1 --command='DO $roles$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '\''{{ $role }}'\'') THEN CREATE ROLE {{ $role }} NOLOGIN; END IF; END $roles$;'
          env:
            - name: PGHOST
              value: {{ .host | quote }}
            - name: PGDATABASE
              value: {{ .database | quote }}
            - name: PGUSER
              valueFrom:
                secretKeyRef:
                  name: {{ .secret }}
                  key: user
            - name: PGPASSWORD
              valueFrom:
                secretKeyRef:
                  name: {{ .secret }}
                  key: password
          resources:
            {{- toYaml .resources | nindent 12 }}
{{- end -}}
