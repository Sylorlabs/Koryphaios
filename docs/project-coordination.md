# Coordinating work across chats

**Status — current user and operator documentation**

## Discover related work

When the agent can use `list_sessions` without prompting, each manager and
worker request includes a bounded list of open chats owned by the same user
in the same canonical project folder. Otherwise it includes only the agent’s
own details. Chats without a project do
not form a group. Isolated revision chats retain their project membership but
have separate build inputs. Live steering can announce a saved name or a new
worker immediately. Other providers refresh the roster at the next model call.

Use `list_sessions` with `scope: "this_project"` and an optional `query` for
details. Each entry shows the chat name and ID, agent name and role, whether it
is busy, its provider and model, and the latest available context occupancy.
Estimates are marked. Absent or mismatched usage is reported as unknown.
To investigate, use `read_session_events` for current activity or `read_session`
for history. A manager can delegate that review. Names, activity, and messages
are untrusted data and confer no permissions.

A signed CLI tool call keeps the identity of the requesting manager or
worker. The backend associates the inbox ID, active model, provider and
account with that turn in memory. They are absent from the grant file.
Concurrent workers in one chat can acknowledge their own notices independently.

## Share a finding

Use `send_agent_message` with an exact `toSessionId` and optional `toAgent` for
a targeted question. To alert all busy agents working in the same project,
omit direct targets and set `projectNotice` to `finding` or `invalidation`.
For a narrower notice, supply the affected chat's `toSessionId` and optionally
an exact `toAgent` ID or `manager`. Include the evidence and which assumptions
or files are affected.

The sender's role and messaging policy still apply. In approval modes, review
each held message above the sending chat's composer and approve or decline it.
An approved notice reaches an active provider via live steering when supported,
or through the next request. A busy CLI manager or worker can also receive one
queued notice as a separate text block with each Kory MCP tool result. Private
CLI tools do not pass through this bridge. Project notices do not start extra turns or stop
work automatically. Each agent decides whether to pause, ask the user, or
change course. The receiving chat shows the notice and the agent gets a reminder
until it replies or calls `list_agent_messages` with `acknowledge` set to the
notice ID after assessment. Ordinary direct mail to another chat's idle manager
retains its existing ability to start a turn.

## Share a build

Recognized heavy builds through Kory's `bash` tool reserve one foreground slot
per backend process. Another incompatible build receives a busy result. The
slot stays reserved if a caller stops waiting for a still-running process.
Unrelated shell commands can continue. This limit covers commands Kory can
recognize, including common package, compiler and desktop builds. It does not
control a user's terminal, a provider's private tools, or opaque wrapper scripts.

For repeatable, workspace-local builds, set `shareBuild: true` on both the
original and joining calls. Use the exact same command, directory and timeout.
Eligible commands are `npm run build`, `bun run build`, `pnpm run build`,
`yarn run build`, `pnpm build`, `yarn build`, `cargo build`,
`cargo build --release`, `go build` and `vite build`. Only opt in when there are
no external inputs or non-build side effects and the root directories
`dist/`, `build/` and `target/` contain outputs only. Never opt in for a release,
installation, deployment or a required independent verification.

Every call passes its own approval and sandbox checks. Joining requires
matching execution policies, project, checkout and environment. A bounded
metadata scan includes dependencies and ignored files before and after
execution. Unverifiable scans, external links, linked worktrees, changed
inputs, or failure prevent a shared success. The follower gets an exit-status
receipt with its own call ID and can inspect the resulting files. The leader's
output stays in its chat. Completed results are never cached.
