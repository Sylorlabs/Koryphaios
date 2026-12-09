# Koryphaios admin CLI

`koryphaios` manages running Koryphaios instances from a terminal. All changes go
through the same authenticated APIs as Settings and are visible in the app.

The binary has two clearly separated surfaces:

- **Administrative** — pairing, grants, workspace, providers, config, `serve`.
  These never spend provider tokens and they are what this page documents first.
- **Agent and developer testing** — start chats, drive linked machines, collect
  returned work. These run real turns. See
  [Agent and developer testing surface](#agent-and-developer-testing-surface).

`koryphaios help` prints both, agent commands first.

## Run or install

From a source checkout:

```bash
bun run koryphaios --help
bun run koryphaios --port 3001 status
```

For a local `koryphaios` command, run `bun link` in the checkout, with Bun's bin
directory on your PATH. The remote-instance installer builds a standalone
`/usr/local/bin/koryphaios` binary, so VPS operators do not need Bun on their
PATH or access to the service user's source directory.

The CLI discovers one healthy backend on ports 3001 (development) and
27631 (installed app). If more than one is
running, choose explicitly using `--port`. `--url` accepts a loopback HTTP origin
only; reach a remote backend through SSH instead of exposing its API:

```bash
ssh -N -L 18001:127.0.0.1:3001 user@vps.example.com
koryphaios --port 18001 status
```

`--json` emits compact JSON for scripts. Commands return nonzero on failure.
The local API session is created per invocation and revoked afterward. No
authentication token or device private key appears in command output.

## Pair both sides entirely with commands

Both instances must use the same relay. Each stores its own relay URL (for an
SSH-tunnel relay, their loopback ports may differ):

```bash
# Desktop
koryphaios --port 3001 config set device.relay https://relay.example.com

# VPS (over SSH)
koryphaios --port 3001 config set device.relay https://relay.example.com
```

Then:

```bash
# VPS creates an expiring code
koryphaios --port 3001 devices invite

# Desktop enters the VPS code and prints its verification check and device ID
koryphaios --port 3001 devices pair XXXXX-XXXXX-XXXXX-XXXXX

# VPS prints the requesting desktop's ID and check
koryphaios --port 3001 devices pending

# Compare both checks, then approve from the VPS terminal
koryphaios --port 3001 devices approve <desktop-device-id> --check "123 456"

# Confirm the link from both terminals
koryphaios --port 3001 devices list
```

Approval checks the supplied digits against the current unexpired request. It
does not require a GUI. `devices decline <id>` refuses a request, `devices
cancel` retires the local invite, and `devices unlink <id>` revokes a link.

Agent delegation is a separate, explicitly enabled grant:

```bash
# On the source, allow its managers to route to the target
koryphaios devices grants <target-id> --outgoing on

# On the target, allow managers from that source
koryphaios devices grants <source-id> --incoming on
```

Omitted directions retain their previous setting. Both begin off. To verify
the transport without generating a response:

```bash
koryphaios devices workspaces <peer-id>
```

## Agent and developer testing surface

This half of the CLI is for developers and AI agents testing Koryphaios: it
starts real turns and reaches linked machines from a terminal, with no desktop
window and no computer use. It is not an end-user surface — anything that costs
provider tokens lives here and nowhere in the administrative commands.

```bash
koryphaios models [--provider NAME] [--grep TEXT]   # reachable models per provider
koryphaios sessions [--limit N]                     # recent chats and run state
koryphaios targets                                  # linked computers and grants
koryphaios run --device NAME|ID --prompt TEXT       # one turn, followed to completion
koryphaios collect SESSION_ID --device NAME|ID      # export a returned chat
koryphaios dispatch --plan FILE                     # manager fan-out, one chat per entry
koryphaios wait SESSION_ID                          # follow an existing chat
koryphaios unblock [SESSION_ID]                     # answer a parked ask_user
```

`--port` and `--url` select the backend for these commands too, so several local
instances stay addressable. `--json` is stable for scripting.

### Steer a remote machine end to end

```bash
# 1. On the target: create a code (or generate it in Settings → Link device)
koryphaios devices invite

# 2. On this machine: enter it, then compare checks
koryphaios devices pair XXXXX-XXXXX-XXXXX-XXXXX
koryphaios devices pending            # run on the target; compare both checks
koryphaios devices approve <device-id> --check "123 456"

# 3. Allow this desktop to reach linked devices (user access, not agent grants)
koryphaios devices access on

# 4. Confirm transport, then drive it
koryphaios targets
koryphaios devices workspaces <device-id>
koryphaios run --device "<name>" --model <provider/model> \
  --use-local-providers --prompt-file task.md --out answer.md
```

Three properties decide whether this works, and each fails individually:

- **The relay must be reachable from both sides.** A headless VPS binds loopback,
  so keep an SSH tunnel to its relay up for the whole session — a tunnel started
  in a transient shell dies with it. The target's own `devices list` should say
  `"connected": true`.
- **Cross-device access must be on.** Pairing alone only proves the identities;
  every user RPC is refused while `devices access` is `off`. `koryphaios devices
list` reports `accountWideDeviceAccess`, and `run`/`collect` say so by name
  instead of surfacing a server error.
- **The target needs a provider.** A VPS instance usually has no login of its own.
  `--use-local-providers` stages this machine's credential for that one run: the
  selected model's provider, or only the portable families (Antigravity and
  `custom:*`) when no model is given. Nothing is written to the target's config.

