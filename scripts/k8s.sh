#!/usr/bin/env bash
# Levanta (o detiene) todo el entorno de Kubernetes de ParkSpot en Minikube:
# imágenes, Argo CD (GitOps), Argo Rollouts (Canary / Blue-Green) y sus interfaces web.
#
# Uso:
#   scripts/k8s.sh up              levanta todo (si ya está levantado, no cambia nada)
#   scripts/k8s.sh up --rebuild    además reconstruye las imágenes v1, v2 y v2.1
#   scripts/k8s.sh up --reset      además deja los Rollouts otra vez en v1 (para repetir la demo)
#   scripts/k8s.sh status          muestra el estado de todo
#   scripts/k8s.sh down            cierra las interfaces web (port-forwards)
#   scripts/k8s.sh down --stop     además apaga Minikube
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

NS=parkspot
RUN_DIR="$ROOT/.k8s-run"          # PIDs y logs de los port-forwards
ARGOCD_PORT=8443
ROLLOUTS_PORT=3100

blue() { printf '\033[1;34m▶ %s\033[0m\n' "$*"; }
ok()   { printf '\033[32m✔ %s\033[0m\n' "$*"; }
warn() { printf '\033[33m! %s\033[0m\n' "$*"; }

need() { command -v "$1" >/dev/null 2>&1 || { echo "Falta '$1'. Instálalo antes de continuar." >&2; exit 1; }; }

port_busy() { lsof -iTCP:"$1" -sTCP:LISTEN -P >/dev/null 2>&1; }

# Lanza un proceso en segundo plano y guarda su PID (si el puerto ya está en uso, no hace nada).
background() {
  local name=$1 port=$2; shift 2
  if port_busy "$port"; then ok "$name ya está disponible en el puerto $port"; return; fi
  mkdir -p "$RUN_DIR"
  nohup "$@" >"$RUN_DIR/$name.log" 2>&1 &
  echo $! >"$RUN_DIR/$name.pid"
  sleep 2
  if port_busy "$port"; then ok "$name escuchando en el puerto $port"; else warn "$name no arrancó: revisa $RUN_DIR/$name.log"; fi
}

build_image() {
  local version=$1 fault=$2
  docker build -q -t "parkspot:$version" --build-arg APP_VERSION="$version" --build-arg FAULT_RATE="$fault" . >/dev/null
  minikube image load "parkspot:$version" --overwrite=true
  ok "Imagen parkspot:$version cargada en Minikube"
}

# Clave de un nodo derivada del secreto maestro: HMAC-SHA256(maestro, "parkspot-node:<ID>")
# (la misma derivación que src/shared/util.js → deriveNodeKey).
derive_key() { printf 'parkspot-node:%s' "$2" | openssl dgst -sha256 -hmac "$1" | awk '{print $NF}'; }

# Crea el Secret parkspot-secrets si no existe. Nunca se guarda en Git: lo genera cada clúster.
ensure_secrets() {
  kubectl get namespace $NS >/dev/null 2>&1 || kubectl create namespace $NS >/dev/null
  if kubectl -n $NS get secret parkspot-secrets >/dev/null 2>&1; then ok "Secret parkspot-secrets ya existe"; return; fi
  need openssl
  local master admin
  master=$(openssl rand -hex 32)
  admin=$(openssl rand -hex 16)
  kubectl -n $NS create secret generic parkspot-secrets \
    --from-literal=node-keys-secret="$master" \
    --from-literal=admin-token="$admin" \
    --from-literal=node-key-uc="$(derive_key "$master" UC)" \
    --from-literal=node-key-cc="$(derive_key "$master" CC)" \
    --from-literal=node-key-hm="$(derive_key "$master" HM)" >/dev/null
  ok "Secret parkspot-secrets creado (claves de los nodos y token de administración)"
  # Si la aplicación ya estaba desplegada, se reinicia para que lea las claves nuevas.
  for d in parkspot-gateway parkspot-node-uc parkspot-node-cc parkspot-node-hm; do
    kubectl -n $NS rollout restart deploy/$d >/dev/null 2>&1 || true
  done
}

