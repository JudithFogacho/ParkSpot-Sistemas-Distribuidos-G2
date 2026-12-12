# Despliegue de ParkSpot con Kubernetes y Argo CD (GitOps)

El repositorio es la fuente de verdad: Argo CD observa la carpeta `k8s/` de la rama `main`
y sincroniza automáticamente cualquier cambio con el clúster.

## Levantar todo de una vez

`scripts/k8s.sh` arranca Minikube y el Metrics Server, carga las imágenes v1, v2 y v2.1, espera a que Argo CD sincronice, crea los Rollouts y abre las interfaces de Argo CD (https://localhost:8443) y de Argo Rollouts (http://localhost:3100):

```bash
scripts/k8s.sh up
```

Opciones: `up --rebuild` reconstruye las imágenes, `up --reset` deja los Rollouts otra vez en v1 para repetir la demostración, `status` muestra el estado y `down` cierra las interfaces (`down --stop` también apaga Minikube).

## Manifiestos

| Archivo | Contenido |
|---|---|
| `deployment.yml` | Deployment `parkspot-gateway` (interfaz web + API): 2 réplicas, labels `app=parkspot, component=gateway`, requests 100m CPU / 64Mi, limits 500m / 256Mi, puerto 3000, probes. |
| `service.yml` | Service **NodePort** `parkspot-gateway` (`port 80 → targetPort 3000`, `nodePort 30090`) + Service headless para que los nodos descubran todas las réplicas del gateway. |
| `hpa.yml` | HPA `autoscaling/v2`: mín. 2, máx. 5 réplicas, objetivo 50 % de CPU sobre el Deployment `parkspot-gateway`. |
| `nodes.yml` | Los tres nodos de estacionamiento (UC, CC, HM): Deployment + Service ClusterIP + PVC cada uno. |
| `namespace.yml` | Namespace `parkspot`. |
| `backup.yml` | CronJob `parkspot-backup` (cada 15 min, `concurrencyPolicy: Forbid`) + PVC `parkspot-backups`: respalda el estado de los 3 nodos y conserva 96 copias. Restaurar: `scripts/restore-k8s.sh UC` (el más reciente) o `scripts/restore-k8s.sh UC <archivo>.json`. Respaldo manual: `kubectl -n parkspot create job respaldo-ya --from=cronjob/parkspot-backup`. |
| `rbac.yml` | ServiceAccount `parkspot-gateway` + Role/RoleBinding con permisos **solo** sobre `leases` (get, create, update): las réplicas del gateway eligen una líder con el Lease `parkspot-gateway-leader`. |
| `seguridad/networkpolicy.yml` | **Opcional, no lo sincroniza Argo CD.** Denegación por defecto; solo el gateway recibe tráfico externo y solo el gateway habla con los nodos. Requiere un CNI con NetworkPolicy fiable (`minikube start --cni=calico`). |

**Secret `parkspot-secrets`:** lo crea `scripts/k8s.sh` la primera vez (no está en Git). Contiene el secreto maestro
de las claves de los nodos, la clave derivada de cada nodo y el token del panel `/admin`. Los pods lo leen con
`optional: true`, así que sin el Secret la aplicación arranca igual, sin autenticación. Token del panel:

```bash
kubectl -n parkspot get secret parkspot-secrets -o jsonpath='{.data.admin-token}' | base64 -d; echo
```
| `../argocd/application.yml` | Application de Argo CD (fuera de `k8s/` para que no se sincronice a sí misma). |

**Réplicas del gateway y estado:** el gateway guarda en memoria los snapshots que le envían los
nodos. Para que todas las réplicas creadas por el HPA tengan datos, cada nodo resuelve el Service
headless (`GATEWAY_DNS=parkspot-gateway-headless:3000`) y envía su heartbeat a la IP de cada réplica.

## Requisitos

- Minikube con el addon Metrics Server: `minikube addons enable metrics-server`
- Argo CD instalado en el namespace `argocd`.

## 1. Construir la imagen dentro de Minikube

Los manifiestos usan `image: parkspot:1.0.0` con `imagePullPolicy: IfNotPresent`, así que la
imagen debe existir en el runtime de Minikube:

```bash
minikube image build -t parkspot:1.0.0 .
```

## 2. Crear la aplicación en Argo CD

Con los manifiestos ya subidos a `main` en GitHub:

```bash
kubectl apply -f argocd/application.yml
```

Alternativa desde la interfaz de Argo CD: *New App* → repositorio
`https://github.com/JudithFogacho/ParkSpot-Sistemas-Distribuidos-G2.git`, revisión `main`,
ruta `k8s`, clúster `https://kubernetes.default.svc`, namespace `parkspot`,
*Sync Policy: Automatic* con *Prune* y *Self Heal*, y *Auto-create namespace*.

Comprobar el estado:

```bash
kubectl -n argocd get application parkspot
```

## 3. Verificar

```bash
kubectl -n parkspot get pods,svc,hpa
```

Acceder a la aplicación (con el driver Docker en macOS el NodePort se abre mediante un túnel):

```bash
minikube service parkspot-gateway -n parkspot
```

## 4. Probar el HPA

Generar carga contra el Service:

```bash
kubectl -n parkspot run load-gen --image=busybox:1.36 --restart=Never -- /bin/sh -c 'for i in 1 2 3 4 5 6 7 8; do (while true; do wget -q -O- http://parkspot-gateway/api/lots >/dev/null; done) & done; sleep 180'
```

Observar cómo suben y bajan las réplicas:

```bash
kubectl -n parkspot get hpa parkspot-gateway -w
```

Al terminar la carga, las réplicas vuelven a 2 tras ~1 minuto (`stabilizationWindowSeconds: 60`).

```bash
kubectl -n parkspot delete pod load-gen
```

## 5. Demostrar GitOps

Cambiar algo en `k8s/` (por ejemplo `replicas` de un nodo o un límite de recursos), hacer commit y
push a `main`. Argo CD detecta el cambio (sondeo cada ~3 min, o *Refresh* en la UI) y lo aplica
solo. Si se modifica un recurso a mano con `kubectl`, *Self Heal* lo revierte al estado de Git.
