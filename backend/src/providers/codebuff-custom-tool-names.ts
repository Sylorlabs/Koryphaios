// Pure SDK-free declaration shared by the legacy runtime adapter and the
// lazily loaded Codebuff store-agent composer. Keep runtime SDK imports out.
/** Every Kory control-plane tool bridged into SDK agents as a custom tool.
 *  The agent definition's toolNames MUST list these exact names — the SDK
 *  filters both exposed definitions and invocations by template membership,
 *  so a custom tool absent here is silently unavailable to the agent. */
export const KORY_CUSTOM_TOOL_NAMES = [
  'kory_record_work_note',
  'kory_create_note',
  'kory_read_note',
  'kory_update_note',
  'kory_delete_note',
  'kory_search_notes',
  'kory_list_notes',
  'kory_recall_notes',
  'kory_retrieve_note_context',
  'kory_render_note',
  'kory_link_notes',
  'kory_unlink_notes',
  'kory_propose_note_relationship',
  'kory_review_note_relationship',
  'kory_get_note_backlinks',
  'kory_get_note_graph_summary',
  'kory_delegate_to_worker',
  'kory_get_resource_budget',
  'kory_ask_user',
] as const;
