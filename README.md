# OrderFlow — Zero-Downtime GitOps CI/CD & Full Observability Platform

A production-architected Cloud, DevOps & SRE project demonstrating **Infrastructure as Code (Terraform)**, **Shift-Left Container Security (Docker + Trivy + SBOM)**, **Pull-Based GitOps (GitHub Actions + ArgoCD + Kustomize)**, **Zero-Downtime Kubernetes Deployments**, and **Full RED/SLO Observability (Prometheus + Alertmanager + Grafana)**.

---

## Architecture

```mermaid
flowchart LR
    Dev["git push (app/**)"] --> CI["GitHub Actions CI"]
    CI --> Tests["Unit & Integration Tests (node --test)"]
    Tests --> Build["Multi-stage Docker Build (non-root UID 10001)"]
    Build --> Trivy["Trivy Scan (Fail on CRITICAL/HIGH) + CycloneDX SBOM"]
    Trivy --> GHCR["Push Immutable sha-<commit> Image to GHCR"]
    Trivy --> GitBump["Update Kustomize Overlay Image Tag"]
    GitBump --> Argo["ArgoCD Pull Reconciliation (selfHeal + prune)"]
    Argo --> K8s["Kubernetes (EKS / k3s): Zero-Downtime RollingUpdate"]
    K8s --> Prom["Prometheus (ServiceMonitor /metrics)"]
    Prom --> AM["Alertmanager (>1% 5xx, CPU >85%, p95 >250ms)"]
    AM --> Alerts["Slack #sre-incidents + Email"]
    Prom --> Grafana["Grafana RED & Resilience Dashboard"]
```

---

## Key Engineering Highlights

- **Resilient Microservice (`app/`)**:
  - Zero-dependency Node.js 20 HTTP service with `GET /healthz`, `GET /readyz`, `GET /metrics`, `GET/POST /api/orders`, and gated chaos injection (`POST /api/chaos`).
  - **Token Bucket Rate Limiter** (`app/src/rateLimiter.js`) using monotonic clocks (`performance.now()`) and $O(1)$ bounded LRU eviction.
  - **Circuit Breaker + Exponential Backoff with Full Jitter** (`app/src/circuitBreaker.js`) protecting downstream payment authorization.
  - **Graceful Shutdown State Machine** (`app/src/server.js`) flipping `/readyz` to `503` on `SIGTERM` and draining in-flight connections.
- **Hardened CI/CD & Supply-Chain Security (`.github/workflows/`)**:
  - Multi-stage Alpine Dockerfile running as non-root `10001:10001`.
  - Trivy scans built images *before* registry push, uploads SARIF to GitHub Security, and emits CycloneDX SBOMs.
  - Separate `infra-validate.yml` workflow validating `terraform fmt/validate` and `kustomize build` + `kubeconform` on PRs.
- **Modular Infrastructure & GitOps (`infra/terraform/`, `gitops/`)**:
  - Modular VPC + EKS Terraform configuration with S3/DynamoDB remote state locking pattern and Helm bootstrapping for ArgoCD and `kube-prometheus-stack`.
  - Kustomize `base` + `dev`/`prod` overlays with `maxUnavailable: 0`, `PodDisruptionBudget`, `HorizontalPodAutoscaler`, `NetworkPolicy`, `preStop` connection draining, and read-only root filesystem.
- **Observability & Load Verification (`observability/`, `loadtest/`)**:
  - Prometheus rules for `>1%` 5xx error rate, multi-window multi-burn-rate SLO alerts, CPU saturation, p95 latency, Circuit Breaker OPEN, and CrashLoopBackOff.
  - Alertmanager grouping, inhibition rules, and Slack + Email routing.
  - Importable Grafana dashboard JSON and `k6` zero-downtime verification script.

---

## Deep-Dive Documentation (Product-Company Level)

- **[Architecture & Algorithms Handbook](docs/ARCHITECTURE_AND_ALGORITHMS_HANDBOOK.md)** — Detailed mathematical & internals explanations of every algorithm across the app, Terraform DAG, Docker OverlayFS, Trivy, Kubernetes scheduler/HPA/kube-proxy, ArgoCD 3-way diff, PromQL `histogram_quantile()`, TSDB Gorilla compression, and incident runbooks.
- **[Recruiter & Interview Cheat Sheet](docs/RECRUITER_INTERVIEW_CHEATSHEET.md)** — Resume bullets, 60-second pitch, and answers to top DevOps/SRE interview questions.

---

## Quick Start (Local Verification)

### 1. Run Unit & Integration Tests
```bash
cd app
npm test
```

### 2. Run the Microservice Locally (with Chaos Endpoint Enabled)
```bash
cd app
ENABLE_CHAOS=true node src/server.js
```
Probe endpoints:
- `GET http://localhost:8080/healthz`
- `GET http://localhost:8080/readyz`
- `GET http://localhost:8080/metrics`
- `POST http://localhost:8080/api/orders` with `{"item":"k8s-pack","quantity":2,"unitPriceUsd":25}`
- Trigger simulated 5xx errors for alert testing:
  `POST http://localhost:8080/api/chaos` with `{"errorRate":0.15,"latencyMs":50}`

### 3. Run Zero-Downtime Load Test (requires `k6`)
```bash
k6 run -e BASE_URL=http://localhost:8080 loadtest/zero-downtime-k6.js
```
