# Background sub-agent reminders

**Status — current user and operator documentation**

Open **Settings → Agent behavior → Behavior → Advanced → Agents & coordination**.
Under **Background sub-agents**, choose **Completion reminders**. The setting
applies to new background workers in the current project. These reminders send
results to the coordinator in the same chat.

| Setting                        | When the coordinator receives results                                                  |
| ------------------------------ | -------------------------------------------------------------------------------------- |
| After each sub-agent (default) | As soon as each worker finishes                                                        |
| After a set number             | Every 1–50 results, with a final smaller batch if needed. The initial batch size is 2. |
| When all finish                | After the last outstanding background worker in the chat finishes                      |

For example, with five background workers and a batch size of two, the coordinator
gets two pairs of results and then the remaining result. A failure counts as a
result. A cancellation can release the remaining results but does not trigger a
report about the cancelled worker. A paused queue holds reminders until resumed.
Stopping the chat cancels running workers and suppresses automatic delivery.

## Coordinator controls

A manager calling `delegate_to_worker` gets an agent ID immediately and can
continue working. Set `wait: true` to wait inside that call. A nested worker
must finish its own delegations before reporting to its parent.

If results arrive while the manager is working, it finishes the current tool
batch. The next model request lists ready IDs. The manager can join them
immediately, or let the host deliver each unread reminder after the turn.
A worker result cannot interrupt the manager or skip tools in progress.
Automatic delivery keeps the original manager model, account, context budget
and tool restrictions. Results with different routes or linked devices arrive
separately. If a linked device disconnects, the manager can still read the
results with `wait_for_agents` in an authorized turn. The host does not start
a replacement request on another account.

Omit `completionNotification`
to use the project's `agentSettings.workerCompletionNotification` and
`agentSettings.workerCompletionCount`. To override the timing, choose
`per_agent`, `count` with `completionCount`, or `all_done` on each related call.

For a subset of workers, use the same `completionGroupId` and reminder policy on
each call. For example, give two background workers `completionGroupId: "tests"`
and `completionNotification: "all_done"`. They report together when both have
finished, even if another worker is still running. This group controls delivery
independently of the model comparison option `compare.groupId`.

### Workers already started

Call `wait_for_agents` with actual IDs returned in this chat. For example,
to continue working and receive a single reminder after workers A and B finish,
substitute their IDs in this request.

```json
{ "agentIds": ["child-A", "child-B"], "wait": false }
```

The call returns a group ID immediately. Add `count` for repeated batches within
the selection. It changes reminders only for results the coordinator has yet to
receive. To select a named group use `groupId` in place of `agentIds`. Omit both
to select all outstanding workers in this chat.

For an explicit join, omit `wait` or set it to `true`. The following call
returns as soon as any two outstanding workers in the tests group finish,
all remaining workers finish, or 60 seconds pass.

```json
{ "groupId": "tests", "count": 2, "timeoutSec": 60 }
```

A join without `count` waits for every selected worker. The default timeout is
300 seconds, adjustable from 1 to 1,800 seconds. Returned results are consumed
once. Workers still running keep their reminder schedule. The active worker
list and reminder groups live in the chat runtime and expire with it.
