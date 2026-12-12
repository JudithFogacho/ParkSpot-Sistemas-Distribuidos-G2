# ParkSpot — Sistema distribuido de reserva de estacionamientos

Proyecto de **Sistemas Distribuidos (Grupo 2)**. Integra la disponibilidad de varios estacionamientos independientes
(universidad, centro comercial, hospital) para que los usuarios consulten y reserven espacios de forma **confiable,
incluso ante fallos parciales de conectividad**.

> **Supuesto del proyecto:** no hay conexión con sensores reales. Cada nodo **simula** sus sensores, que ocupan y
> liberan espacios aleatoriamente según una tasa de ocupación configurada en `config/lots.json`.

---

## 1. Problema

- Cada estacionamiento maneja su información por separado → el usuario recorre varios lugares.
- Si un estacionamiento pierde conectividad, su información queda **desactualizada**.
- Dos usuarios pueden intentar ocupar **el mismo espacio** (conflicto).

## 2. Arquitectura

```
                    ┌──────────────────────────────┐
  Navegador  ◄─SSE──┤  GATEWAY / AGREGADOR  :3000  │◄── heartbeats (push cada 2 s) ──┐
  (SPA)      ──HTTP─►  · caché integrada            │                                 │
                    │  · estado de conexión         │── reservas (reenvío + retry) ──┐│
                    │  · fail-fast / reintentos     │                                ││
                    └──────────────────────────────┘                                ▼│
              ┌───────────────────┬───────────────────┬───────────────────┐
              │ Nodo UC  :4001    │ Nodo CC  :4002    │ Nodo HM  :4003    │
              │ Universidad       │ Centro Comercial  │ Hospital          │
              │ · sensores simul. │ · sensores simul. │ · sensores simul. │
              │ · BD propia (JSON)│ · BD propia (JSON)│ · BD propia (JSON)│
              │ · AUTORIDAD de    │ · AUTORIDAD de    │ · AUTORIDAD de    │
              │   sus espacios    │   sus espacios    │   sus espacios    │
              └───────────────────┴───────────────────┴───────────────────┘
```

| Componente | Archivo | Responsabilidad |
|---|---|---|
| Nodo de estacionamiento | `src/node/server.js` | Fuente de verdad de sus espacios y reservas, persistencia local, sensores simulados, heartbeats, simulación de fallos de red |
| Gateway / agregador | `src/gateway/server.js` | Integra la información de todos los nodos, calcula frescura, reenvía reservas al nodo dueño, tiempo real (SSE), sirve el frontend |
| Frontend | `public/` | Las 4 pantallas del prototipo + panel de simulación (`/admin`) |

Cada nodo es un **proceso independiente** (puerto, memoria y archivo de datos propios). Con Docker, cada uno corre en
**su propio contenedor** con su propio volumen.

## 3. Decisiones de diseño (conceptos de sistemas distribuidos)

### 3.1 Partición de datos y autoridad única
Cada espacio pertenece a **un solo nodo**. Las reservas **no** se deciden en el gateway: se reenvían al nodo dueño, que
valida y escribe de forma atómica (Node.js procesa la validación y la escritura sin interrupciones). Por eso **dos
usuarios nunca pueden obtener el mismo espacio**, aunque lleguen al mismo tiempo (probado con 20 solicitudes
concurrentes: 1 gana, 19 reciben `409 Conflict`).

### 3.2 Teorema CAP: lecturas disponibles, escrituras consistentes
- **Lecturas (AP):** el gateway responde desde su caché aunque un nodo falle, y **muestra la frescura** del dato
  (“Información actualizada”, “Posiblemente desactualizada”, “Sin datos recientes”).
- **Escrituras (CP):** una reserva solo se confirma si el nodo dueño la acepta. Si el nodo está sin conexión,
  la reserva se rechaza (`503`, “Reserva no disponible”) en lugar de arriesgar un conflicto.

### 3.3 Detección de fallos por heartbeats
Los nodos envían su snapshot cada 2 s. Según la antigüedad del último heartbeat recibido:

| Antigüedad | Estado | En la interfaz |
|---|---|---|
| < 6 s | `online` | 🟢 Información actualizada |
| 6 – 15 s | `intermittent` | 🟠 Posiblemente desactualizada (la reserva se intenta, el nodo la valida) |
| > 15 s | `offline` | ⚪ Sin datos recientes · Reserva no disponible |

Se usa el reloj **del gateway** (momento de recepción) para medir la antigüedad, evitando problemas de relojes
desincronizados entre máquinas.

