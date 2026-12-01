#!/usr/bin/env bash
# Hands the existing node-red-analytics objects created by the former umbrella release
# (`node-red-platform`; `nrp` in the Developer Sandbox) over to this repository's Helm release `node-red-analytics`, in place
# (no downtime, PVC data untouched). It only sets Helm ownership metadata:
#   annotations meta.helm.sh/release-name=node-red-analytics, meta.helm.sh/release-namespace=<ns>
#   label       app.kubernetes.io/managed-by=Helm
# It never deletes anything and never reads Secret data. Objects the new chart does not render
# (shared Secrets, Redis, the `postgres` ExternalName Service) are left untouched.
#
# Usage: deploy/adopt-from-platform.sh [--dry-run | --apply]   (default --dry-run)
# Namespace: $OCP_NAMESPACE, else the current oc project. Idempotent. See deploy/README.md.
set -euo pipefail

RELEASE="node-red-analytics"
RESOURCES=(deployment/node-red-analytics service/node-red-analytics configmap/node-red-analytics)

mode="dry-run"
case "${1:---dry-run}" in
  --dry-run) mode="dry-run" ;;
  --apply) mode="apply" ;;
  -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
  *) echo "unknown argument: $1 (use --dry-run or --apply)" >&2; exit 2 ;;
esac

command -v oc >/dev/null 2>&1 || { echo "oc is required" >&2; exit 1; }
namespace="${OCP_NAMESPACE:-$(oc project -q)}"
echo "Namespace: $namespace | release: $RELEASE | mode: $mode"

changed=0
for res in "${RESOURCES[@]}"; do
  if ! oc get "$res" -n "$namespace" -o name >/dev/null 2>&1; then
    echo "skip   $res (not found; the chart will create it)"
    continue
  fi
  current=$(oc get "$res" -n "$namespace" -o go-template='{{with .metadata.annotations}}{{index . "meta.helm.sh/release-name"}}|{{index . "meta.helm.sh/release-namespace"}}{{end}}|{{with .metadata.labels}}{{index . "app.kubernetes.io/managed-by"}}{{end}}')
  if [ "$current" = "$RELEASE|$namespace|Helm" ]; then
    echo "ok     $res (already owned by $RELEASE)"
    continue
  fi
  owner="${current%%|*}"
  echo "adopt  $res (current release: ${owner:-none} -> $RELEASE)"
  changed=$((changed + 1))
  if [ "$mode" = "apply" ]; then
    oc annotate "$res" -n "$namespace" --overwrite \
      "meta.helm.sh/release-name=$RELEASE" "meta.helm.sh/release-namespace=$namespace" >/dev/null
    oc label "$res" -n "$namespace" --overwrite "app.kubernetes.io/managed-by=Helm" >/dev/null
  fi
done

# The Deployment selector is immutable: the chart value selectorInstance (GitHub variable
# OCP_SELECTOR_INSTANCE) must equal the live app.kubernetes.io/instance selector label.
if instance=$(oc get "deployment/$RELEASE" -n "$namespace" -o jsonpath='{.spec.selector.matchLabels.app\.kubernetes\.io/instance}' 2>/dev/null) && [ -n "$instance" ]; then
  if [ "$instance" = "node-red-platform" ]; then
    echo "note   selector instance is node-red-platform (chart default)"
  else
    echo "note   selector instance is '$instance': set GitHub variable OCP_SELECTOR_INSTANCE=$instance"
  fi
fi

if [ "$mode" = "dry-run" ]; then
  echo "$changed object(s) would be adopted. Re-run with --apply to change them."
else
  echo "$changed object(s) adopted."
fi
