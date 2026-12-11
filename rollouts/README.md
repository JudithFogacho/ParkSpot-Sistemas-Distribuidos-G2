# Despliegue progresivo de ParkSpot con Argo Rollouts (Canary y Blue-Green)

Este directorio contiene dos recursos `Rollout`, uno por estrategia, que se usan en lugar de un `Deployment`. Los dos despliegan el gateway de ParkSpot (interfaz web + API) en el namespace `parkspot` y usan los nodos de estacionamiento de `k8s/nodes.yml`.

| Archivo | Contenido |
|---|---|
| `canary-rollout.yml` | Rollout **Canary**: 5 réplicas, pasos de 20 %, pausas manuales y con duración. |
| `canary-services.yml` | `parkspot-canary` (NodePort 30190, todo el tráfico), `parkspot-canary-preview` (NodePort 30191, solo la versión nueva), `parkspot-canary-stable` y un Service headless. |
| `bluegreen-rollout.yml` | Rollout **Blue-Green**: 3 réplicas y promoción manual (`autoPromotionEnabled: false`). |
| `bluegreen-services.yml` | `parkspot-bluegreen` (activo, NodePort 30290), `parkspot-bluegreen-preview` (NodePort 30291) y un Service headless. |
| `traffic.sh` | Envía N peticiones a un Service y cuenta qué versión respondió y cuántas fallaron. |

## Levantar todo de una vez