### 3.3.1 Heartbeat condicional (menos tráfico)
Si el estado del nodo no cambió desde el último envío, el heartbeat lleva solo `{ lotId, epoch, version }` (≈100 B)
en lugar del snapshot completo (≈2 KB con 40 espacios). El snapshot completo se envía ante cualquier cambio y, como
respaldo, cada `FULL_SYNC_MS` (30 s). Si una réplica del gateway recibe un heartbeat ligero de una versión que no
tiene (porque es nueva, la creó el HPA o perdió un mensaje), responde `needSnapshot: true` y el nodo le envía el estado
completo en ese momento. El panel `/admin` muestra cuántos heartbeats de cada tipo envió cada nodo y el ahorro.

### 3.4 Versionado (reloj lógico) y mensajes fuera de orden
Cada cambio en un nodo incrementa `version`. El gateway descarta un snapshot con versión menor a la que ya tiene
(un heartbeat atrasado nunca pisa uno más reciente). El campo `epoch` identifica la “vida” del estado, por si se
reinicia la base de datos de un nodo.

### 3.5 Reintentos + idempotencia
El gateway reenvía cada reserva con **timeout de 2,5 s y hasta 3 intentos con backoff exponencial y _full jitter_**
(espera aleatoria entre 0 y `min(2 s, 250 ms · 2^(n-1))`): así, varias réplicas del gateway que reintentan a la vez
contra un nodo recién recuperado no lo golpean en ráfagas sincronizadas. Cada solicitud
lleva una **clave de idempotencia** generada por el cliente: si la respuesta se pierde en la red y se reintenta, el nodo
devuelve la reserva ya creada en vez de crear otra. Si después de 3 intentos no hay respuesta, el usuario ve
“No pudimos confirmar… reintenta” y el botón reutiliza la misma clave.

Detalles de la idempotencia:
- La clave puede enviarse en el cuerpo (`idempotencyKey`) o en la cabecera estándar `Idempotency-Key`.
- Reutilizar una clave para **otra** solicitud (otro espacio) devuelve `422 IDEMPOTENCY_MISMATCH`.
- Las claves se olvidan a las 24 h (`IDEMPOTENCY_TTL_MS`), para que el estado del nodo no crezca sin límite.
- **Cancelar es idempotente**: cancelar una reserva ya cancelada devuelve `200` con `alreadyCancelled: true`.
- El cliente genera la clave con `crypto.randomUUID()` o, si el navegador no lo ofrece (HTTP sin TLS), con
  `crypto.getRandomValues()`; nunca con `Math.random()`.
- Cada reserva tiene un identificador interno `res_<UUIDv7>` (RFC 9562, ordenado por tiempo y sin coordinación)
  además del localizador legible `PS-ddmm-A04-XXX`, cuya unicidad ahora se comprueba antes de asignarlo.

### 3.6 Fail-fast y circuit breaker
Si un nodo está `offline` (sin heartbeats), el gateway rechaza inmediatamente las reservas sin esperar timeouts.
Además, cada nodo tiene un **circuit breaker de tres estados**:

| Estado | Comportamiento |
|---|---|
| Cerrado | Las peticiones pasan; se cuentan los fallos seguidos (timeout, error de red o HTTP 5xx). |
| Abierto | Tras `BREAKER_FAILS` (5) fallos seguidos se rechaza al instante con `503 CIRCUIT_OPEN` y `Retry-After`, sin tocar la red. |
| Semiabierto | Pasados `BREAKER_OPEN_MS` (10 s) se deja pasar **una** petición de prueba: si funciona se cierra; si falla, se vuelve a abrir. |

Cubre el caso en que el nodo sigue enviando heartbeats pero no responde a las peticiones del gateway (red asimétrica).
Si el circuito se abre a mitad de los reintentos, la respuesta sigue siendo `504 UNCERTAIN` (la reserva pudo llegar),
y el cliente reintenta con la misma clave de idempotencia. El estado de cada breaker se ve en el panel `/admin`.

### 3.7 Control de carga (contrapresión)
- **Limitación de tasa por cliente (token bucket):** cada IP tiene un cubo de `RATE_LIMIT_BURST` (40) fichas que se
  rellena a `RATE_LIMIT_RPS` (20) fichas/s. Sin fichas, la API responde `429 TOO_MANY_REQUESTS` con `Retry-After`.
  Detrás de un Ingress de confianza, `TRUST_PROXY=1` usa la IP de `X-Forwarded-For` (con un NodePort, kube-proxy
  puede ocultar la IP real; ver `externalTrafficPolicy: Local`).
