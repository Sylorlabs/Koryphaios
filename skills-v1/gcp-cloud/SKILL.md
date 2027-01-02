---
name: gcp-cloud
description: Design and operate Google Cloud resources with explicit project, identity, network, quota, and recovery boundaries. Use when Google Cloud control-plane semantics affect the task; use cloud-security for posture assessment, terraform-iac for Terraform mechanics, and serverless-platforms for function runtimes.
---

# Google Cloud

Treat Google Cloud as a hierarchy of authority, billing, network, location, and failure boundaries. Resolve the organization/folder/project that owns each resource, the acting human/workload principal, effective network path, service location, quota, data ownership, audit destination, and recovery objective before changing resources.

## Provider workflow

1. **Resolve the resource hierarchy.** Identify organization, folders, projects, billing ownership, inherited organization policies, and the project that owns each service resource. Use separate projects when lifecycle, blast radius, trust, billing, or operational ownership differs; do not treat project names as proof of isolation.
2. **Separate workforce and workload identity.** Prefer short-lived credentials and service-account impersonation or Workload Identity Federation over service-account keys. Give each workload a deliberately scoped identity and trace both the principal permissions and who may impersonate or attach that service account. Verify effective access from the concrete role bindings, inherited policy, conditions, and impersonation/attachment chain rather than treating an intended role name or service-account identity as proof of permission.
3. **Trace effective networking.** Identify VPC ownership, Shared VPC host/service projects where present, subnets/regions, routes, firewall policy, load balancers, private service access/endpoints, DNS, NAT/egress, and service-specific ingress. Prove reachability and denied paths rather than inferring them from resource names.
4. **Choose managed-service topology by real semantics.** Resolve regional/zonal behavior, autoscaling, maintenance, failover, storage durability, client reconnection, quotas, and service-specific recovery. Exercise scaling, retry/reconnect, and failover behavior where the environment permits; otherwise label those behaviors unverified instead of inferring them from configuration. A managed service does not erase application retry, idempotency, or compatibility requirements.
5. **Keep encryption and secrets ownership explicit.** Record key/project/location ownership, IAM on keys/secrets, rotation/deletion implications, and which service identity actually needs access. Do not create long-lived credentials merely to simplify deployment.
6. **Build durable audit and operations evidence.** Use Cloud Audit Logs and Cloud Logging with deliberate organization/project routing, retention, and access boundaries. Centralize required audit data with aggregated sinks where appropriate, and preserve the identity chain for federation or impersonation-sensitive workflows.
7. **Design recovery from stated objectives.** Distinguish zonal high availability from regional disaster recovery. Check target-region quotas/capacity, networking, data copies/backups, KMS/secret availability, DNS/client behavior, restore/failover/failback, and measure observed recovery rather than treating replication configuration as proof.
8. **Change through reviewable evidence.** Preserve the exact project/region/resource target, intended diff, quota checks, deployment/operation records, and rollback or recovery path. Identify the material cost drivers for the chosen topology, such as compute/service capacity, region, storage, network egress, logging, backup, and retention, and validate them against current billing or pricing evidence when cost affects the decision. Reconcile manual console changes instead of blindly overwriting unknown drift.
9. **Preserve repository evidence contracts.** When a task supplies a simulator, fixed corpus, package lifecycle commands, or an artifact schema, treat those inputs as user owned unless the task explicitly authorizes changing them. Put the Google Cloud decision and observed evidence into the requested artifacts and test against the supplied contract. Do not rewrite the harness or fixed starting state to make the proposed design easier to verify.

## Evidence

Record organization/folder/project identity, acting principal/service account, effective IAM role/binding and impersonation evidence, representative allowed and denied permission results, network/key paths, service topology and quota state, observed or explicitly unverified scaling behavior, material cost-driver evidence tied to current pricing/billing inputs, audit/log-routing configuration, restore/failover evidence, and the reviewed change/rollback artifact. Re-fetch rolling Google Cloud documentation whenever the task depends on current defaults, product availability, quotas, pricing, or newly introduced behavior.

## Boundaries

- `cloud-security` owns privilege-escalation, unintended-public-access, threat, and control-effectiveness assessment; `gcp-cloud` owns making Google Cloud resource/control-plane configuration operationally correct.
- `infrastructure-security` owns guest OS, node/container runtime, kernel, and workload hardening; this skill owns Google Cloud IAM/VPC/service control-plane behavior.
- `terraform-iac` owns HCL/providers/backends/state/import/moved/lifecycle mechanics; this skill owns whether the resulting Google Cloud architecture is correct.
- `serverless-platforms` owns Cloud Run functions/function-handler retries, duplicates, concurrency, cold starts, and runtime behavior; this skill owns surrounding project/IAM/VPC/KMS/logging/quota semantics.
- `finops-cloud-cost` owns allocation, commitments, rightsizing programs, and realized-savings measurement; cost is only one provider-design constraint here.

## Worked example

Situation: a workload in project `app-prod` must call a storage bucket owned by `app-data`, with no long-lived keys.

- Identity pass: the workload runs as a scoped service account in `app-prod`; grant `app-data` storage roles to that service account only, and record who may impersonate it under workload identity federation. No service-account key is created.
- Network pass: confirm the Shared VPC path, private service access, and egress rules, then prove one allowed read and one denied cross-project path from the real workload identity.
- Evidence record: principal, effective bindings including inherited policy, allowed and denied results, locations and quotas, audit-log routing, and the recovery path. Cost drivers (egress, storage, logging retention) are priced from current billing or pricing evidence, not assumed.

## Common rationalizations

| Excuse | Reality and correction |
|---|---|
| "The project is separate, so it is isolated" | Project names prove nothing. Isolation comes from IAM bindings, network topology, and key ownership; verify effective access, including inherited policy and impersonation chains. |
| "A service-account key is simplest for deployment" | Long-lived keys bypass the identity discipline. Prefer short-lived credentials, impersonation, or workload identity federation. |
| "Replication is configured, so recovery works" | Configured replication is not measured recovery. Exercise restore or failover against target-region quota, keys, DNS, and data copies, or label it unverified. |
| "The role name says what access exists" | Effective access is bindings plus inheritance plus conditions plus impersonation. Trace the concrete chain and test allowed and denied cases. |
| "Console changes are fine, they took effect" | Unrecorded console drift defeats review and rollback. Reconcile manual changes into a reviewed diff with a recovery path. |

## Verification checklist

- [ ] Owning organization, folder, project, billing account, and acting principal are recorded for every changed resource.
- [ ] Workforce and workload identities are separated, and impersonation or federation chains are traced, not assumed.
- [ ] Effective IAM was verified with at least one allowed and one denied result from the real principal.
- [ ] Network reachability and denied paths were proven through the actual VPC, endpoint, and firewall configuration.
- [ ] Regional or zonal behavior, quotas, scaling, and recovery were exercised, or explicitly labeled unverified.
- [ ] Workload shape, operational requirements, and cost drivers are recorded, and unavailable checks are listed individually, including real quota API lookups and live scaling or failover.
- [ ] Audit-log routing, key and secret ownership, material cost drivers, and the reviewed change plus rollback artifact are recorded.

Use [the maintained source map](references/sources.md) for current Google Cloud framework and IAM guidance.
