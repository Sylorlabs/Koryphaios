# Sending a message while an agent is working

**Status · Current user and operator guide**

Open a chat, then choose **Settings → Chat → Send while working**. The choice
controls the primary composer action for the busy manager and workers in that
chat while their queues are unpaused. Steer is the default. With a draft ready
to send, the composer also offers the other actions. A paused queue makes
**Send** the primary action. You can also ask the manager to change the default.
For example, `manage_settings` accepts
`{"scope":"chat","action":"update","patch":{"busySendAction":"queue"}}`.
This affects future sends in the current chat. It leaves any active run and
waiting messages alone.

| Action    | Effect on the current turn                                                 | What runs next                                                                                           |
| --------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Steer     | Offers compatible text to the selected run when live steering is available | If live delivery is too late, unavailable or incompatible, the correction precedes ordinary waiting work |
| Queue     | Lets the agent finish the entire turn, including its tools                 | Waiting messages run one at a time in order                                                              |
| Interrupt | Requests cancellation of the run you saw                                   | The replacement starts when that run releases ownership. Existing waiting messages retain their order    |
| Stop      | Pauses the queue and requests cancellation                                 | Nothing waiting starts until you resume. A new direct send runs on its own and leaves the queue paused   |

An interrupt intended for a previous run cannot stop its successor. Multiple
priority corrections retain arrival order. A new send may wait briefly while
a cancelled tool or provider releases its run. **Pause queue** leaves an active
turn alone. A chat stop covers the manager and its current workers. A worker
stop applies only to that worker.

For example, queue B and C while A is working, then steer with D. If a
qualified Codex invocation confirms D on A, A continues with D and then B
and C run. If D queues before B starts, D runs before B and C. If B has already
begun, B continues, D runs next and C stays last.

Image attachments to chat use the same controls. Standalone image generation
and image regeneration need an idle chat. They reject Queue, Steer and
Interrupt and leave waiting work intact.

## Delivery and recovery

A pending message stays separate from chat history. You can edit or remove
waiting messages and reorder ordinary queued messages. On an unpaused queue,
use **Run now** to start a specific item or **Interrupt and run** to replace
the current turn with it. Pause the queue to reveal **Clear Queue**, which
asks for confirmation before cancelling waiting user messages for the selected
agent. **Resume** releases a pause, including one saved across an app restart.

- A confirmed correction appears once in the owning turn. Switching chats,
  reloading, or receiving a late queue snapshot does not move it.
- Live steering is available on qualified Codex app-server invocations. It
  needs compatible text on the same run, model, account, generation and
  permission settings. Attachments, options that require a new request,
  one-shot Codex invocations and other provider routes use the priority queue.
- If a reply is lost, the harness looks for a matching provider input. A
  receipt by itself cannot prove the model saw the text. Review an unresolved
  message before choosing **Retry** or dismissing it. Retrying explicitly
  can repeat work if the provider processed the original.
- After a restart, a worker thread may no longer exist. Review its held
  messages from the manager, copy the text and dismiss them when ready.
  Some historical commands lack enough evidence for a safe retry.
- A linked turn must still have access to its original device and account.
  Reconnect the linked device to retry eligible messages. An automatic resume
  with missing account evidence requires a new send.
- A selected provider, model or account that disappears produces an error.
  Refresh the connected account's models and choose again. The automatic
  routing option and deliberately configured fallback chains have their
  own behavior. When a configured fallback runs, the notice identifies the
  original and replacement provider and model, even if both providers use the
  same model ID. Worker notices name the affected agent. If every model on a saved allowlist disappears, the list stays
  empty until you reselect models or clear the restriction in **Manage Models**.
  An account switch requires reviewing any conflicting pinned account.

## Model changes and long waits

For Devin, the picker follows the signed-in account's selector. Discovery
metadata can supply context limits for a listed choice. The adapter checks
the exact choice on the new session before sending your prompt. A refusal
updates that login's picker. Use **Refresh** on the provider to check for
new access. Saved restrictions still apply after a refresh.

The model check depends on the provider.

