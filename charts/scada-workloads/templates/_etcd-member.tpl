{{- define "scada.workloads.etcdMember" -}}
{{- $tuning := .values.member.etcd | default dict -}}
apiVersion: v1
kind: Service
metadata:
  name: {{ .name }}
spec:
  type: NodePort
  # Preserve the remote member IP checked against the peer certificate SAN.
  externalTrafficPolicy: Local
  selector:
    app: {{ .name }}
  ports:
    - name: client
      port: 2379
      targetPort: 2379
      nodePort: {{ .values.clientPort }}
    - name: peer
      port: 2380
      targetPort: 2380
      nodePort: {{ .values.peerPort }}
---
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: {{ .name }}
spec:
  serviceName: {{ .name }}
  replicas: 1
  selector:
    matchLabels:
      app: {{ .name }}
  template:
    metadata:
      labels:
        app: {{ .name }}
    spec:
      {{- with .values.pullSecret }}
      imagePullSecrets:
        - name: {{ . | quote }}
      {{- end }}
      containers:
        - name: etcd
          image: {{ required "etcdImage required" .values.etcdImage | quote }}
          command: [etcd]
          args:
            - --name={{ .values.member.id }}
            - --data-dir=/data/etcd
            - --listen-client-urls=https://0.0.0.0:2379
            - --listen-peer-urls=https://0.0.0.0:2380
            - --advertise-client-urls=https://{{ .values.member.address }}:{{ .values.clientPort }}
            - --initial-advertise-peer-urls=https://{{ .values.member.address }}:{{ .values.peerPort }}
            - --initial-cluster={{ required "initialCluster required" .values.initialCluster }}
            - --initial-cluster-token={{ required "initialClusterToken required" .values.initialClusterToken }}
            - --initial-cluster-state={{ .values.initialClusterState }}
            - --auto-compaction-mode=periodic
            - --auto-compaction-retention={{ required "autoCompactionRetention required" .values.autoCompactionRetention }}
            - --client-cert-auth=true
            - --trusted-ca-file=/tls/ca.crt
            - --cert-file=/tls/tls.crt
            - --key-file=/tls/tls.key
            - --peer-client-cert-auth=true
            - --peer-trusted-ca-file=/tls/ca.crt
            - --peer-cert-file=/tls/tls.crt
            - --peer-key-file=/tls/tls.key
            {{- with $tuning.snapshotCount }}
            - --snapshot-count={{ int . }}
            {{- end }}
          {{- if or $tuning.goMemoryLimitMiB $tuning.goMaxProcs }}
          env:
            {{- with $tuning.goMemoryLimitMiB }}
            - {name: GOMEMLIMIT, value: {{ printf "%dMiB" (int .) | quote }}}
            {{- end }}
            {{- with $tuning.goMaxProcs }}
            - {name: GOMAXPROCS, value: {{ int . | quote }}}
            {{- end }}
          {{- end }}
          ports:
            - {name: client, containerPort: 2379}
            - {name: peer, containerPort: 2380}
          # Local TCP liveness deliberately does not require a quorum.
          livenessProbe:
            tcpSocket: {port: client}
            initialDelaySeconds: 20
          readinessProbe:
            tcpSocket: {port: client}
          resources:
            {{- toYaml (.values.memberResources | default .values.resources) | nindent 12 }}
          volumeMounts:
            - {name: data, mountPath: /data}
            - {name: tls, mountPath: /tls, readOnly: true}
      volumes:
        - name: tls
          secret:
            secretName: {{ required "member TLS secret required" .values.member.tlsSecret }}
  volumeClaimTemplates:
    - metadata:
        name: data
      spec:
        accessModes: [ReadWriteOnce]
        storageClassName: {{ .values.storageClass | quote }}
        resources:
          requests:
            storage: {{ required "etcd storage required" .values.storage }}
{{- end -}}