- **Conexiones SSE acotadas:** máximo `SSE_MAX_PER_IP` (10) por cliente y `SSE_MAX_TOTAL` (2000) por réplica.
- **Clientes lentos:** si un cliente SSE acumula más de `SSE_MAX_BUFFER` (256 KB) sin leer, se le desconecta; al
  reconectarse recibe el estado completo, así que no pierde consistencia.
- **Reservas por usuario:** cada nodo permite como máximo `MAX_ACTIVE_PER_USER` (2) reservas activas por usuario en su
  estacionamiento (`409 USER_LIMIT`), para que nadie acapare espacios.
- En el nodo, los envíos de snapshot concurrentes se fusionan en uno solo y los cuerpos están limitados a 1 MB.

### 3.8 Seguridad (Zero Trust)
Estar dentro de la red no da ningún privilegio:
- **Autenticación nodo ↔ gateway con HMAC-SHA256.** Cada nodo tiene su propia clave, derivada de un secreto maestro
  que solo conoce el gateway (`clave(UC) = HMAC(NODE_KEYS_SECRET, "parkspot-node:UC")`). Los heartbeats van firmados
  (método, ruta, hora y cuerpo) y el gateway rechaza los no firmados (`401`), los de fuera de una ventana de 30 s y los
  de un nodo que intenta publicar otro estacionamiento (`403`). En sentido inverso, el nodo solo acepta peticiones
  firmadas por el gateway (salvo `/health`): nadie puede reservar saltándose el gateway.
- **Contra el envenenamiento del descubrimiento:** las direcciones fijadas en `NODE_URLS` no se pueden cambiar con un
  heartbeat; sin `NODE_URLS`, solo un heartbeat autenticado puede registrar la dirección de su nodo.
- **Panel de administración protegido:** con `ADMIN_TOKEN`, `/api/admin/*` exige `Authorization: Bearer <token>` (el
  panel `/admin` lo pide una vez por sesión del navegador).
- **Kubernetes:** Secret `parkspot-secrets` generado por `scripts/k8s.sh` (nunca en Git); cada nodo recibe solo su
  clave; pods sin token de la API (`automountServiceAccountToken: false`), sin root, con sistema de archivos de solo
  lectura y sin capacidades. Las NetworkPolicy están en `k8s/seguridad/` (opcionales, ver su cabecera).
- Sin secretos configurados todo funciona igual, pero los procesos avisan de que la autenticación está desactivada
  (solo para desarrollo). `npm start` genera un secreto nuevo en cada arranque.

### 3.9 Elección de líder entre réplicas del gateway y SLO del clúster
Las réplicas del gateway son pares sin estado, pero hay tareas que deben hacerse **una sola vez** en todo el clúster.
Para eso eligen una líder con un **Lease de Kubernetes** (`coordination.k8s.io/v1`, guardado en etcd, que usa Raft):

| Parámetro | Valor | Significado |
|---|---|---|
| Duración del Lease | 15 s | Si la líder no renueva en ese tiempo, otra réplica puede tomarlo |
| Plazo de renovación | 10 s | La líder renuncia si no logra renovar antes: nunca hay dos líderes a la vez |
| Reintento | 2 s | Frecuencia con la que se renueva o se intenta tomar |
| Término (`leaseTransitions`) | +1 por cambio | Token de exclusión: acompaña las tareas de la líder |

Las escrituras usan `resourceVersion` (concurrencia optimista): si dos réplicas intentan tomar el Lease a la vez, una
recibe `409` y pierde. Al apagarse (SIGTERM), la líder **libera** el Lease y otra lo toma en ~2 s; si la líder cae de
golpe, en ≤ 17 s. Probado en Minikube con 3 réplicas.

**Tarea de la líder: SLO del clúster.** Cada réplica mide sus peticiones en histogramas por minuto (últimos 10 min).
La líder pide los histogramas a todas las réplicas (Service headless, petición firmada), los suma y calcula
disponibilidad, p95 y p99 de consultas y reservas frente a los objetivos del diseño (99,9 % · 200/500 ms y
99,5 % · 800/3000 ms). Registra en el log cuando un SLO deja de cumplirse o se recupera. `GET /api/slo` en cualquier
réplica devuelve el informe (las demás lo piden a la líder) y el panel `/admin` lo muestra. Sin Kubernetes, la única
réplica es la líder.

### 3.10 Operación autónoma y reconciliación
Mientras un nodo está desconectado, **sus sensores siguen funcionando** y su estado local sigue cambiando y
persistiéndose. Al reconectarse envía su snapshot completo y el gateway registra la reconciliación
(“reconciliado v12 → v31, 19 cambios ocurridos sin conexión”).

