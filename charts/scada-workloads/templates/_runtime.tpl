{{- define "scada.workloads.runtimeBinding" -}}
annotations:
  scada.io/runtime: {{ dict .container .binding | toJson | quote }}
{{- end -}}

{{- define "scada.workloads.runtimeCommand" -}}
{{- if .command -}}
  {{- .command | toJson -}}
{{- else -}}
  {{- $runtime := .runtime | default dict -}}
  {{- list "node" (printf "bin/%s.js" (required "runtime service or command required" $runtime.service)) | toJson -}}
{{- end -}}
{{- end -}}
