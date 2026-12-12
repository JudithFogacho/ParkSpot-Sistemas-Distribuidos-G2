#!/usr/bin/env bash
# Restaura un nodo de estacionamiento en Kubernetes desde el volumen de respaldos.
#   scripts/restore-k8s.sh UC                 usa el respaldo más reciente de UC
#   scripts/restore-k8s.sh UC 2026-12-12T21-00-07-123Z.json
# Variables: NS (namespace, por defecto parkspot), IMAGE (por defecto parkspot:1.0.0).
set -euo pipefail
LOT=$(printf '%s' "${1:?Uso: scripts/restore-k8s.sh <UC|CC|HM> [archivo.json]}" | tr '[:lower:]' '[:upper:]')
FILE=${2:-}
NS=${NS:-parkspot}
IMAGE=${IMAGE:-parkspot:1.0.0}
POD="parkspot-restore-$(printf '%s' "$LOT" | tr '[:upper:]' '[:lower:]')-$(date +%s)"

# Sin archivo: el más reciente de /backups/<LOT> (los nombres son fechas ISO, se ordenan solos).
SCRIPT="f=${FILE:+/backups/$LOT/$FILE}; [ -n \"\$f\" ] || f=\$(ls /backups/$LOT/*.json | sort | tail -1); echo \"Restaurando $LOT desde \$f\"; node src/backup/run.js restore $LOT \"\$f\""

kubectl -n "$NS" run "$POD" --rm -i --restart=Never --image="$IMAGE" --image-pull-policy=IfNotPresent \
  --labels="app=parkspot,component=backup,parkspot/role=backup" --overrides="$(cat <<JSON
{
  "spec": {
    "automountServiceAccountToken": false,
    "securityContext": { "runAsNonRoot": true, "runAsUser": 1000, "runAsGroup": 1000 },
    "containers": [{
      "name": "restore",
      "image": "$IMAGE",
      "command": ["sh", "-c", $(printf '%s' "$SCRIPT" | node -e 'process.stdin.on("data",d=>process.stdout.write(JSON.stringify(String(d))))')],
      "env": [
        { "name": "NODE_URLS", "value": "UC=http://parkspot-node-uc:4001,CC=http://parkspot-node-cc:4002,HM=http://parkspot-node-hm:4003" },
        { "name": "NODE_KEYS_SECRET", "valueFrom": { "secretKeyRef": { "name": "parkspot-secrets", "key": "node-keys-secret", "optional": true } } }
      ],
      "volumeMounts": [{ "name": "backups", "mountPath": "/backups", "readOnly": true }]
    }],
    "volumes": [{ "name": "backups", "persistentVolumeClaim": { "claimName": "parkspot-backups" } }]
  }
}
JSON
)"
