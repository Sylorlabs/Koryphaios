# What Kory remembers from chat

**Status · Current user and operator guide**

Open **Memory** to inspect and edit the saved documents. The **Learn from chats** switch under **Settings → Memory → Context settings** is on by default. A save notice
shows the destination and text. Use **Undo** to remove just that addition.
If Kory offers **Save**, the entry is still a suggestion. Dismissing it or
letting it expire leaves the document unchanged.

| Destination           | Example                                                       | Where it applies                                                   |
| --------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------ |
| Project memory        | “Remember that this project uses Bun.”                        | This project, or its registered shared workspace                   |
| Project rules         | “For this repo, always run the unit tests first.”             | The selected checkout                                              |
| Session memory        | “Remember for this chat only that the demo is called Orchid.” | This conversation                                                  |
| Universal memory      | “I’m building a desktop IDE.”                                 | Facts about the person or their ecosystem across projects          |
| Universal preferences | “I like lots of emojis in responses.”                         | Style, presentation and recommendation preferences across projects |
| Universal rules       | “I prefer a critic at the end.”                               | Recurring instructions about how to work across projects           |

The destination follows the subject of the statement. “Try to make plans first” is a workflow rule, even when phrased as a preference. “Avoid em dashes” goes to preferences. Adding a rule does not change the permission
mode, force the critic to run or enable a model. A preference for premium
models may guide recommendations. It never grants permission to switch
providers or spend money.

## Guidance for specific agents

“Prefer simpler layouts for frontend work” belongs in the project's notes
for the manager when recognized as frontend guidance. The settings groups are
General chat & orchestration, UI & frontend work, Backend work, Review, Testing and Critic. Managers receive
these notes within their context budget. Workers receive the relevant group.
Review **Notes for the Manager** in **Settings → Agent behavior → Behavior → Advanced → Agents & coordination**.

The separate project preference file requires permission for agents to update
preferences. “Remember that in this project I prefer concise summaries” uses
that file. Operational observations about account limits, model availability
and dated billing notes have a separate [provider memory](provider-memory.md)
in **Usage & billing**.

## Scope and limits

- Learning uses direct user text. A queued draft teaches nothing until
  admission, when only the final edited text counts. A native correction
  waits for confirmed delivery. An uncertain correction or a cleared draft
  leaves no new instruction. Replaying a send cannot add it again. Tool results,
  model replies and file contents are outside this learning path.
- The current recognizer uses conservative English patterns. It skips messages
  longer than 1,400 characters. It considers up to four statements of 180
  characters each. It skips common quotes, code, examples, one-off instructions,
  private information and requests to avoid saving. Some statements can
  be missed. Use the editor for precise wording and scope.
- When one complete bullet in Universal preferences directly conflicts with
  a new preference about emojis, dashes, reply length or model cost, Kory
  can show both versions and offer **Replace**. Dismiss to keep the original.
  **Undo** restores the original bullet. If the document changes before
  either action, review it in Memory instead.
- **Save** always adds an entry. More complex wording, prose or multiple
  conflicts may still produce a Save suggestion. Review overlapping guidance
  in the editor before accepting.
- Undo is shown for 15 seconds and suggestions for 30 seconds. The server
  keeps single-use receipts for up to five minutes in memory. The entries
  themselves are durable. If the entry changed in the editor, Undo avoids
  overwriting that edit.
- Automatic learning also respects agent memory, automatic inclusion, the
  relevant scope switches and per-project settings. Disabling learning leaves
  existing documents and manager notes intact. Manually editing a document
  and authorizing a memory tool are separate actions.

For tests, run `bun run test:backend:isolated --file backend/src/memory/user-memory.test.ts`
and `bunx playwright test e2e/memory-delivery.spec.ts e2e/provider-memory.spec.ts --workers=1`.