up() {
  local rebuild=false reset=false
  for arg in "$@"; do
    case $arg in
      --rebuild) rebuild=true ;;
      --reset) reset=true ;;
      *) echo "Opción desconocida: $arg" >&2; exit 1 ;;
    esac
  done
  need docker; need minikube; need kubectl

  blue "1/7 Docker"
  docker info >/dev/null 2>&1 || { echo "Docker no está corriendo: abre Docker Desktop y vuelve a ejecutar." >&2; exit 1; }
  ok "Docker en marcha"

  blue "2/7 Minikube"
  if minikube status >/dev/null 2>&1; then ok "Minikube ya está en marcha"; else minikube start; fi
  kubectl config use-context minikube >/dev/null
  ensure_secrets

  blue "3/7 Metrics Server (para el HPA)"
  minikube addons enable metrics-server >/dev/null && ok "metrics-server habilitado"

  blue "4/7 Imágenes de la aplicación"
  local images; images=$(minikube image ls)
  for spec in "1.0.0 0" "2.0.0 0" "2.1.0 0.5"; do
    set -- $spec
    if $rebuild || ! grep -q "parkspot:$1" <<<"$images"; then build_image "$1" "$2"; else ok "parkspot:$1 ya existe"; fi
  done

  blue "5/7 Argo CD y Argo Rollouts"
  kubectl -n argocd rollout status deploy/argocd-server --timeout=180s >/dev/null
  kubectl -n argocd rollout status deploy/argocd-repo-server --timeout=180s >/dev/null
  kubectl -n argo-rollouts rollout status deploy/argo-rollouts --timeout=180s >/dev/null
  ok "Controladores listos"
  kubectl apply -f argocd/application.yml >/dev/null
  kubectl -n argocd annotate application parkspot argocd.argoproj.io/refresh=normal --overwrite >/dev/null
  printf '  esperando a que Argo CD sincronice'
  for _ in $(seq 1 36); do
    local st; st=$(kubectl -n argocd get application parkspot -o jsonpath='{.status.sync.status}/{.status.health.status}' 2>/dev/null || true)
    [ "$st" = "Synced/Healthy" ] && break
    printf '.'; sleep 5
  done
  echo; ok "Aplicación parkspot: $(kubectl -n argocd get application parkspot -o jsonpath='{.status.sync.status} / {.status.health.status}')"

  blue "6/7 Rollouts (Canary y Blue-Green)"
  if $reset; then
    kubectl -n $NS delete rollout parkspot-canary parkspot-bluegreen --ignore-not-found >/dev/null
    ok "Rollouts eliminados para empezar de nuevo en v1"
  fi
  kubectl apply -f rollouts/canary-services.yml -f rollouts/bluegreen-services.yml >/dev/null
  # Los Rollouts solo se crean si no existen: así no se pisa la versión que tengan desplegada.
  for r in canary bluegreen; do
    if ! kubectl -n $NS get rollout "parkspot-$r" >/dev/null 2>&1; then
      kubectl apply -f "rollouts/$r-rollout.yml" >/dev/null && ok "parkspot-$r creado en v1"
    fi
  done
  kubectl -n $NS rollout status deploy/parkspot-gateway --timeout=180s >/dev/null
  for r in parkspot-canary parkspot-bluegreen; do
    # Espera solo mientras esté desplegando; si está en pausa (demo a medias) se deja tal cual.
    for _ in $(seq 1 36); do
      [ "$(kubectl -n $NS get rollout "$r" -o jsonpath='{.status.phase}')" = "Progressing" ] || break
      sleep 5
    done
    ok "$r: $(kubectl -n $NS get rollout "$r" -o jsonpath='{.status.phase}') · $(kubectl -n $NS get rollout "$r" -o jsonpath='{.spec.template.spec.containers[0].image}')"
  done

  blue "7/7 Interfaces web"
  background argocd-ui "$ARGOCD_PORT" kubectl -n argocd port-forward svc/argocd-server "$ARGOCD_PORT:443"
  if kubectl argo rollouts version >/dev/null 2>&1; then
    background rollouts-dashboard "$ROLLOUTS_PORT" kubectl argo rollouts dashboard -n $NS -p "$ROLLOUTS_PORT"
  else
    warn "No está el plugin kubectl-argo-rollouts: brew install argoproj/tap/kubectl-argo-rollouts"
  fi
  local ip; ip=$(minikube ip)

  cat <<EOF

────────────────────────────────────────────────────────────────────────
 Argo CD                https://localhost:$ARGOCD_PORT   (usuario: admin)
   contraseña:          kubectl -n argocd get secret argocd-initial-admin-secret -o jsonpath='{.data.password}' | base64 -d; echo
 Argo Rollouts          http://localhost:$ROLLOUTS_PORT/rollouts/$NS
 Token del panel /admin: kubectl -n $NS get secret parkspot-secrets -o jsonpath='{.data.admin-token}' | base64 -d; echo

 Aplicación (NodePort en $ip; en macOS ábrelos con 'minikube service <nombre> -n $NS'):
   parkspot-gateway            :30090  Deployment + HPA (Argo CD)
   parkspot-canary             :30190  Canary, todo el tráfico
   parkspot-canary-preview     :30191  Canary, solo la versión nueva
   parkspot-bluegreen          :30290  Blue-Green, activo
   parkspot-bluegreen-preview  :30291  Blue-Green, preview

 Medir tráfico:  rollouts/traffic.sh parkspot-canary 100
 Apagar:         scripts/k8s.sh down   (o 'down --stop' para apagar Minikube)
────────────────────────────────────────────────────────────────────────
EOF
}

status() {
  minikube status | sed -n '1,4p'
  echo
  kubectl -n argocd get application parkspot 2>/dev/null || true
  echo
  kubectl -n $NS get rollouts,deploy,hpa,svc 2>/dev/null || true
  echo
  for name in argocd-ui rollouts-dashboard; do
    if [ -f "$RUN_DIR/$name.pid" ] && kill -0 "$(cat "$RUN_DIR/$name.pid")" 2>/dev/null; then ok "$name en marcha"; else warn "$name detenido"; fi
  done
}

down() {
  for name in argocd-ui rollouts-dashboard; do
    if [ -f "$RUN_DIR/$name.pid" ]; then
      kill "$(cat "$RUN_DIR/$name.pid")" 2>/dev/null && ok "$name detenido" || true
      rm -f "$RUN_DIR/$name.pid"
    fi
  done
  if [ "${1:-}" = "--stop" ]; then minikube stop; fi
}

case "${1:-}" in
  up) shift; up "$@" ;;
  status) status ;;
  down) shift; down "$@" ;;
  *) sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
