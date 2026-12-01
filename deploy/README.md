# Deploying node-red-analytics to OpenShift

This repository deploys itself: the `deploy` job of `.github/workflows/ocp-image-push.yml` runs
`helm upgrade --install node-red-analytics deploy/chart` after the image is pushed. It does not depend on
the `node-red-openshift` repository.

| Path | Purpose |
| --- | --- |
| `deploy/chart/` | Helm chart: Deployment, Service, ConfigMap, Secret, migration hooks |
| `deploy/cluster-prereqs.yaml` | One-time deployer ServiceAccount, Role, RoleBinding and token |
| `deploy/adopt-from-platform.sh` | One-time cutover from the `node-red-platform` release |

## Prerequisites

1. **Deployer identity**: `oc apply -n <ns> -f deploy/cluster-prereqs.yaml` (namespace admin, once; identical in every service repo), then store the `ocp-deployer-token` token as `OPENSHIFT_TOKEN`.
2. **Image pulls**: the namespace's ServiceAccounts need `system:image-puller` on `node-red-images` (cluster admin, once: `node-red-openshift/platform/registry/image-puller.yaml`). No pull secret is used.
3. **Redis** is provisioned manually, outside every repository. The chart only needs its host (`vars.REDIS_HOST`, default `redis`), port and password (`secrets.REDIS_PASSWORD`).
4. **PostgreSQL** is external; the database `node_red_analytics` must exist. The chart connects directly to `vars.POSTGRES_HOST` (no `postgres` ExternalName Service).
5. GitHub-hosted `ubuntu-24.04` runners must be enabled for the repository and able to reach
   the public registry route and OpenShift API. The registry certificate must be trusted by
   the runner. `buildah`, `skopeo`, Helm v3 and `jq` are provided by the runner image; the
   deploy job installs the OpenShift CLI.

## GitHub configuration

Shared secrets (e.g. `JWT_SECRET`, `INTERNAL_SECRET`) are best defined at organization level;
service-specific ones at repository or environment (`openshift`) level.

| Name | Kind | Required | Notes |
| --- | --- | --- | --- |
| `vars.OCP_REGISTRY` | var | yes | Public registry route host, without a scheme, reachable from GitHub-hosted runners |
| `secrets.OCP_REGISTRY_TOKEN` | secret | yes | Registry image-pusher token; configure at repository or organization level |
| `vars.OPENSHIFT_SERVER` | var | yes | API server URL (fallback `vars.OCP_API_URL`) |
| `secrets.OPENSHIFT_TOKEN` | secret | yes | `ocp-deployer` token (fallback `secrets.OCP_DEPLOY_TOKEN`) |
| `secrets.JWT_SECRET` | secret | yes | JWT signing secret (shared, org level) |
| `secrets.INTERNAL_SECRET` | secret | yes | service-to-service secret (shared, org level) |
| `secrets.POSTGRES_USER` | secret | yes | application DB role |
| `secrets.POSTGRES_PASSWORD` | secret | yes | application DB password (URL-safe characters if DATABASE_URL is composed) |
| `secrets.REDIS_PASSWORD` | secret | no | Redis password; required while redis.auth.enabled is true (default) |
| `secrets.POSTGRES_MIGRATION_USER` | secret | no | optional DDL role for the migration hooks (both or neither) |
| `secrets.POSTGRES_MIGRATION_PASSWORD` | secret | no | optional, pairs with POSTGRES_MIGRATION_USER |
| `vars.POSTGRES_HOST` | var | yes | PostgreSQL host (required) |
| `vars.POSTGRES_PORT` | var | no | default 5432 |
| `vars.POSTGRES_ANALYTICS_DB` | var | no | default node_red_analytics |
| `vars.POSTGRES_SSL` | var | no | true (default) / false; fallback vars.OCP_PG_SSL |
| `vars.REDIS_HOST` | var | no | default redis |
| `vars.REDIS_PORT` | var | no | default 6379 |
| `vars.OCP_SELECTOR_INSTANCE` | var | no | selector label of the adopted objects: name of the old umbrella release (default `node-red-platform`; `nrp` in the Developer Sandbox). Org level |
| `vars.OCP_REGISTRY_TLS_VERIFY` | var | no | Registry certificate verification, `true` by default; disabling it is unsafe |
| `vars.OCP_NAMESPACE` | var | no | default `node-red` |
| `vars.OCP_API_CA` | var | no | PEM CA of the API server |
| `vars.OCP_ROLLOUT_TIMEOUT` | var | no | Helm `--timeout`, default `10m` |
| `vars.OCP_ENVIRONMENT` | var | no | GitHub environment, default `openshift` |
| `vars.OCP_VALUES_ENV` | var | no | adds `deploy/values-<env>.yaml` when it exists |
| `vars.OCP_PULL_REGISTRY` | var | no | default `image-registry.openshift-image-registry.svc:5000` |
| `vars.OCP_IMAGE_NAMESPACE` | var | no | default `node-red-images` |