### 3.11 Conflictos con el mundo físico: check-in y reubicación
¿Qué pasa si alguien que no conoce el sistema estaciona en un espacio reservado? **El mundo físico prevalece**: no se
puede deshacer un auto estacionado, así que el sistema se adapta.
- **Espacios de contingencia:** los últimos `CONTINGENCY_SPACES` (2) espacios de cada estacionamiento no se pueden
  reservar (`409 CONTINGENCY`); se ven en gris como «Contingencia» y se usan para reubicar.
- **Detección:** si el sensor detecta un vehículo en un espacio reservado sin check-in, el espacio pasa a ocupado y la
  reserva se reubica en un espacio de contingencia o, si no hay, en el libre más cercano (mismo pasillo primero). Si no
  queda ninguno, la reserva pasa a `conflicto`.
- **Aviso en tiempo real:** el nodo publica la reubicación en su snapshot, el gateway la emite por SSE (`reassigned`) y
  la app del usuario afectado muestra «Te reubicamos en el espacio E07» y actualiza su reserva.
- **Check-in:** «Ya llegué: registrar llegada» (en la vida real, un QR en la entrada) marca la reserva como
  `completada` y el espacio como ocupado. Es idempotente.
- La simulación lo provoca al azar (`INTRUDER_RATE`, 1 % por lectura de sensores) o desde el panel `/admin` con
  «Simular un vehículo sin reserva en un espacio reservado».

### 3.12 Persistencia y recuperación
Cada nodo guarda su estado en `data/<ID>.json` con **escritura atómica** (archivo temporal + renombrado). Si el proceso
se detiene, al reiniciar recupera espacios, reservas y claves de idempotencia.

### 3.13 Respaldos programados (RPO 15 min)
El estado de cada nodo vive en su volumen (PVC). Si se pierde el volumen, se pierde el estado: por eso hay respaldos.
- `npm run backup` (y en Kubernetes el CronJob `parkspot-backup`, cada 15 min) pide a cada nodo su estado completo por
  `/admin/backup` (petición **firmada** con la clave del nodo) y lo guarda en `backups/<ID>/<fecha>.json`, conservando
  los últimos 96 (24 h). Un nodo caído no impide respaldar los demás.
- `npm run restore -- UC backups/UC/<archivo>.json` (o `scripts/restore-k8s.sh UC` en Kubernetes) restaura un nodo.
  El nodo adopta una **nueva encarnación** (`epoch`), así los gateways aceptan el estado aunque su versión sea menor que
  la que ya conocían.
- Lo que se pierde como máximo son los cambios de los últimos 15 min (RPO). Las reservas de ese intervalo no existen
  tras restaurar.

### 3.14 Otras reglas
- Las reservas expiran 15 min después de la hora de llegada si nadie las usa (el espacio se libera).
- El usuario puede **cancelar** una reserva activa desde la pantalla de confirmación o desde “Mis reservas” en el
  inicio (con confirmación en dos pasos). La cancelación también la decide el nodo dueño: libera el espacio al instante
  y el cambio llega a todos los usuarios en tiempo real. Si el estacionamiento está sin conexión, la cancelación se
  rechaza con un aviso para reintentar más tarde.
- “Recomendado” = estacionamiento en línea con mejor relación espacios libres / distancia.

## 4. Cómo ejecutar

Requisito: **Node.js 20 o superior**. No hay dependencias que instalar.

```bash
npm start
```

- Aplicación: <http://localhost:3000>
- Panel de simulación: <http://localhost:3000/admin>

### Con Docker (cada nodo en su propio contenedor)

```bash
docker compose up --build
```

Para simular la **caída real** de un estacionamiento:

```bash
docker compose stop node-hm
```

```bash
docker compose start node-hm
```

### Ejecutar cada proceso por separado (por ejemplo, en máquinas distintas)

```bash
npm run gateway
```

```bash
LOT_ID=UC GATEWAY_URL=http://IP_DEL_GATEWAY:3000 SELF_URL=http://IP_DE_ESTE_NODO:4001 node src/node/server.js
```

En el gateway, indicar dónde está cada nodo con `NODE_URLS=UC=http://IP:4001,CC=http://IP:4002,HM=http://IP:4003`.
Para autenticar nodos y gateway, dar el mismo `NODE_KEYS_SECRET` al gateway y la clave derivada `NODE_KEY` a cada nodo
(o, en desarrollo, también `NODE_KEYS_SECRET` al nodo).

### Pruebas automáticas

