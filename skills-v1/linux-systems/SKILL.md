---
name: linux-systems
description: Diagnose and operate Linux processes, services, filesystems, permissions, namespaces, and resource limits. Use when Linux host or kernel-visible state determines behavior; use networking-systems for network paths and protocols, and container-engineering for container image and lifecycle work.
---

# Linux Systems

When diagnosis is authorized against a real host, inspect the running system before editing it. A supplied source or synthetic state model supports only analysis of those records; do not administer real machines or change their configuration to fill a modeled evidence gap. Linux symptoms are often produced by a different layer than the application reports: a stale unit drop-in, mount namespace, open deleted file, cgroup limit, capability, ownership/ACL, or distribution-specific service/package convention can make an otherwise-correct application fail.

## Workflow

1. **Identify the actual host/runtime.** Record distribution/release, kernel, architecture, init/service manager, container/VM context, cgroup version, relevant namespaces and package/config ownership. Do not assume commands, unit paths or defaults are portable across distributions.
2. **Reproduce with read-only evidence first.** Capture exact command/service failure, exit status, timestamps and relevant logs before restarting, killing or editing. Preserve enough state to distinguish the original fault from changes caused during diagnosis.
3. **Trace the process, not just its name.** Verify PID/start time, parent/child ancestry, executable, cwd/root, credentials, capabilities, namespaces, cgroup, limits and relevant `/proc/<pid>` file descriptors/maps/status. Account for PID reuse and multiple similarly named processes.
4. **Inspect the effective service definition.** For systemd, use the loaded unit plus all drop-ins and environment/config sources, not only one unit file. Check `Type=`, `ExecStart`, user/group, working directory, environment, dependencies/order, restart policy, resource limits, sandbox/security directives and enablement.
   Keep declared unit/drop-in configuration separate from observations. Establish package ownership from package metadata or file ownership, and establish service-user access, journal state, process identity, cgroup events, and clean-start behavior from independent runtime evidence. A unit or drop-in must not be allowed to assert that its own safety or recovery checks passed.
5. **Separate reload, restart and reboot persistence.** Editing a unit/config file does not prove the service manager loaded it. Verify daemon reload where required, restart behavior, enablement and a clean reboot/start path when persistence is part of the claim.
6. **Diagnose filesystem and mount state explicitly.** Check the process's mount namespace, source filesystem, mount options, free blocks/inodes, read-only state, symlinks/bind mounts and path traversal. `df`, `du` and the process's view may disagree when deleted-open files or namespaces are involved.
7. **Resolve permissions precisely.** Check owner/group/mode, parent-directory execute permission, ACLs, capabilities, SELinux/AppArmor context when present, umask and service user identity. Prefer the least-scoped fix; do not use broad `chmod 777`, disable MAC globally or run as root to hide the cause.
8. **Inspect resource limits at the right layer.** Distinguish shell/process rlimits, systemd limits and cgroup v2 CPU/memory/IO/PID controls. Use cgroup events/pressure/OOM evidence and process state before attributing termination to the kernel or application.
9. **Handle signals and shutdown semantics deliberately.** Verify which process is PID 1 for the namespace, which process systemd supervises, signal propagation, timeout/kill mode and child cleanup. Avoid indiscriminate `kill -9`; it prevents graceful cleanup and erases useful failure behavior.
10. **Treat kernel tunables as scoped configuration.** Confirm the active sysctl/kernel interface, namespace scope and current value before modifying. Verify both runtime effect and intended persistent source; do not write global tunables to fix an application-local issue without evidence.
11. **Protect package/config ownership.** Determine whether a file is distribution/package-managed, generated, local override or runtime state. Prefer supported drop-ins/override directories and record any package upgrade implications.
12. **Verify the recovery from a clean state.** Run the original failure path again, confirm service state/process identity, logs, permissions/resources and expected restart/reboot behavior. Remove or account for temporary diagnostic processes/files so success is not caused by leftover manual state.