## How a deploy works

1. `build-push` and `build-push-migrate` publish the image(s) and output their digests.
2. `deploy` checks the configuration (pinned `@sha256:` references, required vars/secrets,
   `oc`/`helm`/`jq`), writes a kubeconfig in `$RUNNER_TEMP` and runs `oc whoami`.
3. Secret values are written by `jq` from the step environment into a 0600 values file in
   `$RUNNER_TEMP`; non-secret overrides go to a second file. Nothing secret is passed as a
   process argument.
4. `helm upgrade --install --atomic --wait --timeout $OCP_ROLLOUT_TIMEOUT --history-max 10`
   renders the chart with `image.ref` and `migrations.image.ref`. `--atomic` is added once the release exists: a
   failed upgrade is rolled back by Helm. The first install runs without it, because a failed
   atomic install uninstalls the release and would delete the adopted objects. On failure the
   workflow prints the release history, pods, warning events and the hook Job logs.
5. The step summary shows release, revision and image. The kubeconfig and values files are
   always deleted.

Before the Deployment changes, Helm runs the `analytics-migrate` hook Job (`pre-install,pre-upgrade`) with
the `-migrate` image built by `build-push-migrate`. Its credentials come from a short-lived
`node-red-analytics-hook-secrets` Secret that Helm deletes once the hooks finish. A failing hook aborts
the upgrade; the failed Job is kept for its logs (printed by the workflow).

Render locally: `helm template node-red-analytics deploy/chart -f <values-with-dummies>.yaml`.

## Rollback

```bash
helm history node-red-analytics -n <ns>
helm rollback node-red-analytics <revision> -n <ns> --wait
```

Rollbacks do not run the migration hooks and do not revert database migrations.

## Cutover from the `node-red-platform` release (adoption, one time)

The objects of this service (`deployment/node-red-analytics`, `service/node-red-analytics`, `configmap/node-red-analytics`) were created by the umbrella release
`node-red-platform` (named `nrp` in the Developer Sandbox; below, `<old-release>`). Helm
refuses to install over objects owned by another release, so they are adopted in place.
Names and the Deployment selector (`app.kubernetes.io/name` plus
`app.kubernetes.io/instance: <old-release>`, chart value `selectorInstance`) are kept identical
because selectors are immutable: set `vars.OCP_SELECTOR_INSTANCE` (org level) when the old
release was not called `node-red-platform`; the adopt script prints the live value.

1. **Adopt** (every service repository, before any of their workflows runs):
   ```bash
   OCP_NAMESPACE=<ns> bash deploy/adopt-from-platform.sh            # dry run: prints the changes
   OCP_NAMESPACE=<ns> bash deploy/adopt-from-platform.sh --apply
   ```
2. **Forget the old release without deleting anything** (once, after all services are adopted):
   ```bash
   oc get secret -n <ns> -l owner=helm,name=<old-release> -o yaml > old-release-backup.yaml
   oc delete secret -n <ns> -l owner=helm,name=<old-release>
   ```
   Do **not** run `helm uninstall <old-release>`: it deletes every object listed in the
   stored release manifest, regardless of the new ownership annotations. Until this step is
   done, a `helm upgrade` of `<old-release>` would fight over the adopted objects.
   The backup holds the old release record (values and rendered manifests; the platform
   chart rendered no Secret objects, but keep the file private).
3. **Deploy**: run this repository's workflow (or `helm upgrade --install` manually with the
   same values). The first run is an install that takes over the adopted objects.

Left untouched and managed manually afterwards: the shared Secrets of the old chart
(`node-red-platform-secrets`, `postgres-app`, `redis-auth`), Redis (StatefulSet, Services,
PVC) and the `postgres` ExternalName Service (no longer used by the new charts).

## Notes

- `readOnlyRootFilesystem` stays disabled, as in the platform chart (Next.js writes under
  `.next/server`); writable paths are emptyDir volumes (`writablePaths`).
- Pods roll automatically when the ConfigMap or Secret values change (`checksum/*` annotations).