```bash
npm test
```

Verifica: registro de nodos, reserva, idempotencia, conflicto (409), 20 reservas concurrentes → 1 ganadora,
cancelación, nodo offline → 503 sin afectar a los demás, reconexión y reconciliación, circuit breaker (apertura y
cierre tras la petición de prueba), modo intermitente sin reservas duplicadas, límite de reservas por usuario,
límite de conexiones SSE, limitación de tasa y la autenticación (heartbeats sin firma, suplantación de otro
estacionamiento, reserva directa al nodo y panel sin token).

### Reiniciar los datos

```bash
npm run reset
```

## 5. Guion sugerido para la demostración

1. Abrir la app y el panel `/admin` lado a lado. Mostrar cómo los espacios cambian en vivo (sensores simulados).
2. **Concurrencia:** en el panel, “Simular 2 usuarios reservando el mismo espacio” → uno obtiene `201`, el otro `409`.
3. **Fallo intermitente:** poner *Centro Comercial* en “Intermitente”. En la app aparece “Posiblemente
   desactualizada”; en el registro se ven reintentos, snapshots fuera de orden descartados y reintentos idempotentes.
4. **Caída total:** poner *Hospital* en “Sin conexión”. Tras ~15 s: “Sin datos recientes · Reserva no disponible”.
   Los otros estacionamientos siguen funcionando (fallo **parcial**).
5. **Recuperación:** volver a “En línea” → reconciliación automática con los cambios ocurridos durante la desconexión.
6. Detener un proceso (Ctrl+C del nodo o `docker compose stop`) y reiniciarlo: recupera su estado desde disco.

## 6. API

| Método | Ruta | Descripción |
|---|---|---|
| GET | `/api/lots` | Lista integrada con estado, libres, distancia y frescura |
| GET | `/api/lots/:id` | Detalle con espacios (lectura directa al nodo, con respaldo en caché) |
| POST | `/api/lots/:id/reservations` | `{ spaceId, arrivalTime, userId, idempotencyKey }` → 201 / 200 (reintento) / 409 / 503 / 504 |
| GET / DELETE | `/api/lots/:id/reservations/:code` | Consultar / cancelar reserva (cancelar es idempotente) |
| POST | `/api/lots/:id/reservations/:code/checkin` | Registrar la llegada (idempotente) |
| POST | `/api/admin/nodes/:id/intruder` | Simular un vehículo sin reserva en un espacio reservado |
| GET | `/api/cluster` | Réplica que responde, réplica líder y término |
| GET | `/api/slo` | Informe de SLO del clúster (lo calcula la réplica líder) |
| GET | `/api/events` | Server-Sent Events (`lots`, `lot`, `log`, `reassigned`) |
| POST | `/api/admin/nodes/:id/network` | `{ mode: online \| intermittent \| offline }` |
| POST | `/api/admin/nodes/:id/conflict-demo` | Dos reservas simultáneas al mismo espacio |
| POST | `/internal/sync` | Heartbeat de un nodo (uso interno) |

## 7. Limitaciones y trabajo futuro

- **Sensores simulados**: no hay integración con hardware real (supuesto del proyecto).
- **Un solo gateway** por defecto. Los nodos ya admiten varios (`GATEWAY_URLS=http://gw1:3000,http://gw2:3000`):
  cada gateway reconstruye su caché a partir de los heartbeats en segundos, por lo que se pueden poner varios detrás de
  un balanceador para eliminar el punto único de fallo.
- Un nodo no se replica: si su máquina se pierde de forma permanente se pierden sus datos (se podría replicar con un
  esquema líder-seguidor o consenso tipo Raft).
- Sin autenticación de usuarios finales (se propone OpenID Connect con el proveedor institucional).
- Sin mTLS: la autenticación entre servicios es por HMAC sobre HTTP; el cifrado en tránsito queda para una malla de
  servicios (Linkerd o Istio) o TLS en el Ingress.
- La ubicación del usuario es fija (“Av. Universidad”) y las distancias están configuradas.

## 8. Estructura

```
config/lots.json        Definición de estacionamientos (pasillos, puertos, distancia, ocupación)
src/shared/util.js      Utilidades HTTP, timeouts y escritura atómica
src/node/server.js      Nodo de estacionamiento
src/gateway/server.js   Gateway / agregador
scripts/start-all.js    Lanza gateway + 3 nodos en procesos separados
scripts/test-e2e.js     Pruebas de extremo a extremo
public/                 Frontend (index.html, app.js, styles.css, admin.html)
Dockerfile, docker-compose.yml
```