## Boundaries

- `networking-systems` owns routing, DNS, transport/network path, packet flow and network architecture. `linux-systems` owns host sockets/processes, network namespaces and host kernel state needed to diagnose that path.
- `container-engineering` owns container image/runtime packaging and orchestration behavior. `linux-systems` owns the underlying namespace/cgroup/process/mount mechanics when host-level diagnosis is required.
- `infrastructure-security` owns security hardening/policy design. This skill diagnoses Linux permissions, capabilities and MAC enforcement needed to restore correct operation without broad weakening.
- `observability-sre` owns service-level reliability/telemetry programs. This skill uses host journals/kernel/process/resource evidence to diagnose a Linux fault.
- `shell-cli-engineering` owns shell script/CLI implementation. This skill owns what Linux state the commands must observe or change.

## Worked example

Input: a service that fails to write its data file only under systemd, while manual runs succeed. Shape that satisfies this skill:

```text
Read-only evidence first: exact failure, exit status, journal lines with timestamps, before any restart or edit.
Effective definition: loaded unit plus every drop-in and environment file, not the single unit file on disk. Confirm daemon-reload actually happened; an edited file is not a loaded definition.
Process view: PID and start time, parent chain, executable, cwd, credentials, capabilities, namespaces, cgroup, and open descriptors of the supervised process (accounting for PID reuse and same-named processes).
Filesystem view: the process mount namespace, mount options, free blocks and inodes, read-only state, and deleted-but-open files. df, du, and the process view may legitimately disagree.
Permission resolution: owner, group, mode, parent-directory execute bit, ACLs, capabilities, and MAC context at the service user identity. Least-scoped fix; no chmod 777, no global MAC disable, no running as root to hide the cause.
Recovery proof: original failure path rerun from a clean state, with restart and reboot behavior verified and diagnostic leftovers removed.
```

## Verification checklist

- [ ] Distribution, kernel, architecture, init system, container or VM context, cgroup version, and namespaces recorded
- [ ] Original failure captured read-only (command, exit status, logs, timestamps) before any restart, kill, or edit
- [ ] Process traced by PID and start time with ancestry, executable, cwd, credentials, capabilities, namespaces, cgroup, and limits
- [ ] Effective service definition read from the loaded unit, all drop-ins, and environment sources, kept separate from runtime observations
- [ ] Reload, restart, and reboot persistence distinguished and each relevant path verified
- [ ] Filesystem and mount state checked in the process namespace, including deleted-open files and free inodes
- [ ] Permissions resolved precisely (mode, parent execute bit, ACLs, capabilities, MAC context, umask) before any fix
- [ ] Recovery rerun from a clean state with service state, logs, and leftover diagnostic state accounted for

## Common mistakes and rationalizations

| Excuse                                            | Reality                                                                                                                                |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| "Restart it and see if the error goes away."      | Restarting before capture destroys the evidence that distinguishes the fault from your own changes. Read-only evidence first.          |
| "The unit file says X, so the service does X."    | The loaded definition is the unit plus drop-ins plus environment, after a reload. Declared config is not observed behavior.            |
| "chmod 777 to unblock the write."                 | Broad mode fixes hide the cause and widen exposure. Resolve owner, group, ACLs, capabilities, and MAC context at the service identity. |
| "kill -9 the stuck process."                      | Indiscriminate SIGKILL prevents graceful cleanup and erases failure behavior. Verify signal propagation and shutdown semantics first.  |
| "df shows free space, so the filesystem is fine." | Deleted-open files and namespaces make process views disagree with df. Check inodes and the process mount namespace.                   |

Apply only the checklist items relevant to the authorized host/failure boundary. For a synthetic model, record the modeled inputs, actual component-test outputs and explicitly unavailable host/process/restart evidence without claiming a system operation ran. Use [the maintained source map](references/sources.md) before relying on version-sensitive kernel, systemd, namespace or cgroup behavior.