- **Qoder and Cursor** ask the selected CLI login for its models again before
  sending, including when a queued message starts. Discovery failure, a
  changed login or a missing selection stops the send. A conflicting model
  report removes the selected model from that login's picker until a refresh
  or later discovery. A listed **Auto** choice lets the CLI choose the model.
- **WorkBuddy Desktop** uses the desktop account's cached catalog when present.
  Kory sends the exact selection to the WorkBuddy
  daemon. Only the legacy ACP connection also checks that the new session
  accepts that model before sending. Use each app's sign-in to change accounts.
- **CodeBuddy** checks the selected login and rereads the installed CLI's
  product catalog before dispatch. **DeepAI Code** uses one local login and
  rereads its model cache after waiting for the runtime and before a retry.
  Those catalogs describe available selections. The provider still decides
  access when it runs the request.

During a quiet ACP turn, including Devin, Kory shows a waiting status after
five seconds. This leaves the provider’s idle deadline in place.

Some providers report the running model only after a request starts. Kory
stops when it receives a conflicting report for an exact selection. Text
can already be visible by then. Without a runtime model report, Kory can
verify only the selection it sent and any checks before submission.

Freebuff refreshes the picker for the selected profile when a request
checks model access. A cached choice marked **access unverified** needs a
successful check before it can run. After waiting for an account slot,
Freebuff checks the requested model again. For an explicit selection, it
waits for a matching model report on each step before publishing that
step’s text. The CLI default streams text as it arrives.

Freebuff distinguishes a local session slot, runtime preparation, tool
startup, the provider's waiting room, model output and an open tool. A
silent turn with no open tool has a five-minute inactivity limit. A capacity
queue can last up to thirty minutes. Waiting messages identify the stage.
Use Stop if you want to leave the wait and preserve the rest of the queue.

If a Freebuff session expires, a continuation includes its recorded work.
If it loses the session while a tool result is missing, check for side effects
before retrying. A terminal recovery error ends that request. A later retry
never changes an explicit model or account selection.

A provider can end automatic recovery, even when its message mentions a
timeout. Managers and workers honor that decision. Kory records signed tool
dispatch before execution, so a dropped result does not lead to a fresh
attempt. A reported file edit or a native tool result without continuation
support also blocks an automatic restart. When Codex can resume from completed
native results it receives them in the retry context. Review any changes in
the workspace before manually retrying an interrupted turn.

## Tool calls and visual questions

On a new chat with the default title, the harness invokes `rename_session`
before the first assistant reply. A manual title wins. On later turns the
agent can choose to rename the chat when its subject changes. A native tool
receives one object matching its current declaration. Invalid or incomplete
arguments must not execute as an empty object. An unusable call gets a
paired error with its original ID. A turn with only unusable calls can
make one correction within its turn budget. A provider retry discards any
unexecuted requests from the failed attempt.

`ask_user` accepts short text options and visual choices. The preview is
separate from the answer button. The agent receives the chosen label or the
user's own response. For example, a manager can offer three layouts.

```json
{
  "question": "Which action should the composer show?",
  "options": [
    { "label": "Text", "previewHtml": "<button>Send</button>" },
    { "label": "Icon", "previewHtml": "<button aria-label='Send'>↑</button>" },
    { "label": "Both", "previewHtml": "<button>Send ↑</button>" }
  ]
}
```

Chat HTML and previews use a transparent, scriptless sandbox. Use small HTML
fragments, responsive CSS and theme variables. Native CSS states and
`<details>` can demonstrate interactions. Author-specified backgrounds are
respected. A `framed` HTML fence opts into a frame. Explicit heights provide
a fallback during measurement. Very tall or dynamically growing content may
scroll. For persistent controls see [Desktop customization](desktop-customization.md).

## Verification

Run `bunx playwright test e2e/turn-delivery.spec.ts --workers=1` from the
repository root. The scenario starts a private backend and uses controlled
provider responses. Check [provider evidence](provider-evidence.md) for
real CLI tests with local models, [transcript integrity](architecture/transcript-integrity.md)
for storage and ordering, and [provider lifecycle](architecture/provider-lifecycle.md)
for the native steering switch and recovery procedure.
