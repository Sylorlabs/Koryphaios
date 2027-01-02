# Provider memory

**Status — Current user and operator documentation**

Open **Settings → Usage & billing → Provider memory** above Billing controls.
Expand an account to review its observations and the time each one was made.
Use **Add note** to record a constraint such as “Use this account only for the
free tier.” Agents can read notes across chats. Keep names, private data and
credentials out of them.

- **Edit** converts an observation into a user note with a new timestamp.
  **Clear** removes one entry after confirmation. Re-reading a cached sample
  cannot bring it back. A new report or request can produce new evidence.
- **Reload** reads local memory. The existing billing refresh supplies balances
  and quota windows when the provider reports them. Missing figures stay
  unknown. A wallet at USD 1 or less or quota at least 90% used is marked low.
  Freebucks and account credits stay in their original units.
- Only connected providers appear. A short alias identifies each account.
  Where no account ID exists, replacing the configured credential changes
  the alias. A profile without an ID or credential uses the provider's
  default account. Disconnecting hides existing entries.
- Each account keeps up to 16 user and agent notes in total of 500 characters each and 24
  observations. A successful request clears an earlier failure for that
  account and model. Billing observations become stale after five minutes
  or at the reported reset, whichever is earlier. Rate limits age out of
  prompt context after five minutes, unsupported models after a day, and
  other classified failures after an hour. Notes persist until edited
  or cleared.

New turns receive a bounded summary of fresh observations for active accounts
and user notes. Agents can check dated observations, current usage and account
capacity through `get_usage_summary` or `get_resource_budget`. These checks
skip inference-based balance probes. When a fresh account observation reports
low capacity or shows the selected model is unsupported, Kory uses the first
message to title the chat locally before replying. User and agent notes are advisory.
The reply proceeds with the selected provider and model.

## Managing notes from chat

Ask a manager to remember a provider constraint. The manager can use
`manage_settings` with `scope` set to `providerMemory` and `action` set to
`get` to find a connected provider's active account. For `update`, supply a
patch containing the provider ID, the returned `accountRef` and the note
`body`. Include the latest note `id` for an edit. An empty body with the
note ID clears that entry. The write follows the app settings permission
policy. A switched account or stale ID requires a fresh read.

The dashboard labels manager writes **Agent note**. Editing a note in the
dashboard marks it **Your note**. Agents can edit notes. Only the dashboard
can replace or clear a measurement or a recorded request outcome.

Migration 0069 stores account aliases and individual observations in the local
database. Runtime observations retain only the model identifier and a
standardized failure category. No prompt or raw error is stored by this
feature. The billing screen uses local authenticated routes. Linked-device provider
execution cannot read or write this local memory.
