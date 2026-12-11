#!/bin/sh
# Envía N peticiones a un Service de ParkSpot y cuenta qué versión respondió.
# Uso: rollouts/traffic.sh <servicio> [peticiones]
#   rollouts/traffic.sh parkspot-canary 100
set -e
SVC=${1:-parkspot-canary}
N=${2:-50}
kubectl -n parkspot run "traffic-$$" --rm -i --quiet --restart=Never --image=busybox:1.36 -- sh -c "sleep 2;
  for i in \$(seq 1 $N); do
    out=\$(wget -q -T 3 -O- http://$SVC/api/version 2>/dev/null) && echo \"\$out\" | sed 's/.*\"version\":\"\([^\"]*\)\".*/v\1 OK/' || echo 'ERROR 500'
  done" | sort | uniq -c
