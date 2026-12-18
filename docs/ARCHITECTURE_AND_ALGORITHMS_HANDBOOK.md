# OrderFlow Platform — Engineering, Architecture & Algorithms Handbook

> **Purpose:** This handbook explains every layer of the **OrderFlow Zero-Downtime GitOps CI/CD & Observability Platform** at the depth expected inside product-based engineering organizations (FAANG / tier-1 SaaS / fintech SRE teams). It maps theory and underlying algorithms directly to the files in this repository so you can confidently defend every design decision to recruiters, hiring managers, and staff engineers.

---

## Table of Contents
1. [System Architecture Overview](#1-system-architecture-overview)
2. [Application-Layer Reliability Algorithms](#2-application-layer-reliability-algorithms)
   - [2.1 Token Bucket Rate Limiter (Monotonic Clock + O(1) LRU)](#21-token-bucket-rate-limiter-monotonic-clock--o1-lru)
   - [2.2 Circuit Breaker Finite State Machine](#22-circuit-breaker-finite-state-machine)
   - [2.3 Exponential Backoff with Full Jitter](#23-exponential-backoff-with-full-jitter)
   - [2.4 Cumulative Latency Histogram](#24-cumulative-latency-histogram)
   - [2.5 Zero-Downtime Graceful Shutdown & Connection Draining](#25-zero-downtime-graceful-shutdown--connection-draining)
3. [Infrastructure & CI/CD Security Algorithms](#3-infrastructure--cicd-security-algorithms)
   - [3.1 Terraform Dependency Graph (DAG) & State Locking](#31-terraform-dependency-graph-dag--state-locking)
   - [3.2 Docker OverlayFS & Multi-Stage Layer Caching](#32-docker-overlayfs--multi-stage-layer-caching)
   - [3.3 Trivy Vulnerability Scanning & Supply-Chain Gate](#33-trivy-vulnerability-scanning--supply-chain-gate)
   - [3.4 Pull-Based GitOps vs. Push-Based CI/CD](#34-pull-based-gitops-vs-push-based-cicd)
4. [Kubernetes Control Plane & Scheduling Internals](#4-kubernetes-control-plane--scheduling-internals)
   - [4.1 kube-scheduler: Filtering & Scoring](#41-kube-scheduler-filtering--scoring)
   - [4.2 RollingUpdate Controller Math & PodDisruptionBudget](#42-rollingupdate-controller-math--poddisruptionbudget)
   - [4.3 Horizontal Pod Autoscaler (HPA) Control Loop](#43-horizontal-pod-autoscaler-hpa-control-loop)
   - [4.4 kube-proxy & the Async Endpoint Propagation Race](#44-kube-proxy--the-async-endpoint-propagation-race)
5. [ArgoCD Reconciliation Loop](#5-argocd-reconciliation-loop)
6. [Observability, TSDB & Alerting Math](#6-observability-tsdb--alerting-math)
   - [6.1 Prometheus Pull Model & TSDB Compression](#61-prometheus-pull-model--tsdb-compression)
   - [6.2 PromQL `rate()` and `histogram_quantile()` Interpolation](#62-promql-rate-and-histogram_quantile-interpolation)
   - [6.3 Multi-Window, Multi-Burn-Rate SLO Alerting](#63-multi-window-multi-burn-rate-slo-alerting)
   - [6.4 Alertmanager Grouping, Inhibition & Deduplication](#64-alertmanager-grouping-inhibition--deduplication)
7. [Incident Runbooks](#7-incident-runbooks)

---

## 1. System Architecture Overview

The platform separates **Infrastructure Provisioning** (Terraform), **Continuous Integration & Security Gating** (GitHub Actions + Trivy), **Continuous Delivery** (ArgoCD + Kustomize), and **Observability & Alerting** (Prometheus + Alertmanager + Grafana).

```mermaid
flowchart LR
    Dev["Developer git push"] --> GHA["GitHub Actions CI"]
    GHA -->|"1. Unit & Integration Tests"| Test["node --test"]
    Test -->|"2. Multi-stage Build"| Docker["Docker Image (sha-tag)"]
    Docker -->|"3. Trivy Gate (HIGH/CRITICAL)"| Trivy["Trivy + CycloneDX SBOM"]
    Trivy -->|"4. Push Immutable Image"| GHCR["GHCR Registry"]
    Trivy -->|"5. Update Kustomize Tag"| GitRepo["GitOps Overlay (dev/prod)"]
    GitRepo -->|"6. Pull & 3-Way Diff"| Argo["ArgoCD Controller"]
    Argo -->|"7. RollingUpdate maxUnavailable=0"| K8s["Kubernetes Cluster (EKS / k3s)"]
    K8s -->|"8. Scrape /metrics (15s)"| Prom["Prometheus TSDB"]
    Prom -->|"9. PromQL Rules (>1% 5xx / CPU)"| AM["Alertmanager"]
    AM -->|"10. Group + Inhibit"| Slack["Slack / Email Oncall"]
    Prom --> Graf["Grafana RED Dashboard"]
```

### Why This Architecture Mirrors Product Companies
- **Immutable Artifacts:** Images are tagged with `sha-<12-char-git-sha>`, never deployed via mutable `:latest` tags. Every running pod maps 1:1 to an exact commit and SBOM.
- **No Cluster Admin Credentials in CI:** GitHub Actions never holds a `kubeconfig` or runs `kubectl apply`. CI only has write access to update a Git manifest; ArgoCD inside the cluster pulls changes.
- **Infrastructure vs. Workload Separation:** Terraform provisions the VPC, EKS control plane, node groups, and platform add-ons (`argocd`, `kube-prometheus-stack`). Application deployments are managed declaratively by ArgoCD.

---

## 2. Application-Layer Reliability Algorithms

### 2.1 Token Bucket Rate Limiter (Monotonic Clock + O(1) LRU)
**Source:** `app/src/rateLimiter.js`

#### How It Works
Each client IP is assigned a conceptual bucket holding at most $C$ (`capacity`) tokens, refilling continuously at rate $r$ (`refillRatePerSec`) tokens/second:
1. **Lazy Continuous Refill (No Background Timers):** Instead of running a `setInterval` loop over thousands of clients every second, we store `(tokens, lastRefillMs)` per key and compute newly accrued tokens *only when a request arrives*:
   $$\text{tokens}_{\text{new}} = \min\left(C,\; \text{tokens}_{\text{old}} + \frac{\max(0,\; t_{\text{now}} - t_{\text{last}})}{1000} \cdot r\right)$$
2. **Monotonic Clock (`performance.now()`):** Wall-clock time (`Date.now()`) can jump backward or forward during NTP synchronization or VM clock skew. Using a monotonic clock guarantees `t_now - t_last >= 0` at all times.
3. **Allow / Reject & `Retry-After`:**
   - If $\text{tokens}_{\text{new}} \ge \text{cost}$, subtract $\text{cost}$ and return `200/201` with `X-RateLimit-Remaining`.
   - Otherwise reject with HTTP `429 Too Many Requests` and compute exact wait time:
     $$\text{retryAfterSec} = \left\lceil \frac{\text{cost} - \text{tokens}_{\text{new}}}{r} \right\rceil$$
4. **Bounded O(1) LRU Eviction:** JavaScript's `Map` maintains insertion order. Whenever a key is accessed, we `delete(key)` and re-`set(key, bucket)` to move it to the tail. When `buckets.size >= maxKeys`, `buckets.keys().next().value` yields the least-recently-used key in $O(1)$ time, preventing an attacker sending spoofed `X-Forwarded-For` headers from exhausting pod memory (OOMKill).

- **Time Complexity:** $O(1)$ per request.
- **Space Complexity:** $O(\min(N, \text{maxKeys}))$.

---

### 2.2 Circuit Breaker Finite State Machine
**Source:** `app/src/circuitBreaker.js`

#### Problem Solved
When a downstream dependency (e.g., `payment-gateway`) degrades or hangs, retrying blindly holds open sockets, exhausts worker pools, and cascades the outage upstream. A Circuit Breaker fails fast when a dependency is known to be unhealthy.

#### State Transitions
```mermaid
stateDiagram-v2
    [*] --> CLOSED
    CLOSED --> OPEN : "consecutiveFailures >= failureThreshold"
    OPEN --> HALF_OPEN : "now - openedAt >= resetTimeoutMs"
    HALF_OPEN --> CLOSED : "halfOpenSuccesses >= halfOpenSuccessThreshold"
    HALF_OPEN --> OPEN : "Any probe failure"
```

1. **`CLOSED` (Normal):** Requests pass through. Any success resets `consecutiveFailures = 0`. Reaching `failureThreshold` (default: 5) trips the circuit to `OPEN`.
2. **`OPEN` (Fail-Fast):** Requests immediately throw `CircuitBreakerOpenError` (`HTTP 503`) in $O(1)$ without touching the downstream socket, giving the failing dependency breathing room to recover.
3. **`HALF_OPEN` (Serialized Probing):** Once `resetTimeoutMs` elapses, one probe request at a time (`halfOpenInFlight` mutex flag) is permitted. Concurrent requests during probing still fail fast so a traffic spike doesn't stampede a barely-recovered service. Two consecutive successes close the circuit; a single failure immediately re-opens it.

- **Observability:** Transitions emit structured warn logs and update Prometheus Gauge `circuit_breaker_state` (`0=CLOSED, 1=HALF_OPEN, 2=OPEN`) and Counter `circuit_breaker_transitions_total`.

---

### 2.3 Exponential Backoff with Full Jitter
**Source:** `app/src/circuitBreaker.js` (`retryWithBackoff`)

#### Why Naive Retries Fail
If 1,000 pods experience a transient downstream hiccup and all retry at fixed intervals (`100ms`, `200ms`, `400ms`), they synchronize into repeated **thundering herd** spikes that keep the downstream pinned at 100% CPU.

#### Full Jitter Formula (AWS Architecture Best Practice)
For retry attempt $k \in \{0, 1, \dots\}$:
$$\text{cap}_k = \min(\text{maxDelayMs},\; \text{baseDelayMs} \cdot 2^k)$$
$$\text{sleep}_k = \text{UniformRandom}(0,\; \text{cap}_k)$$

- **Full Jitter** spreads retries uniformly across $[0, \text{cap}_k]$, reducing total downstream work and tail recovery time compared to Equal Jitter or deterministic backoff.
- **Smart Retry Guard (`shouldRetry`):** Never retries `CircuitBreakerOpenError` — if the breaker is `OPEN`, retrying would defeat fail-fast protection.

---

### 2.4 Cumulative Latency Histogram
**Source:** `app/src/metrics.js` (`Histogram`)

Prometheus histograms track request duration across predefined upper bounds (`le` = "less than or equal"):
`[0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, +Inf]` seconds.

- Every observation increments **all** buckets where $\text{value} \le \text{le}$, plus `_sum` and `_count`.
- **Why cumulative?** Because counters are monotonic and additive across multiple Kubernetes pods. You cannot average pre-computed percentiles (`p95` of Pod A + `p95` of Pod B) mathematically—you **must** sum cumulative bucket counters across all pods first, then compute the quantile!

---

### 2.5 Zero-Downtime Graceful Shutdown & Connection Draining
**Source:** `app/src/server.js` + `gitops/k8s/base/deployment.yaml`

When Kubernetes deletes or replaces a pod, `SIGTERM` and EndpointSlice removal happen **asynchronously in parallel**. If an application exits immediately on `SIGTERM`, in-flight requests fail and new traffic routed before kube-proxy updates its iptables rules gets `ECONNREFUSED`.

#### Exact Sequence Implemented Here
1. Kubernetes sends `SIGTERM` **and** runs `lifecycle.preStop` (`sleep 5`) before `SIGTERM` reaches Node.js (or while readiness stops passing).
2. On `SIGTERM`, `shutdown()` immediately transitions `state.lifecycle = 'DRAINING'`:
   - `GET /readyz` immediately starts returning `503 Service Unavailable`.
   - New HTTP responses include `Connection: close` so keep-alive clients/proxies open fresh connections to healthy pods instead of reusing a draining socket.
3. `server.close()` stops accepting new TCP connections while keeping active sockets alive.
4. The server awaits `inFlight === 0` (bounded by `DRAIN_TIMEOUT_MS = 15000 < terminationGracePeriodSeconds: 30`), then exits cleanly with code `0`.

---

## 3. Infrastructure & CI/CD Security Algorithms

### 3.1 Terraform Dependency Graph (DAG) & State Locking
**Source:** `infra/terraform/`

1. **Directed Acyclic Graph (DAG):** Terraform parses HCL blocks and builds a dependency graph where nodes are resources/modules/providers and directed edges represent implicit references (e.g., `aws_eks_node_group` depends on `aws_eks_cluster` and `aws_subnet.private`) or explicit `depends_on`.
2. **Topological Sort & Parallel Walk:** Terraform walks the DAG in topological order, executing independent branches concurrently (default parallelism = 10), and reverses the DAG during `terraform destroy`.
3. **Distributed State Locking (S3 + DynamoDB):** Before modifying `terraform.tfstate`, Terraform performs a conditional write (`attribute_not_exists(LockID)`) into DynamoDB. This atomic CAS (Compare-And-Swap) prevents two engineers or CI jobs from corrupting infrastructure state concurrently.
4. **3-Way Refresh & Drift Detection:** `terraform plan` compares `(1) HCL Config` vs `(2) State File` vs `(3) Live Cloud API` to detect manual console drift.

---

### 3.2 Docker OverlayFS & Multi-Stage Layer Caching
**Source:** `app/Dockerfile`

1. **Union Filesystem (OverlayFS):** Each Dockerfile instruction (`FROM`, `COPY`, `RUN`) creates an immutable read-only layer identified by a **SHA-256 content-addressable digest** of its filesystem diff and parent chain. At container startup, OverlayFS merges all read-only `lowerdir` layers beneath one thin writable `upperdir` using **Copy-on-Write (CoW)**.
2. **Layer Cache Ordering:** Infrequently changing instructions (`COPY package.json`) precede frequently changing source (`COPY src ./src`), maximizing CI cache hits.
3. **Multi-Stage Security Hardening:**
   - Stage 1 (`builder`) runs `node --test`.
   - Stage 2 (`runtime`) copies only `package.json` and `src/`—no test files, build tools, or extra layers—and drops privileges to `USER 10001:10001`. Coupled with `readOnlyRootFilesystem: true` and `capabilities: drop: ["ALL"]` in Kubernetes, an attacker exploiting an RCE vulnerability cannot write binaries or escalate to root.

---

### 3.3 Trivy Vulnerability Scanning & Supply-Chain Gate
**Source:** `.github/workflows/ci.yml`

1. **Artifact Extraction:** Trivy inspects the built OCI tarball layer-by-layer without running the container, parsing OS package databases (`/lib/apk/db/installed` in Alpine) and language manifests (`package-lock.json` / `package.json`).
2. **Vulnerability Matching:** Package `(name, version)` pairs are matched against Trivy's vulnerability database (aggregated from Alpine SecDB, NVD, GitHub Advisory Database) using semantic/APK version range comparisons.
3. **CVSS Scoring & Policy Gate:**
   - Notice the pipeline uses `load: true, push: false` **before** pushing to GHCR.
   - `severity: CRITICAL,HIGH`, `ignore-unfixed: true`, `exit-code: '1'` guarantees **vulnerable images never enter the container registry**.
   - Simultaneously outputs a **SARIF** report (for GitHub Security tab) and a **CycloneDX SBOM** (Software Bill of Materials) for audit compliance.

---

### 3.4 Pull-Based GitOps vs. Push-Based CI/CD

| Dimension | Legacy Push CI/CD (`kubectl apply` in CI) | Pull-Based GitOps (ArgoCD) |
| :--- | :--- | :--- |
| **Credential Blast Radius** | CI runner holds cluster-admin kubeconfig | CI only pushes a Git commit; cluster pulls outbound |
| **Drift Remediation** | None until next pipeline run | Continuous reconciliation (`selfHeal: true`) reverts manual `kubectl edit` |
| **Audit Trail** | Scattered across CI logs | Every prod state change is a signed/reviewed Git commit |
| **Rollback** | Re-run old CI job (slow, fragile) | `git revert` or ArgoCD instant sync to prior SHA |

---

## 4. Kubernetes Control Plane & Scheduling Internals

### 4.1 kube-scheduler: Filtering & Scoring
When a Deployment creates a new Pod with `nodeName == ""`, `kube-scheduler` runs a two-phase pipeline:
1. **Filtering (Predicates — Hard Constraints):** Eliminates infeasible nodes in parallel:
   - `NodeResourcesFit`: Does the node have free CPU/memory $\ge$ Pod's `requests` (`100m` CPU, `128Mi` RAM)?
   - `TaintToleration`: Does the Pod tolerate node taints?
   - `NodePorts`: Are required hostPorts free?
2. **Scoring (Priorities — Soft Ranking, 0–100):** Ranks surviving nodes and picks the highest weighted score:
   - `PodTopologySpread` (configured in `deployment.yaml` via `topology.kubernetes.io/zone`, `maxSkew: 1`) spreads replicas evenly across Availability Zones.
   - `LeastAllocated` / `BalancedAllocation` balances CPU and memory utilization across nodes.
   - `ImageLocality` prefers nodes that already have the container image cached locally.

---

### 4.2 RollingUpdate Controller Math & PodDisruptionBudget
**Source:** `gitops/k8s/base/deployment.yaml` & `pdb.yaml`

With `replicas: 3`, `maxUnavailable: 0`, and `maxSurge: 1`:
- **Minimum ready pods allowed:** $3 - 0 = 3$
- **Maximum total pods allowed during rollout:** $3 + 1 = 4$

#### Step-by-Step Rollout State Machine
1. New ReplicaSet (v2) scales `0 -> 1` (total = 4: 3 old, 1 new).
2. Kubernetes waits until the new v2 pod passes `startupProbe` and `readinessProbe` (`/readyz` == `200`).
3. Only *after* v2 is `Ready` does the old ReplicaSet (v1) terminate 1 pod (`3 -> 2` old, 1 new ready = 3 ready).
4. Repeats until 3/3 pods are v2 and old ReplicaSet is scaled to 0 (retained up to `revisionHistoryLimit: 5` for instant `kubectl rollout undo`).

Meanwhile, **PodDisruptionBudget (`minAvailable: 2` in prod)** protects against *voluntary disruptions* (e.g., EKS node drains or cluster autoscaler consolidation) by rejecting the Eviction API if fewer than 2 healthy pods would remain.

---

### 4.3 Horizontal Pod Autoscaler (HPA) Control Loop
**Source:** `gitops/k8s/base/hpa.yaml`

Every 15 seconds, the HPA controller queries Metrics Server and computes desired replicas:
$$\text{desiredReplicas} = \left\lceil \text{currentReplicas} \times \frac{\text{currentMetricValue}}{\text{desiredMetricValue}} \right\rceil$$

- Example: If 2 pods average `95%` CPU vs `target: 70%`: $\lceil 2 \times \frac{95}{70} \rceil = \lceil 2.71 \rceil = 3$ pods.
- Uses a **tolerance band** (default $\pm 10\%$, i.e., ratios between $0.9$ and $1.1$ are ignored) and a **5-minute scale-down stabilization window** to prevent rapid thrashing ("flapping") under noisy traffic.

---

### 4.4 kube-proxy & the Async Endpoint Propagation Race
When a Pod receives `SIGTERM`, two asynchronous paths race:
- Path A (Control Plane): `kubelet` notifies `kube-apiserver` $\to$ `EndpointSlice` controller removes Pod IP $\to$ `kube-proxy` on every node rewrites iptables/IPVS rules. (Takes ~1–3 seconds under load.)
- Path B (Pod): Process receives `SIGTERM` immediately.

If the process exits in 10ms, packets routed by nodes whose iptables haven't updated yet fail with `Connection Refused`. Our `preStop: sleep 5` + `/readyz -> 503` + Node `server.close()` drain guarantees Path A finishes **before** the listening socket closes.

---

## 5. ArgoCD Reconciliation Loop

**Source:** `gitops/argocd/application-prod.yaml`

1. **Repo Server:** Clones Git repo and renders `gitops/k8s/overlays/prod` via `kustomize build` into raw Kubernetes manifests (**Desired State**).
2. **Application Controller:** Watches live cluster resources via Kubernetes Informers (**Live State**) and runs a **3-way structural diff** (ignoring server-defaulted fields like `status` or `metadata.uid`).
3. **Sync Engine:**
   - `OutOfSync`: Live differs from Desired.
   - `automated.selfHeal: true`: If someone manually edits a Deployment in the cluster, ArgoCD immediately reverts it to match Git.
   - `automated.prune: true` + `PruneLast=true`: Deletes orphaned resources only *after* new healthy resources are synced.
   - `retry.backoff`: Exponential backoff (`10s * 2^attempt` up to `5m`) prevents hammering the API server during transient outages.

---

## 6. Observability, TSDB & Alerting Math

### 6.1 Prometheus Pull Model & TSDB Compression
- **Why Pull over Push?** Prometheus knows immediately if a target is unreachable (`up == 0`), avoids overloading a struggling app with push retries, and simplifies horizontal service discovery via `ServiceMonitor`.
- **TSDB Compression (Facebook Gorilla / XOR):** Prometheus stores immutable 2-hour blocks in memory/WAL and compacts them on disk:
  - **Timestamps:** Delta-of-delta encoding ($D_n = (t_n - t_{n-1}) - (t_{n-1} - t_{n-2})$). Because scrapes happen regularly every 15s, $D_n \approx 0$, compressing 64-bit timestamps down to **1 bit** per sample!
  - **Float Values:** XOR between consecutive 64-bit IEEE-754 floats; unchanged counters/gauges compress to 1 bit.

---

### 6.2 PromQL `rate()` and `histogram_quantile()` Interpolation

#### How `rate(counter[5m])` Works
1. Scans samples inside the 5-minute range vector.
2. **Counter Reset Detection:** If $v_i < v_{i-1}$ (because a pod restarted), Prometheus adds the previous value $v_{i-1}$ to compensate for the reset back to 0.
3. **Boundary Extrapolation:** Computes $\Delta v / \Delta t$ between the first and last sample in the window and extrapolates slightly to the window edges so sparse scrapes don't under-report rates.

#### How `histogram_quantile(0.95, ...)` Works
1. First, `sum by (le) (rate(http_request_duration_seconds_bucket[5m]))` aggregates per-second bucket rates across all pods.
2. Total rate $R_{\text{total}}$ is the `+Inf` bucket. Target rank is $q \cdot R_{\text{total}} = 0.95 \cdot R_{\text{total}}$.
3. Finds the bucket $[b_{\text{low}}, b_{\text{high}}]$ containing the target rank and performs **linear interpolation**:
   $$\hat{Q}(0.95) = b_{\text{low}} + (b_{\text{high}} - b_{\text{low}}) \cdot \frac{0.95 \cdot R_{\text{total}} - R_{\text{low}}}{R_{\text{high}} - R_{\text{low}}}$$
   *(This explains why choosing well-spaced bucket boundaries around your SLO target—e.g. `0.1`, `0.25`, `0.5`—matters for accurate p95 estimation!)*

---

### 6.3 Multi-Window, Multi-Burn-Rate SLO Alerting
**Source:** `observability/prometheus/alert-rules.yml`

In addition to the direct `> 1% 5xx error rate` alert (`HighHttpErrorRate`), the repo implements Google SRE's **Multi-Window, Multi-Burn-Rate** rule (`ErrorBudgetFastBurn`):
- Assume a **99.9% availability SLO** over 30 days $\implies$ **Error Budget** $= 0.1\% = 0.001$.
- A **burn rate of 14.4x** means you are burning $14.4 \times 0.001 = 1.44\%$ errors — exhausting 2% of your entire monthly error budget in **1 hour** (or 100% in ~50 hours).
- Requiring **both** a short window (`5m`) and a long window (`1h`) to exceed the threshold eliminates false-positive pages from brief 30-second blips *and* ensures alerts resolve quickly once an incident is mitigated.

---

### 6.4 Alertmanager Grouping, Inhibition & Deduplication
**Source:** `observability/alertmanager/alertmanager.yml`

1. **Grouping (`group_by: ['alertname', 'service', 'severity']`):** When 10 pods crash at once, Alertmanager waits `group_wait: 30s` and sends **one bundled Slack/email notification** instead of 10 noisy pages.
2. **Inhibition (`inhibit_rules`):** If `PodCrashLooping` (critical) is firing for `orderflow-service`, Alertmanager automatically suppresses downstream `warning` alerts (like `HighP95Latency`) for the same service, reducing alert fatigue during root-cause triage.
3. **Deduplication & High Availability:** Alertmanager instances gossip notification logs over a mesh so duplicate Prometheus HA replicas don't double-page oncall engineers.

---

## 7. Incident Runbooks

### Runbook A: `HighHttpErrorRate` (> 1% 5xx)
1. **Check Grafana Dashboard:** Identify whether 5xx spikes are `502` (downstream `payment-gateway`), `503` (`CircuitBreakerOpen` or draining pods), or `500` (application regression).
2. **Check Recent Deployments:** Run `argocd app history orderflow-prod` or `git log -n 5 gitops/k8s/overlays/prod`.
3. **Check Pod Logs:** Look for structured JSON entries with `"level":"error"` and trace via `requestId`.
4. **Mitigate:** If correlated with a deploy, revert the image tag commit in `gitops/k8s/overlays/prod/kustomization.yaml` (ArgoCD auto-syncs the rollback). If chaos was left enabled in dev, `POST /api/chaos` with `{"errorRate":0}`.

### Runbook B: `HighPodCpuUtilization` (> 85% of Limit)
1. **Check CFS Throttling & Traffic:** Check `Request Rate` panel and HPA status (`kubectl get hpa -n orderflow-prod`).
2. **Verify HPA Headroom:** Ensure HPA hasn't hit `maxReplicas: 6` or node group `max_size`.
3. **Check Rate Limiter:** Inspect `rate_limiter_decisions_total{decision="rejected"}` to see if an abusive client is driving CPU via burst traffic.

### Runbook C: `PodCrashLooping` / `ImagePullBackOff`
1. **Describe Pod:** `kubectl describe pod <pod> -n orderflow-prod` to read Events and `Last State: Terminated (Reason: OOMKilled | Error, Exit Code: 137 | 1)`.
2. **OOMKilled (Exit 137):** Memory exceeded `limits.memory` (`512Mi` in prod); inspect `nodejs_heap_used_bytes` trend in Grafana.
3. **Liveness Probe Failure:** Verify `/healthz` isn't blocked by synchronous event-loop work and `startupProbe` gives enough boot margin.