`scripts/k8s.sh` arranca Minikube y el Metrics Server, carga las imágenes v1, v2 y v2.1, espera a que Argo CD sincronice, crea los Rollouts y abre las interfaces de Argo CD (https://localhost:8443) y de Argo Rollouts (http://localhost:3100):

```bash
scripts/k8s.sh up
```

Opciones: `up --rebuild` reconstruye las imágenes, `up --reset` deja los Rollouts otra vez en v1 para repetir la demostración, `status` muestra el estado y `down` cierra las interfaces (`down --stop` también apaga Minikube).

## Cómo cumple cada condición

1. **Se usa `Rollout` en lugar de `Deployment`**: `kind: Rollout` (`argoproj.io/v1alpha1`).
2. **Incrementos del 20 %**: `setWeight` de 20, 40, 60 y 80, y luego 100. Con 5 réplicas, cada 20 % equivale a 1 pod. Sin service mesh, el peso se reparte según el número de réplicas.
3. **Pausas entre etapas**: hay un paso `pause` después de cada `setWeight`.
4. **Pausas que permiten validar a mano**: las del 20 % y el 80 % son indefinidas (`pause: {}`), así que el despliegue espera hasta que alguien lo promueva. Las del 40 % y el 60 % duran 2 minutos (`pause: {duration: 2m}`). Ese tiempo sirve para validar en el Service de preview, y también se puede promover antes.
5. **Imágenes distintas para cada versión**: `parkspot:1.0.0` (v1, insignia azul) y `parkspot:2.0.0` (v2, insignia verde). Hay además `parkspot:2.1.0`, una versión con un defecto simulado: el 50 % de las peticiones a `/api/*` responden 500.
6. **Promoción manual**: `kubectl argo rollouts promote`. En Blue-Green se suma `autoPromotionEnabled: false`.
7. **Rollback**: `kubectl argo rollouts abort` y `kubectl argo rollouts undo`, demostrados con la versión defectuosa 2.1.0.

La versión desplegada aparece como una insignia en la cabecera de la web (`v1.0.0` / `v2.0.0`). También se puede consultar en `GET /api/version`.

## 0. Preparación

Construir las tres imágenes con Docker y cargarlas en Minikube:

```bash
docker build -t parkspot:1.0.0 --build-arg APP_VERSION=1.0.0 .
```

```bash
docker build -t parkspot:2.0.0 --build-arg APP_VERSION=2.0.0 .
```

```bash
docker build -t parkspot:2.1.0 --build-arg APP_VERSION=2.1.0 --build-arg FAULT_RATE=0.5 .
```

```bash
minikube image load parkspot:1.0.0 parkspot:2.0.0 parkspot:2.1.0 --overwrite=true
```

Aplicar los Rollouts y Services. Empiezan en v1:

```bash
kubectl apply -f rollouts/
```

Para seguir el progreso en tiempo real, en otra terminal o con el dashboard en http://localhost:3100:

```bash
kubectl argo rollouts -n parkspot get rollout parkspot-canary --watch
```

```bash
kubectl argo rollouts dashboard
```

Para abrir la web desde macOS:

```bash
minikube service parkspot-canary -n parkspot
```

## 1. Canary: de v1 a v2 con promoción manual

Lanzar la nueva versión. El rollout sube al 20 % y se queda en pausa:

```bash
kubectl argo rollouts -n parkspot set image parkspot-canary gateway=parkspot:2.0.0
```

Ver cómo se reparte el tráfico (alrededor de 80 % v1 y 20 % v2) y validar la versión nueva por separado:

```bash
rollouts/traffic.sh parkspot-canary 100
```

```bash
rollouts/traffic.sh parkspot-canary-preview 20
```

Promover manualmente. Pasa al 40 % y el temporizador de 2 minutos lo lleva solo al 60 %, luego otros 2 minutos hasta el 80 %:

```bash
kubectl argo rollouts -n parkspot promote parkspot-canary
```

En el 80 % el despliegue vuelve a esperar una promoción manual. Al promover, llega al 100 % y v2 pasa a ser la versión estable:

```bash
kubectl argo rollouts -n parkspot promote parkspot-canary
```

Para saltar todos los pasos de una vez existe `promote --full`.

Resultado medido en Minikube con `traffic.sh`:

| Paso | v1 | v2 |
|---|---|---|
| 20 % | 82 % | 18 % |
| 40 % | 61 % | 39 % |
| 80 % | 24 % | 76 % |
| 100 % | 0 % | 100 % |

## 2. Canary: rollback ante un problema

Desplegar la versión defectuosa:

```bash
kubectl argo rollouts -n parkspot set image parkspot-canary gateway=parkspot:2.1.0
```

Al validar en el preview aparece el problema: cerca de la mitad de las respuestas son `ERROR 500`. Como solo el 20 % de los usuarios recibe la versión nueva, el impacto queda limitado (en la prueba, 6 errores de cada 100):

```bash
rollouts/traffic.sh parkspot-canary-preview 30
```

**Abortar**: el tráfico vuelve de inmediato al 100 % en la versión estable y el Rollout queda en estado `Degraded`:

```bash
kubectl argo rollouts -n parkspot abort parkspot-canary
```

**Deshacer**: el spec vuelve a la revisión anterior (`parkspot:2.0.0`) y el Rollout vuelve a `Healthy`:

```bash
kubectl argo rollouts -n parkspot undo parkspot-canary
```

```bash
rollouts/traffic.sh parkspot-canary 50
```

`undo` también sirve para volver a una versión ya promovida, con `--to-revision=<n>`. Las revisiones se listan con `kubectl argo rollouts -n parkspot get rollout parkspot-canary`.

## 3. Blue-Green: de v1 a v2 con promoción manual

Desplegar v2. Las réplicas green se levantan detrás del Service de preview y los usuarios siguen en blue (v1):

```bash
kubectl argo rollouts -n parkspot set image parkspot-bluegreen gateway=parkspot:2.0.0
```

```bash
rollouts/traffic.sh parkspot-bluegreen 30
```

```bash
rollouts/traffic.sh parkspot-bluegreen-preview 30
```

Promover. El Service activo cambia de golpe a v2, y blue se mantiene 2 minutos (`scaleDownDelaySeconds`) por si hay que volver atrás:

```bash
kubectl argo rollouts -n parkspot promote parkspot-bluegreen
```

## 4. Blue-Green: rollback

```bash
kubectl argo rollouts -n parkspot set image parkspot-bluegreen gateway=parkspot:2.1.0
```

El preview muestra errores 500 y el Service activo sigue al 100 % en v2:

```bash
rollouts/traffic.sh parkspot-bluegreen-preview 30
```

Abortar y deshacer. Los usuarios nunca reciben la versión defectuosa:

```bash
kubectl argo rollouts -n parkspot abort parkspot-bluegreen
```

```bash
kubectl argo rollouts -n parkspot undo parkspot-bluegreen
```

## Notas

- Estos Rollouts se aplican con `kubectl` y no están en `k8s/`. Si Argo CD los gestionara, `selfHeal` revertiría los `set image` y `undo` hechos a mano durante la demostración.
- Los nodos de estacionamiento envían su heartbeat también a los pods de los Rollouts, a través de los Services headless `parkspot-canary-headless` y `parkspot-bluegreen-headless` (variable `GATEWAY_DNS` en `k8s/nodes.yml`). Por eso la web de cada versión muestra datos reales.
