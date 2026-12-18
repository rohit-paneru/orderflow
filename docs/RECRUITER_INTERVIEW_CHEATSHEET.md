# Recruiter & Technical Interview Cheat Sheet

Use this sheet to pitch the project in 60 seconds and answer common Cloud / DevOps / SRE follow-up questions concisely.

---

## 1. Resume Bullet Points (Copy-Paste Ready)

- **Zero-Downtime GitOps CI/CD Platform** *(Terraform, Docker, Kubernetes, GitHub Actions, ArgoCD, Trivy, Prometheus, Grafana)*
  - Provisioned a multi-AZ AWS VPC and EKS Kubernetes cluster using modular **Terraform** with remote S3/DynamoDB state locking, bootstrapping **ArgoCD** and **kube-prometheus-stack** declaratively.
  - Engineered a **GitHub Actions + Trivy** CI pipeline with multi-stage non-root Docker builds, automated unit/integration tests, CycloneDX SBOM generation, and security gates blocking `CRITICAL`/`HIGH` CVEs prior to GHCR push.
  - Implemented pull-based GitOps CD with **ArgoCD** (`selfHeal`, `prune`) and **Kustomize** overlays (`dev`/`prod`), enforcing zero-downtime rolling updates (`maxUnavailable: 0`, `PodDisruptionBudget`, `preStop` connection draining) verified at **0% failed requests** under `k6` load testing.
  - Built full **RED + Saturation observability** using custom **Prometheus** cumulative histograms, **Grafana** dashboards, and **Alertmanager** Slack/email routing for >1% 5xx error rates, CPU saturation, p95 latency, and multi-burn-rate SLO breaches.

---

## 2. The 60-Second Elevator Pitch (For Recruiters & Hiring Managers)

> *"I built an end-to-end production GitOps platform around a resilient Node.js order microservice. Every `git push` triggers GitHub Actions to run tests, build a minimal non-root multi-stage Docker image, scan it with Trivy—blocking the push if any High or Critical CVEs exist—and generate an SBOM. Instead of giving CI cluster-admin access to run `kubectl apply`, CI bumps the immutable SHA tag in a Kustomize overlay, and ArgoCD pulls that change into Kubernetes with zero-downtime rolling updates (`maxUnavailable: 0`, readiness probes, `preStop` socket draining, and a PodDisruptionBudget). Infrastructure is defined in modular Terraform, and Prometheus, Grafana, and Alertmanager monitor request rate, errors, p95 latency, CPU, and circuit-breaker state—firing grouped Slack and email alerts whenever 5xx errors cross 1% or burn error budget."*

---

## 3. Top 10 Product-Company Interview Questions & Strong Answers

### Q1: Why use ArgoCD (pull-based) instead of `kubectl apply` inside GitHub Actions (push-based)?
**Answer:** Two reasons: **security** and **drift prevention**. With push-based CI, your CI runner needs long-lived `cluster-admin` credentials to Kubernetes. With ArgoCD, the cluster pulls outbound from Git—CI only has permission to update a Git manifest. Plus, ArgoCD continuously reconciles live state against Git (`selfHeal: true`), so if someone makes a manual change in the cluster, ArgoCD reverts it automatically.

### Q2: How did you actually guarantee *zero downtime* during deployments?
**Answer:** A rolling update alone drops requests if you don't handle the Kubernetes endpoint propagation race. In my `Deployment`, I set `maxUnavailable: 0` and `maxSurge: 1` so new pods must pass `/readyz` before old pods terminate. On `SIGTERM`, I added a `preStop: sleep 5` hook while Node.js immediately flips `/readyz` to `503`, sends `Connection: close`, and drains in-flight requests (`server.close()`). That gives `kube-proxy`/Ingress time to remove the Pod IP from iptables/EndpointSlices before the socket closes.

### Q3: Why do you run Trivy *before* pushing the image to GHCR?
**Answer:** In `.github/workflows/ci.yml`, I build with `load: true, push: false`, run Trivy with `exit-code: '1'` on `CRITICAL,HIGH`, upload SARIF + CycloneDX SBOM, and only push to GHCR if Trivy passes. That prevents vulnerable images from ever landing in the registry where someone could accidentally pull them.

### Q4: How does your Prometheus >1% error rate alert avoid false alarms when traffic is near zero?
**Answer:** In `observability/prometheus/alert-rules.yml`, `HighHttpErrorRate` pairs the ratio check (`5xx / total > 0.01`) with a minimum traffic floor (`sum(rate(http_requests_total[5m])) > 0.1`) and `for: 2m`. Without that, a single failed health-check or typo at 2 AM with 1 total request would show a 100% error rate and wake someone up unnecessarily.

### Q5: Why does your app implement a Token Bucket instead of a Fixed Window Counter for rate limiting?
**Answer:** Fixed window counters suffer from boundary bursts (allowing 2x the limit across the edge of minute 1 and minute 2). My `TokenBucketRateLimiter` uses lazy continuous refill with a monotonic clock (`performance.now()`, immune to NTP clock jumps) and an $O(1)$ bounded LRU `Map` so spoofed client IPs can't OOM the pod.

### Q6: Why combine a Circuit Breaker with Exponential Backoff + Full Jitter?
**Answer:** Retrying immediately at fixed intervals creates a **thundering herd** that keeps a struggling downstream service down. Full Jitter spreads retries randomly over $[0, \min(T_{\max}, T_{\text{base}} \cdot 2^k)]$. If failures still exceed the threshold, the Circuit Breaker (`CLOSED -> OPEN -> HALF_OPEN`) fails fast with `503` without touching the network, and `retryWithBackoff` explicitly stops retrying when `CircuitBreakerOpenError` is thrown.

### Q7: Why can't you average `p95` latencies across 3 pods in PromQL?
**Answer:** Percentiles are non-additive. The average of three p95 numbers is mathematically invalid. That's why `app/src/metrics.js` exposes cumulative `_bucket{le=...}` counters, and PromQL runs `histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket[5m])))`—summing the raw bucket rates across all pods first, then linearly interpolating the 95th percentile.

### Q8: How do Terraform and ArgoCD avoid stepping on each other's toes?
**Answer:** Clear boundary of ownership: **Terraform** owns cloud infrastructure (VPC, subnets, EKS cluster, IAM/IRSA) and bootstraps the platform layer (`argocd` and `kube-prometheus-stack` via Helm). **ArgoCD** owns all application-namespace Kubernetes workloads (`Deployment`, `Service`, `HPA`, `PDB`, `NetworkPolicy`, `ServiceMonitor`). Neither tool manages the other's resources.

### Q9: What happens if `terraform apply` runs concurrently from two CI jobs?
**Answer:** In `infra/terraform/backend.tf`, remote state is configured for S3 with a DynamoDB lock table. DynamoDB uses a conditional write to acquire a state lock before `plan`/`apply`, so the second job fails fast instead of corrupting `terraform.tfstate`.

### Q10: How would you run this cheaply for a portfolio demo without a \$100+/mo EKS bill?
**Answer:** All Kubernetes, ArgoCD, Prometheus, Grafana, and GitHub Actions pieces work identically on a lightweight **k3s** single-node VM (or local `kind` cluster), while the modular Terraform EKS stack stays validated in CI (`terraform validate` / `tflint`) and can be provisioned on-demand and torn down immediately via `terraform destroy` after recording demos/screenshots.