`run` defaults to placement `stay` (the work lives on the target). Add
`--policy return` when the target is only being used for its compute, then
`koryphaios collect <session-id> --device <name>` writes a read-only bundle for
review. Nothing is applied, committed, or pushed. See
[compute-delegation.md](compute-delegation.md).

## Configuration and diagnostics

```bash
koryphaios doctor
koryphaios config show
koryphaios config get device.relay
koryphaios config set device.name "Build server"
koryphaios config set agent.permissionMode guarded
koryphaios --project /srv/project config set agent.criticMode auto
koryphaios workspace status
koryphaios workspace open /srv/workspaces
koryphaios workspace select /srv/workspaces/my-project
koryphaios providers list
koryphaios providers refresh openai
```

Agent setting keys and values are listed by `--help`. Only supported non-secret
settings are accepted. Provider refresh is a connection/catalog probe, with
generation disabled. Provider credentials remain managed by their existing
configuration/login surfaces. Workspace paths are interpreted by the receiving
instance; a path sent through a tunnel must use the remote machine's OS syntax.

`config set device.relay ""` disables linking while retaining the identity and
peer grants. A saved relay override persists across backend restarts and takes
precedence over `RELAY_URL`; it affects device transport only, not the legacy
team-session relay.

## Run headlessly

With the source runtime and Bun installed:

```bash
koryphaios serve --data-dir /srv/kory-data \
  --runtime-dir /opt/koryphaios --port 3001 \
  --relay https://relay.example.com --workspace /srv/workspaces
```

This starts the normal backend in the foreground, bound to loopback, with its
own persistent data directory. SIGINT/SIGTERM are forwarded to it. Use `--bun`
when Bun is not on PATH. Provider credentials and other backend environment
variables retain their normal meanings. The VPS installer's systemd service
remains the managed startup path; the CLI works with that running service.

## Verification

The CLI is covered by command/authentication tests, including mismatch rejection,
grant direction preservation, cross-device access toggling, validated settings,
secret-free output, error cleanup, and non-generating provider probes. A live headless `serve` startup was verified in
an isolated data directory and shut down cleanly. The real macOS desktop and Linux
VPS were paired using `devices invite`, `pair`, `pending`, and `approve`; workspace
discovery succeeded in both directions. This is transport/admin verification,
independent of model generation.
