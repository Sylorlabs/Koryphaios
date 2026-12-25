// Provider display metadata surfaced to the UI and manager prompts.

import type { ProviderName } from '@koryphaios/shared';
import { BUILTIN_ACP_CLI_SPECS } from './acp/builtin-cli-provider';

export type ProviderDeployment = 'cloud' | 'api' | 'local' | 'hybrid';

export interface ProviderDisplayMeta {
  /** Human label. Omit only when the generated label is already correct and
   *  the entry exists solely to attach a website URL. */
  label?: string;
  /** Static icon path. Omit when no first-party mark is shipped. */
  iconPath?: string;
  deployment?: ProviderDeployment;
  description?: string;
  /** Official page where the user creates the credential or downloads the CLI. */
  credentialUrl?: string;
  /** Copyable shell command to install a CLI-backed provider. */
  installCommand?: string;
  /** Injected into manager system prompts when this provider is relevant. */
  managerHint?: string;
}

export const JULES_SYNC_INSTRUCTIONS = `Jules runs in Google's cloud — it does NOT edit your local working tree. After Jules completes:
1. If a PR URL was returned: review it, then run \`gh pr checkout <number>\` (or merge on GitHub and \`git pull origin <branch>\`).
2. If Jules pushed to your repo branch: run \`git fetch origin && git pull\`.
3. Verify locally with \`git status\`, tests, and a quick smoke check before continuing.
Never assume local files changed until you have pulled or checked out the remote work.`;

export const HOPLITE_SYNC_INSTRUCTIONS = `Hoplite runs a thread either in Hoplite's cloud or on a local agent, so the sync rules depend on which target the thread used.

Cloud target — does NOT edit your local working tree. Tasks run in Hoplite sandboxes against the project's GitHub repos and produce Hoplite threads and pull requests. After a cloud thread completes:
1. If a PR URL was returned: review it, then run \`gh pr checkout <number>\` (or merge on GitHub and \`git pull origin <branch>\`).
2. If Hoplite pushed to your repo branch: run \`git fetch origin && git pull\`.
3. Verify locally with \`git status\`, tests, and a quick smoke check before continuing.

Local target — runs a local agent (Codex or Claude) against your checkout in \`direct\` or \`worktree\` workspace mode, so it edits the working tree directly. Review the diff in place; there is no PR to pull.

Live delegation into Hoplite is not wired in this release; the API key is verified in Settings.`;

