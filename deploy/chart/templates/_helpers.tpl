{{/*
Resource name. Fixed to the service name (not prefixed with the release name) so the
in-cluster DNS names the other services use (http://<name>:<port>) stay the same.
*/}}
{{- define "app.name" -}}
{{- .Values.nameOverride | default .Chart.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/*
Standard labels. Context: dict "root" $ "name" <object name> "component" <role>.
*/}}
{{- define "app.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .root.Chart.Name .root.Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{ include "app.selectorLabels" . }}
app.kubernetes.io/version: {{ .root.Chart.AppVersion | quote }}
app.kubernetes.io/component: {{ .component }}
app.kubernetes.io/part-of: node-red-platform
app.kubernetes.io/managed-by: {{ .root.Release.Service }}
{{- end -}}

{{/*
Selector labels. Context: dict "root" $ "name" <object name>.
`instance` is NOT the release name: it keeps the value the platform chart (release
node-red-platform) used, because a Deployment selector is immutable and the existing objects
are adopted in place (see deploy/README.md).
*/}}
{{- define "app.selectorLabels" -}}
app.kubernetes.io/name: {{ .name }}
app.kubernetes.io/instance: {{ required "selectorInstance is required" .root.Values.selectorInstance }}
{{- end -}}

{{/*
Image reference pinned by digest. Context: dict "ref" <value> "what" <value path for errors>.
*/}}
{{- define "app.imageRef" -}}
{{- $ref := required (printf "%s is required (registry/repository@sha256:<digest>)" .what) .ref -}}
{{- if not (regexMatch "^[^@[:space:]]+@sha256:[a-f0-9]{64}$" $ref) -}}
{{- fail (printf "%s must be pinned by digest (registry/repository@sha256:<64 hex>), got %q" .what $ref) -}}
{{- end -}}
{{- $ref -}}
{{- end -}}

{{/*
Probes. Context: the probe spec (type http|tcp, path, timeoutSeconds, startupFailureThreshold).
*/}}
{{- define "app.probes" -}}
{{- $p := . | default dict -}}
{{- $handler := dict "httpGet" (dict "path" ($p.path | default "/health") "port" "http") -}}
{{- if eq ($p.type | default "http") "tcp" -}}
{{- $handler = dict "tcpSocket" (dict "port" "http") -}}
{{- end -}}
startupProbe:
  {{- toYaml $handler | nindent 2 }}
  periodSeconds: 5
  timeoutSeconds: {{ $p.timeoutSeconds | default 5 }}
  failureThreshold: {{ $p.startupFailureThreshold | default 24 }}
readinessProbe:
  {{- toYaml $handler | nindent 2 }}
  periodSeconds: 10
  timeoutSeconds: {{ $p.timeoutSeconds | default 5 }}
  failureThreshold: 3
livenessProbe:
  {{- toYaml $handler | nindent 2 }}
  periodSeconds: 20
  timeoutSeconds: {{ $p.timeoutSeconds | default 5 }}
  failureThreshold: 3
{{- end -}}

{{- define "app.secretName" -}}
{{- printf "%s-secrets" (include "app.name" .) -}}
{{- end -}}

{{/*
stringData entries for the non-empty values of .Values.secrets whose key is in "keys".
Context: dict "secrets" <map> "keys" <list>.
*/}}
{{- define "app.secretData" -}}
{{- $keys := .keys -}}
{{- range $key, $value := (.secrets | default dict) }}
{{- if and $value (has $key $keys) }}
{{ $key }}: {{ toString $value | toJson }}
{{- end }}
{{- end }}
{{- end -}}

{{/*
Env entry read from a Secret of this chart. Fails when the value was not provided, so a
missing GitHub secret stops the deploy before anything is changed in the cluster.
Context: dict "root" $ "secret" <Secret name> "env" <env var name> "key" <secrets key>.
*/}}
{{- define "app.secretEnv" -}}
{{- if not (index (.root.Values.secrets | default dict) .key) -}}
{{- fail (printf "secrets.%s is required" .key) -}}
{{- end -}}
- name: {{ .env }}
  valueFrom:
    secretKeyRef:
      name: {{ .secret }}
      key: {{ .key }}
{{- end -}}

{{- define "app.hookSecretName" -}}
{{- printf "%s-hook-secrets" (include "app.name" .) -}}
{{- end -}}

{{/*
PostgreSQL env. Context: dict "root" $ "secret" <Secret name> "role" app|migration
  "url" <bool: also compose DATABASE_URL> "urlParams" <query string> "sslEnv" <env names>.
The migration role uses POSTGRES_MIGRATION_USER/PASSWORD when both are set (DDL role).
DATABASE_URL embeds the raw credentials through $(PGUSER)/$(PGPASSWORD) expansion, so they
must not contain URL-reserved characters.
*/}}
{{- define "app.postgresEnv" -}}
{{- $pg := .root.Values.postgres -}}
{{- $s := .root.Values.secrets | default dict -}}
{{- $user := "POSTGRES_USER" -}}
{{- $password := "POSTGRES_PASSWORD" -}}
{{- if eq .role "migration" -}}
{{- if and $s.POSTGRES_MIGRATION_USER $s.POSTGRES_MIGRATION_PASSWORD -}}
{{- $user = "POSTGRES_MIGRATION_USER" -}}
{{- $password = "POSTGRES_MIGRATION_PASSWORD" -}}
{{- else if or $s.POSTGRES_MIGRATION_USER $s.POSTGRES_MIGRATION_PASSWORD -}}
{{- fail "set both secrets.POSTGRES_MIGRATION_USER and secrets.POSTGRES_MIGRATION_PASSWORD, or neither" -}}
{{- end -}}
{{- end -}}
{{- $host := required "postgres.host is required" $pg.host -}}
{{- $db := required "postgres.database is required" $pg.database -}}
- name: PGHOST
  value: {{ $host | quote }}
- name: PGPORT
  value: {{ $pg.port | toString | quote }}
- name: PGDATABASE
  value: {{ $db | quote }}
{{ include "app.secretEnv" (dict "root" .root "secret" .secret "env" "PGUSER" "key" $user) }}
{{ include "app.secretEnv" (dict "root" .root "secret" .secret "env" "PGPASSWORD" "key" $password) }}
{{- if .url }}
- name: DATABASE_URL
  value: {{ printf "postgresql://$(PGUSER):$(PGPASSWORD)@%s:%v/%s%s" $host $pg.port $db (ternary (printf "?%s" .urlParams) "" (not (empty .urlParams))) | quote }}
{{- end }}
{{- range (.sslEnv | default list) }}
- name: {{ . }}
  value: {{ ternary "true" "false" (eq (toString $pg.ssl) "true") | quote }}
{{- end }}
{{- if or $pg.ca.secretName $pg.ca.configMapName }}
- name: NODE_EXTRA_CA_CERTS
  value: {{ printf "%s/%s" (trimSuffix "/" $pg.ca.mountPath) $pg.ca.key | quote }}
{{- end }}
{{- end -}}

{{/*
Optional PostgreSQL CA bundle volume / mount (existing Secret or ConfigMap).
*/}}
{{- define "app.postgresCaVolume" -}}
{{- $ca := .Values.postgres.ca -}}
{{- if or $ca.secretName $ca.configMapName -}}
- name: postgres-ca
  {{- if $ca.secretName }}
  secret:
    secretName: {{ $ca.secretName }}
  {{- else }}
  configMap:
    name: {{ $ca.configMapName }}
  {{- end }}
    items:
      - key: {{ $ca.key }}
        path: {{ $ca.key }}
{{- end -}}
{{- end -}}

{{- define "app.postgresCaMount" -}}
{{- $ca := .Values.postgres.ca -}}
{{- if or $ca.secretName $ca.configMapName -}}
- name: postgres-ca
  mountPath: {{ $ca.mountPath }}
  readOnly: true
{{- end -}}
{{- end -}}

{{/*
Redis env (REDIS_PASSWORD must precede REDIS_URL for $(VAR) expansion). Redis itself is
provisioned outside this chart; only its host, port and password are configured here.
*/}}
{{- define "app.redisEnv" -}}
{{- $r := .Values.redis -}}
{{- $address := printf "%s:%v" (required "redis.host is required" $r.host) $r.port -}}
{{- if $r.auth.enabled -}}
{{ include "app.secretEnv" (dict "root" . "secret" (include "app.secretName" .) "env" "REDIS_PASSWORD" "key" "REDIS_PASSWORD") }}
- name: REDIS_URL
  value: {{ printf "redis://:$(REDIS_PASSWORD)@%s" $address | quote }}
{{- else -}}
- name: REDIS_URL
  value: {{ printf "redis://%s" $address | quote }}
{{- end -}}
{{- end -}}