export const PROVIDER_DISPLAY: Partial<Record<ProviderName, ProviderDisplayMeta>> = {
  beam: {
    label: 'Reflection AI',
    iconPath: '/provider-icons/reflection.svg',
    deployment: 'api',
    credentialUrl: 'https://platform.reflection.ai/api-keys',
    description:
      'Reflection AI text models through OpenAI-compatible Chat Completions and Models endpoints.',
  },
  commandcode: {
    label: 'Command Code',
    iconPath: '/provider-icons/commandcode-color.svg',
    deployment: 'api',
    credentialUrl: 'https://commandcode.ai/settings/keys',
    description: 'OpenAI- and Anthropic-compatible model gateway.',
  },
  tokenrouter: {
    label: 'TokenRouter',
    iconPath: '/provider-icons/tokenrouter.svg',
    deployment: 'api',
    credentialUrl: 'https://tokenrouter.ai/',
    description: 'OpenAI-compatible model gateway.',
  },
  unorouter: {
    label: 'UnoRouter',
    iconPath: '/provider-icons/unorouter-color.svg',
    deployment: 'api',
    credentialUrl: 'https://unorouter.com/en/docs/platform/quickstart',
    description: 'Open-source OpenAI-compatible gateway — one key for 200+ models.',
  },
  hundredmillionseek: {
    label: '100MillionSeek',
    iconPath: '/provider-icons/hundredmillionseek.svg',
    deployment: 'api',
    credentialUrl: 'https://100milionseek.top/',
    description:
      'OpenAI-compatible Chat Completions host. The authenticated /v1/models catalog supplies each model’s real context window (198K on the flagship), output limit, vendor price label and quota multiplier. Streaming and tool calls are live-verified. Models served on a non-chat endpoint are not listed.',
  },
  numes: {
    label: 'Numes',
    iconPath: '/provider-icons/numes.svg',
    deployment: 'api',
    credentialUrl: 'https://numes.ai/',
    description:
      'Multi-model OpenAI-compatible gateway. Its live catalog carries per-token USD pricing (input, output and cache read), real context and output limits, reasoning effort ladders, modalities and supported parameters, so the picker and billing use Numes’ own numbers rather than a table.',
  },
  ccode: {
    label: 'CCode',
    // Official pixel mark from https://ccode.si/favicon.svg.
    iconPath: '/provider-icons/ccode-color.svg',
    deployment: 'api',
    credentialUrl: 'https://app.ccode.si/keys',
    description:
      'One CCode key for its curated Claude, GPT, GLM, Kimi, Qwen and DeepSeek gateway. Koryphaios uses the OpenAI-compatible Chat Completions API; the authenticated /v1/models catalog supplies only the models the key can use, with provider-reported prices, context windows, output limits and any capability or reasoning-effort metadata the catalog publishes. External API access requires a Starter or Pro plan.',
  },
  coarena: {
    label: 'Coarena',
    iconPath: '/provider-icons/coarena.svg',
    deployment: 'api',
    credentialUrl: 'https://coarena.ai/account/api',
    description:
      'OpenAI-compatible Model API on one key. The public /models catalog supplies each model’s real context and output limits, vision/tool support and reasoning_effort ladder, so the picker uses Coarena’s own values. /credits and /limits provide the account’s real balance and daily usage for the billing view.',
  },
  crowllm: {
    label: 'CrowLLM',
    iconPath: '/provider-icons/crowllm.svg',
    deployment: 'api',
    credentialUrl: 'https://crowllm.com/keys',
    description:
      'OpenAI-compatible gateway over CrowLLM’s one key, with Anthropic- and Gemini-shaped surfaces on the same host. The public /v1/models catalog supplies the exact model ids, publishers and :free / -thinking variants, which the picker uses. The catalog publishes no context windows, output limits or per-token prices, so none are invented; only :free ids are marked free and -thinking ids expose the documented low/medium/high reasoning effort. Standard billing routes are probed when the account exposes them.',
  },
  radeon: {
    label: 'AMD Radeon Cloud',
    iconPath: '/provider-icons/radeon.svg',
    deployment: 'api',
    credentialUrl: 'https://developer.amd.com.cn/radeon/tokenfactory',
    description:
      'AMD Token Factory on Radeon Cloud: a platform-chosen open-model catalog served on Radeon GPUs through an OpenAI-compatible API (with an Anthropic-compatible /v1/messages on the same host). One rc- key covers every model, GET /v1/models is the catalog, and limits come from it rather than a table. Free daily allowance, reset at midnight Asia/Shanghai; 30 requests/min per key. China site only.',
  },
  infron: {
    label: 'Infron',
    iconPath: '/provider-icons/infron.svg',
    deployment: 'api',
    credentialUrl: 'https://infron.ai/dashboard/apiKeys',
    description:
      'Frontier and open-weight models from many labs behind one OpenAI-compatible API. Infron’s catalog supplies each model’s context window, output limit, modalities, service tiers and USD prices, and its credit balance is read from the account. Calls need credit on the account; free (:free) models also require a minimum balance. Image, video, speech and embedding models share the key but are not offered as chat models.',
  },
  runcrate: {
    label: 'Runcrate',
    iconPath: '/provider-icons/runcrate-color.png',
    deployment: 'api',
    credentialUrl: 'https://www.runcrate.ai/dashboard/keys',
    description:
      'Open and frontier open-weight models behind one OpenAI-compatible API, paid from the same balance as Runcrate GPUs. The public /v1/models catalog carries each model’s real context window, output limit, input modalities, tool/reasoning features and per-token USD prices, so the picker and cost display use Runcrate’s own numbers. Image, video, speech and embedding models share the key but are not offered as chat models. Runcrate also speaks the Anthropic Messages and OpenAI Responses shapes; Koryphaios uses Chat Completions.',
  },
  respan: {
    label: 'Respan',
    iconPath: '/provider-icons/respan.svg',
    deployment: 'api',
    credentialUrl: 'https://platform.respan.ai/platform/gateway/api-keys',
    description: 'Respan AI gateway — one key for 2000+ models with built-in observability.',
  },
  experientiallabs: {
    label: 'Experiential Labs',
    iconPath: '/provider-icons/experientiallabs-color.svg',
    deployment: 'api',
    credentialUrl: 'https://platform.experientiallabs.ai/',
    description: 'Open-source AI gateway — one key for hosted, BYOK, and local models.',
  },
  hydralabs: {
    label: 'HydraLabs',
    // Official HydraLabs emblem (hydralabs.ai/assets/hydralabs-emblem-white-smooth.svg).
    iconPath: '/provider-icons/hydralabs-color.svg',
    deployment: 'api',
    credentialUrl: 'https://platform.hydralabs.ai/api-keys',
    description:
      'Frontier and open-weight models through HydraLabs’ OpenAI-compatible API. The authenticated /v1/models catalog supplies each model’s protocols, context and output limits, input/output modalities and reasoning metadata; image-only models are not offered as chat models. Requests carry a fresh Idempotency-Key UUID, reasoning streams back as reasoning_content, and prepaid workspace credits fund calls from the platform billing view.',
  },
  tokenharbor: {
    label: 'Token Harbor',
    // Official monochrome anchor mark from tokenharbor.ai/logo.svg.
    iconPath: '/provider-icons/tokenharbor.svg',
    deployment: 'api',
    credentialUrl: 'https://tokenharbor.ai/dashboard/api-keys',
    description:
      'OpenAI- and Anthropic-compatible gateway — one thk_live_ key for GPT, Claude, Gemini, DeepSeek and more, with per-token pricing and automatic failover.',
  },
  inferhub: {
    label: 'InferHub',
    // Official InferHub hub mark (inferhub.sh/favicon.svg), shipped unmodified.
    iconPath: '/provider-icons/inferhub-color.svg',
    deployment: 'api',
    credentialUrl: 'https://inferhub.sh/app/api-keys',
    description:
      'Multi-model OpenAI-compatible gateway on one ih_ key. Models are bare failover aliases, platform/model pins, model@tier selections or inferhub/auto; context limits and reasoning ladders come from each upstream lab’s published metadata, and no per-token prices are published.',
  },
  orcarouter: {
    label: 'OrcaRouter',
    // Official OrcaRouter brand mark (www.orcarouter.ai/orca-logo-classic.png).
    iconPath: '/provider-icons/orcarouter-color.png',
    deployment: 'api',
    credentialUrl: 'https://www.orcarouter.ai/console',
    description:
      'Zero-markup OpenAI-compatible gateway on one sk-orca- key. Its public /v1/models catalog supplies context and output limits, input/output modalities, supported parameters and USD per-token prices (including cache read and optional tier tables); image, video, speech, embedding and system-one rows are excluded from the chat picker. Free -free ids and the orcarouter/free router are labelled Free. Unified reasoning_effort (low/medium/high, with minimal/max on some models) streams reasoning_content, X-OrcaRouter-Include-Cost returns the billed usage.cost_usd per turn, and /v1/tools/balance reports workspace spendable and wallet balances.',
  },
  bob: {
    label: 'IBM Bob',
    // Official IBM Bob icon (bob.ibm.com/icon.svg), shipped unmodified.
    iconPath: '/provider-icons/bob-color.svg',
    deployment: 'api',
    credentialUrl: 'https://bob.ibm.com/',
    description:
      'IBM’s coding agent on an IBM Bob API key through an OpenAI-compatible Chat Completions API. The authenticated /model/info catalog supplies exposed models, context and output limits, vision flags and any published per-token prices; premium routes expose reasoning_effort (low/medium/high) and reasoning streams as reasoning_content. Inference keys work directly; General keys also need a team ID (BOB_TEAM_ID). Billing is in Bobcoins ($0.50 each), with no API-key balance endpoint.',
  },
  gwarden: {
    label: 'Gwarden AI',
    // Official mark from gwarden.su/logo.png — the icon the vendor itself
    // declares via `<link rel="icon">`, shipped unmodified.
    iconPath: '/provider-icons/gwarden-color.png',
    deployment: 'api',
    credentialUrl: 'https://gwarden.su/dashboard',
    description:
      'Unified gateway speaking the OpenAI, Anthropic and Responses APIs on one key — 96 models across Claude, GPT, Gemini, Grok, Kimi, DeepSeek and GLM. The public /v1/models catalog reports each model’s own context and output limits.',
  },
  apinex: {
    label: 'APInex',
    // Official APInex brand mark (apinex.bond/brand/mark.png).
    iconPath: '/provider-icons/apinex-color.png',
    deployment: 'api',
    credentialUrl: 'https://apinex.bond/login',
    description:
      'OpenAI-compatible gateway on one prepaid token balance — chat models plus web research, X/Twitter and voice tools through the same key.',
  },
  digitalocean: {
    label: 'DigitalOcean Inference',
    iconPath: '/provider-icons/digitalocean.svg',
    deployment: 'api',
    credentialUrl: 'https://cloud.digitalocean.com/gen-ai/model-access-keys',
    description: 'DigitalOcean serverless inference.',
  },
  codex: {
    label: 'Codex CLI',
    iconPath: '/provider-icons/lobehub/codex.svg',
    deployment: 'local',
    credentialUrl: 'https://chatgpt.com/',
    installCommand: 'npm install -g @openai/codex',
    description:
      'Use an existing login from the local `codex` CLI. This is separate from Koryphaios-managed ChatGPT sign-in.',
  },
  'codex-auth': {
    label: 'OpenAI Codex',
    iconPath: '/provider-icons/lobehub/codex.svg',
    deployment: 'local',
    credentialUrl: 'https://chatgpt.com/',
    description:
      'Sign in with ChatGPT. The official local Codex app-server owns OAuth, refreshes, and subscription access.',
  },
  claude: {
    credentialUrl: 'https://claude.ai/',
    installCommand: 'npm install -g @anthropic-ai/claude-code',
  },
  google: {
    label: 'Google',
    iconPath: '/provider-icons/lobehub/google.svg',
    deployment: 'api',
    credentialUrl: 'https://aistudio.google.com/apikey',
    description:
      'Direct Google Gemini API. Uses only GOOGLE_API_KEY; it does not use AI Studio, Vertex AI, gcloud, or Jules credentials.',
  },
  kimicode: {
    label: 'Kimi Code',
    iconPath: '/provider-icons/lobehub/kimi-color.svg',
    deployment: 'api',
    description:
      'Sign in with your Kimi account via the official OAuth device flow. Koryphaios stores only a local session marker and refreshes tokens automatically — no API key entry.',
  },
  grok: {
    label: 'Grok Build',
    iconPath: '/provider-icons/lobehub/grok.svg',
    deployment: 'local',
    credentialUrl: 'https://x.ai/',
    installCommand: 'npm install -g @xai-org/grok-cli',
    description:
      'CLI only. Runs the official grok CLI on your machine. Install grok, run "grok login", then click Auth — no API key or token entry needed.',
  },
  opencode: {
    label: 'OpenCode',
    iconPath: '/provider-icons/lobehub/opencode.svg',
    deployment: 'local',
    credentialUrl: 'https://opencode.ai/auth',
    installCommand: 'curl -fsSL https://opencode.ai/install | bash',
    description:
      'CLI only. Runs the official opencode CLI on your machine over ACP. Install opencode, run "opencode auth login", then click Auth — credentials stay in the CLI. Models and context windows come from the CLI\'s own authenticated catalog; host actions run through Koryphaios\'s approval-gated tool bridge.',
  },
  codebuddy: {
    label: 'CodeBuddy',
    // The official CodeBuddy brand mark, copied from the installed CLI package.
    iconPath: '/provider-icons/codebuddy-color.png',
    deployment: 'local',
    credentialUrl: 'https://cnb.cool/codebuddy',
    installCommand: 'npm install -g @tencent-ai/codebuddy-code',
    description:
      "Runs Tencent's official CodeBuddy CLI harness with your CLI login. Credentials stay CLI-owned; the model catalog comes from the installed CLI product files.",
  },
  cohere: {
    label: 'Cohere',
    iconPath: '/provider-icons/lobehub/cohere.svg',
    deployment: 'api',
    credentialUrl: 'https://dashboard.cohere.com/api-keys',
    description:
      'API model via OpenAI-compatible compatibility endpoint (set API key, then verify connection).',
  },
  antigravity: {
    label: 'Antigravity',
    iconPath: '/provider-icons/lobehub/antigravity.svg',
    deployment: 'local',
    credentialUrl: 'https://antigravity.google/',
    description:
      'CLI only. Runs the official agy CLI on your machine. Install agy, run "agy login", then click Auth — credentials stay in the CLI. ' +
      'Native shell, file writes, and web tools are denied by Koryphaios; all host actions run through its approval-gated tool bridge.',
  },
  cursor: {
    label: 'Cursor',
    iconPath: '/provider-icons/lobehub/cursor.svg',
    deployment: 'local',
    credentialUrl: 'https://cursor.com/cli',
    installCommand: 'curl -fsSL https://cursor.com/install | bash',
    description:
      'CLI only. Runs the official cursor-agent CLI on your machine. Install cursor-agent and run "cursor-agent login" — no API key needed.',
  },
  qoder: {
    label: 'Qoder',
    iconPath: '/provider-icons/lobehub/qoder.svg',
    deployment: 'local',
    credentialUrl: 'https://qoder.com/account/integrations',
    installCommand: 'curl -fsSL https://qoder.com/install | bash',
    description:
      "CLI only. Runs Alibaba's official qodercli harness in headless stream-json mode. Install qodercli and sign in with /login, or set QODER_PERSONAL_ACCESS_TOKEN — no generic API key needed.",
  },
  hermes: {
    label: 'Hermes Agent',
    iconPath: '/provider-icons/lobehub/nousresearch.svg',
    deployment: 'local',
    credentialUrl: 'https://portal.nousresearch.com/',
    installCommand:
      'curl -fsSL https://raw.githubusercontent.com/NousResearch/hermes-agent/main/scripts/install.sh | bash',
    description:
      'CLI only. Runs Nous Research\'s hermes agent harness in stream-json mode. Install the hermes CLI and run "hermes setup --portal" (or configure ~/.hermes/config.yaml). Reasoning is not part of its event protocol.',
  },
  ...(Object.fromEntries(
    BUILTIN_ACP_CLI_SPECS.map((spec) => [
      spec.provider,
      {
        label: spec.label,
        iconPath: `/provider-icons/${spec.provider}-color.svg`,
        deployment: 'local' as const,
        credentialUrl: spec.credentialUrl ?? spec.docsUrl,
        ...(spec.installCommand && { installCommand: spec.installCommand }),
        description: spec.description,
      },
    ]),
  ) as Partial<Record<ProviderName, ProviderDisplayMeta>>),
  devin: {
    label: 'Devin',
    iconPath: '/provider-icons/lobehub/windsurf.svg',
    deployment: 'local',
    credentialUrl: 'https://docs.devin.ai/',
    installCommand: 'curl -fsSL https://cli.devin.ai/install.sh | bash',
    description:
      'CLI only. Runs Cognition\'s official devin CLI on your machine. Install devin and run "devin auth login" — no API key needed.',
  },
  aistudio: {
    label: 'Google AI Studio',
    iconPath: '/provider-icons/lobehub/aistudio.svg',
    deployment: 'api',
    credentialUrl: 'https://aistudio.google.com/apikey',
    description:
      'Google AI Studio — paste your Gemini API key (aistudio.google.com/apikey). Direct Gemini API, no gcloud sign-in.',
  },
  vertexai: {
    label: 'Vertex AI',
    iconPath: '/provider-icons/lobehub/vertexai.svg',
    deployment: 'api',
    credentialUrl: 'https://console.cloud.google.com/vertex-ai',
    description:
      'Google Cloud Vertex AI. Uses GOOGLE_VERTEX_AI_API_KEY with your GCP project and location; it is not the Google or AI Studio provider.',
  },
  azure: {
    label: 'Azure OpenAI',
    iconPath: '/provider-icons/lobehub/azure.svg',
    deployment: 'api',
    credentialUrl: 'https://portal.azure.com/',
    description:
      'Azure OpenAI inference requires your resource endpoint, credential, and explicit deployment name. Base model catalog IDs are not runnable deployment names.',
  },
  azurecognitive: {
    label: 'Azure Cognitive',
    iconPath: '/provider-icons/lobehub/azure.svg',
    deployment: 'api',
    credentialUrl: 'https://portal.azure.com/',
    description:
      'Azure-hosted OpenAI inference requires your resource endpoint, credential, and explicit deployment name. Catalog model IDs are not inferred as deployments.',
  },
  bedrock: {
    label: 'AWS Bedrock',
    iconPath: '/provider-icons/lobehub/bedrock-color.svg',
    deployment: 'api',
    credentialUrl: 'https://console.aws.amazon.com/bedrock/',
    description:
      'Anthropic Claude models on Amazon Bedrock only. A successful regional catalog check is reported as detected catalog access; InvokeModel permission, model entitlement, quota, and runtime inference remain unverified until a request succeeds.',
  },
  'github-models': {
    label: 'GitHub Models',
    iconPath: '/provider-icons/lobehub/github.svg',
    deployment: 'api',
    credentialUrl: 'https://github.com/settings/tokens',
    description:
      'GitHub Models inference. Verification queries the official models.github.ai catalog; a saved token alone is only detected, not verified.',
  },
  gitlab: {
    label: 'GitLab Duo',
    iconPath: '/provider-icons/gitlab-color.svg',
    deployment: 'api',
    credentialUrl: 'https://gitlab.com/-/user_settings/personal_access_tokens',
    description:
      "GitLab Duo's chat API (POST /api/v4/chat/completions) with a personal access token carrying the `api` or `ai_features` scope. Answers arrive as one non-streamed body and GitLab picks the model. gitlab.com serves this endpoint to GitLab team members only; self-managed needs the access_rest_chat feature flag and a seat with Duo access.",
  },
  sapai: {
    label: 'SAP AI Core',
    iconPath: '/provider-icons/sapai-color.svg',
    deployment: 'api',
    credentialUrl: 'https://cockpit.btp.cloud.sap/',
    description:
      'SAP AI Core requires a service-key OAuth exchange, AI resource group, and explicit running deployment ID. Service-key JSON is never sent as a bearer token.',
  },
  // No `description`: the card shows only the name and the API key input.
  // The integration facts (OpenAI-compatible base, the three catalog
  // endpoints, first-party + models.dev reasoning ladders) are documented on
  // backend/src/providers/cline.ts.
  cline: {
    label: 'Cline',
    iconPath: '/provider-icons/lobehub/cline.svg',
    deployment: 'api',
    credentialUrl: 'https://app.cline.bot/settings/api-keys',
  },
  freebuff: {
    label: 'Freebuff (Experimental)',
    iconPath: '/provider-icons/lobehub/codebuff.svg',
    deployment: 'local',
    credentialUrl: 'https://www.codebuff.com/',
    installCommand: 'npm install -g freebuff',
    description:
      'Runs the real Freebuff TUI in a tmux PTY. Native tools are confined to a disposable bubblewrap checkout; the real project is available through Koryphaios\u2019s authenticated MCP tool bridge. Login remains owned by `freebuff login`.',
  },
  codebuff: {
    label: 'Codebuff API',
    iconPath: '/provider-icons/lobehub/codebuff.svg',
    deployment: 'api',
    credentialUrl: 'https://www.codebuff.com/api-keys',
    description:
      'Official @codebuff/sdk provider using your Codebuff API key and the documented Codebuff base agent. SDK filesystem and terminal tools route through Koryphaios permissions.',
  },
  kilocode: {
    label: 'Kilo Code',
    iconPath: '/provider-icons/lobehub/kilocode.svg',
    deployment: 'api',
    credentialUrl: 'https://app.kilo.ai',
    description:
      'Kilo AI Gateway — one API key for hundreds of OpenAI-compatible models. Add your key from app.kilo.ai. BYOK provider keys are configured on the Kilo dashboard.',
  },
  jules: {
    label: 'Google Jules',
    iconPath: '/provider-icons/jules.svg',
    deployment: 'cloud',
    description:
      'Cloud async coding agent (API only). Tasks run on remote Google VMs and land on GitHub first — pull or checkout PRs to sync locally.',
    managerHint: JULES_SYNC_INSTRUCTIONS,
  },
  hoplite: {
    label: 'Hoplite',
    iconPath: '/provider-icons/hoplite.svg',
    // Hoplite threads run in Hoplite cloud sandboxes *or* on a local agent
    // (`executionTarget.kind: 'local'`, provider codex|claude), so the provider
    // is genuinely hybrid rather than cloud-only.
    deployment: 'hybrid',
    credentialUrl: 'https://app.hoplite.sh/',
    description:
      'Cloud + local async coding agent (hoplite.sh). A thread runs either in Hoplite cloud sandboxes against your GitHub repos — producing threads and pull requests — or on a local Codex/Claude agent in direct or worktree workspace mode. Model, reasoning effort, and fast tier are chosen per thread. The organization API key is verified in Settings; live delegation is not wired in this release.',
    managerHint: HOPLITE_SYNC_INSTRUCTIONS,
  },
  poe: {
    label: 'Poe',
    iconPath: '/provider-icons/lobehub/poe-color.svg',
    deployment: 'api',
    credentialUrl: 'https://poe.com/api_key',
    description:
      'Poe API gateway. Paste an API key from poe.com/api_key; Koryphaios sends it only to https://api.poe.com/v1.',
  },
  notion: {
    label: 'Notion',
    iconPath: '/provider-icons/lobehub/notion.svg',
    deployment: 'api',
    credentialUrl: 'https://developers.notion.com/guides/get-started/personal-access-tokens',
    description:
      'Notion Agent APIs. Connect with a Personal Access Token (PAT) from the Notion Developer portal to chat with the Custom Agents your token can reach.',
  },
  workbuddy: {
    label: 'WorkBuddy',
    iconPath: '/provider-icons/workbuddy-color.png',
    deployment: 'api',
    description:
      'Work Buddy (workbuddy.ai) API keys are issued by Tencent TokenHub. Koryphaios sends the key only to https://tokenhub-intl.tencentcloudmaas.com/v1. Create a key at https://console.cloud.tencent.com/tokenhub/apikey.',
    credentialUrl: 'https://console.cloud.tencent.com/tokenhub/apikey',
  },
  'workbuddy-desktop': {
    label: 'WorkBuddy Desktop',
    // The official WorkBuddy brand mark — shared with the WorkBuddy cloud
    // provider so both surfaces read as the same product, but the label is
    // distinct ("WorkBuddy Desktop" vs "WorkBuddy") to avoid confusion.
    iconPath: '/provider-icons/workbuddy-color.png',
    deployment: 'local',
    description:
      'Runs the WorkBuddy AI desktop app installed on this machine. That is the ' +
      'entire setup: no API key, no token, no login step. Koryphaios hosts the ' +
      'runtime inside the running app so turns inherit its sign-in and limits, ' +
      'and falls back to the bundled runtime when the app is closed. ' +
      'WORKBUDDY_DESKTOP_APP_PATH is only needed for a non-standard install location.',
    managerHint:
      'Install WorkBuddy AI and it is ready. kory__ MCP tools (context, notes, ' +
      'delegation) are injected into every turn automatically.',
  },
  'freecode-desktop': {
    label: 'Freecode Desktop',
    deployment: 'local',
    description:
      'Hooks directly into the Freecode desktop app installed on this machine — NOT the CLI. ' +
      'Runs the desktop app’s bundled runtime.mjs and OpenCode v2 engine headless (no window ' +
      'needed), reusing one warm server for fast turns, the full funded model catalog, ' +
      '200k/32k limits, and live daily /usage quota telemetry.',
    credentialUrl: 'https://freecode.sh/download',
    managerHint:
      'Download the Freecode desktop app at https://freecode.sh/download, sign in once, and click Check.',
  },
  'deepai-code': {
    label: 'DeepAI Code',
    deployment: 'local',
    description:
      'Hooks directly into the DeepAI Code desktop app installed on this machine — NOT a cloud API key. ' +
      'Runs the installed app and its CLI shim headless, reading the 37-model catalog (free 0-theos models ' +
      'plus paid models) from the app-owned caches/deepai.json cache. Sign in once inside the DeepAI Code ' +
      'app; Koryphaios never copies, reads, or asks for your credentials.',
    managerHint:
      'Install the DeepAI Code desktop app, sign in once inside the app (no credential copying), and click Check.',
  },
  capy: {
    label: 'Capy',
    // Capy exposes no raw inference endpoint — only cloud-agent threads that
    // run Capy's own tools. Text-only thread turns work; Koryphaios tool
    // turns are refused honestly by the provider (never silently swapped).
    deployment: 'api',
    iconPath: '/provider-icons/capy-color.svg',
    description:
      'Uses your own capy_… API key (minted in Capy under Settings → API) to run text-only ' +
      'conversations in Capy cloud threads. Capy has no raw inference API and no way to run ' +
      'Koryphaios tools — its threads always use Capy’s built-in tools — so tool-using turns ' +
      'are refused with an explanation rather than silently substituted. The free "-ads" ' +
      'models are web/desktop-only and are refused by Capy’s API, so they are not listed here. ' +
      'Per-token prices are not published by Capy’s API, so they are shown as unknown rather than guessed.',
    credentialUrl: 'https://docs.capy.ai/api-reference/authentication',
    managerHint:
      'Mint a capy_… API key in Capy → Settings → API and paste it here (service user + spend cap recommended).',
  },
  autoclaw: {
    label: 'AutoClaw',
    iconPath: '/provider-icons/autoclaw.svg',
    deployment: 'api',
    description:
      'Connects Koryphaios to the AutoClaw (Z.ai) desktop app installed on this machine: an OpenAI-compatible gateway bound to loopback at http://127.0.0.1:18789/v1. Paste the gateway bearer token from ~/.openclaw-autoclaw/.gateway-token (or copy it from the AutoClaw app).',
  },
  // Website key pages for API providers whose credentials are created on the
  // provider's own site. Labels keep their generated values; these entries
  // only attach the official key-management URL surfaced in Settings.
  anthropic: {
    credentialUrl: 'https://console.anthropic.com/settings/keys',
  },
  openai: {
    credentialUrl: 'https://platform.openai.com/api-keys',
  },
  xai: {
    credentialUrl: 'https://console.x.ai/',
  },
  openrouter: {
    credentialUrl: 'https://openrouter.ai/settings/keys',
  },
  groq: {
    credentialUrl: 'https://console.groq.com/keys',
  },
  ollamacloud: {
    credentialUrl: 'https://ollama.com/settings/keys',
  },
  deepseek: {
    credentialUrl: 'https://platform.deepseek.com/api_keys',
  },
  minimax: {
    credentialUrl: 'https://platform.minimax.io/user-center/basic-information/interface-key',
  },
  moonshot: {
    credentialUrl: 'https://platform.moonshot.ai/console/api-keys',
  },
  cortecs: {
    credentialUrl: 'https://cortecs.ai/',
  },
  modelscope: {
    credentialUrl: 'https://modelscope.cn/my/myaccesstoken',
  },
  cerebras: {
    credentialUrl: 'https://cloud.cerebras.ai/platform/',
  },
  fireworks: {
    credentialUrl: 'https://fireworks.ai/account/api-keys',
  },
  deepinfra: {
    credentialUrl: 'https://deepinfra.com/dash/api_keys',
  },
  ionet: {
    credentialUrl: 'https://io.net/',
  },
  hyperbolic: {
    credentialUrl: 'https://app.hyperbolic.xyz/settings',
  },
  huggingface: {
    credentialUrl: 'https://huggingface.co/settings/tokens',
  },
  modal: {
    credentialUrl: 'https://modal.com/settings',
  },
  cloudflare: {
    credentialUrl: 'https://dash.cloudflare.com/profile/api-tokens',
  },
  vercel: {
    credentialUrl: 'https://vercel.com/dashboard',
  },
  baseten: {
    credentialUrl: 'https://app.baseten.co/settings/api_keys',
  },
  helicone: {
    credentialUrl: 'https://us.helicone.ai/settings/api-keys',
  },
  portkey: {
    credentialUrl: 'https://app.portkey.ai/api-keys',
  },
  scaleway: {
    credentialUrl: 'https://console.scaleway.com/iam/api-keys',
  },
  ovhcloud: {
    credentialUrl: 'https://www.ovh.com/manager/',
  },
  stackit: {
    credentialUrl: 'https://portal.stackit.cloud/',
  },
  nebius: {
    credentialUrl: 'https://studio.nebius.com/settings/api-keys',
  },
  togetherai: {
    credentialUrl: 'https://api.together.xyz/settings/api-keys',
  },
  venice: {
    credentialUrl: 'https://venice.ai/settings/api',
  },
  zenmux: {
    credentialUrl: 'https://zenmux.ai/',
  },
  opencodezen: {
    credentialUrl: 'https://opencode.ai/auth',
  },
  opencodego: {
    credentialUrl: 'https://opencode.ai/auth',
  },
  '302ai': {
    credentialUrl: 'https://302.ai/',
  },
  mistral: {
    credentialUrl: 'https://console.mistral.ai/api-keys',
  },
  fal: {
    credentialUrl: 'https://fal.ai/dashboard/keys',
  },
  elevenlabs: {
    credentialUrl: 'https://elevenlabs.io/app/settings/api-keys',
  },
  deepgram: {
    credentialUrl: 'https://console.deepgram.com/',
  },
  gladia: {
    credentialUrl: 'https://app.gladia.io/',
  },
  assemblyai: {
    credentialUrl: 'https://www.assemblyai.com/app/account',
  },
  nvidia: {
    credentialUrl: 'https://build.nvidia.com/settings/api-keys',
  },
  friendli: {
    credentialUrl: 'https://suite.friendli.ai/',
  },
  mixedbread: {
    credentialUrl: 'https://www.platform.mixedbread.com/platform?next=api-keys',
  },
  blackforestlabs: {
    credentialUrl: 'https://api.bfl.ml/',
  },
  'novita-ai': {
    credentialUrl: 'https://novita.ai/settings/key-management',
  },
  upstage: {
    credentialUrl: 'https://console.upstage.ai/api-keys',
  },
  siliconflow: {
    credentialUrl: 'https://cloud.siliconflow.cn/account/ak',
  },
  abacus: {
    credentialUrl: 'https://apps.abacus.ai/chatllm/?appId=appllm_engineer',
  },
  llama: {
    credentialUrl: 'https://llama.developer.meta.com/api-keys',
  },
  vultr: {
    credentialUrl: 'https://my.vultr.com/settings/#settingsapi',
  },
  wandb: {
    credentialUrl: 'https://wandb.ai/authorize',
  },
  requesty: {
    credentialUrl: 'https://app.requesty.ai/api-keys',
  },
  inference: {
    credentialUrl: 'https://inference.net/',
  },
  submodel: {
    credentialUrl: 'https://submodel.ai/',
  },
  synthetic: {
    credentialUrl: 'https://synthetic.new/settings/api-keys',
  },
  moark: {
    credentialUrl: 'https://moark.com/',
  },
  qwen: {
    credentialUrl: 'https://bailian.console.aliyun.com/',
  },
  zai: {
    credentialUrl: 'https://z.ai/manage-apikey/apikey-list',
  },
  perplexity: {
    credentialUrl: 'https://www.perplexity.ai/api',
  },
  stepfun: {
    credentialUrl: 'https://platform.stepfun.com/',
  },

  // Dedicated capability providers: these have no chat-completions contract,
  // so they are configured and verified through their own adapters and appear
  // in the surface matching their API rather than in the chat picker.
  replicate: {
    label: 'Replicate',
    iconPath: '/provider-icons/lobehub/replicate.svg',
    deployment: 'api',
    credentialUrl: 'https://replicate.com/account/api-tokens',
    description: 'Runs image, video, audio, and embedding models through the predictions API.',
    managerHint:
      'Replicate generates media asynchronously. For image or video requests call the Koryphaios image or video route rather than expecting a chat completion.',
  },
  luma: {
    label: 'Luma',
    iconPath: '/provider-icons/lobehub/luma.svg',
    deployment: 'api',
    credentialUrl: 'https://platform.lumalabs.ai/',
    description: 'Dream Machine video and image generation through asynchronous generation jobs.',
    managerHint:
      'Luma generations are asynchronous and can take minutes. Submit the job and let the video route poll it rather than blocking a turn.',
  },
  klingai: {
    label: 'Kling AI',
    iconPath: '/provider-icons/lobehub/kling.svg',
    deployment: 'api',
    credentialUrl: 'https://kling.ai/dev',
    description: 'Kling AI text-to-video, image-to-video, and image generation tasks.',
    managerHint:
      'Kling video tasks are asynchronous and billed per task. Use the video route and expect a multi-minute wait.',
  },
  prodia: {
    label: 'Prodia',
    deployment: 'api',
    credentialUrl: 'https://app.prodia.com/dashboard/api-tokens',
    description: 'FLUX, SDXL, Gemini, Recraft, and Wan inference through the unified job endpoint.',
  },
  lmnt: {
    label: 'LMNT',
    deployment: 'api',
    credentialUrl: 'https://lmnt.com/settings',
    description: 'Low-latency speech synthesis with voice cloning across 31 languages.',
  },
  voyageai: {
    label: 'Voyage AI',
    iconPath: '/provider-icons/lobehub/voyage.svg',
    deployment: 'api',
    credentialUrl: 'https://dashboard.voyageai.com/api-keys',
    description: 'Embeddings and rerankers that back semantic memory retrieval.',
  },
  mem0: {
    label: 'Mem0',
    deployment: 'cloud',
    credentialUrl: 'https://app.mem0.ai/dashboard/api-keys',
    description: 'Managed long-term memory that survives across machines and restarts.',
  },
  letta: {
    label: 'Letta',
    iconPath: '/provider-icons/letta.svg',
    deployment: 'cloud',
    credentialUrl: 'https://app.letta.com/api-keys',
    description: 'Stateful agents with archival memory blocks and searchable passages.',
  },
};

export function getProviderDisplay(name: ProviderName): ProviderDisplayMeta | undefined {
  return PROVIDER_DISPLAY[name];
}
