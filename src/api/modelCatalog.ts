import {
  AccountPlan,
  ComputeMode,
  PerplexityModelsConfigSnapshot,
  PerplexityRequestMode,
  PerplexitySearchMode,
  QuotaBucket,
} from './types';
import { normalizeModelsConfigPayload } from './modelsConfigFetcher';
import bundledModelsConfig from './bundledModelsConfig.json';

export interface ComputeRouteCandidate {
  searchMode: PerplexitySearchMode;
  requestMode: PerplexityRequestMode;
  modelId?: string;
}

export interface ComputeModeOption {
  id: ComputeMode;
  label: string;
  shortLabel: string;
  description: string;
  searchMode: PerplexitySearchMode;
  requestMode: PerplexityRequestMode;
  quotaBucket: QuotaBucket;
  requiredPlan: AccountPlan;
  defaultModelId?: string;
  harnessEffort?: string;
  fallbackRoutes: ComputeRouteCandidate[];
}

export const COMPUTE_MODES: ComputeModeOption[] = [
  {
    id: 'search',
    label: 'Search (Standard)',
    shortLabel: 'Search',
    description: 'Standard Perplexity model query with optional Thinking and web search.',
    searchMode: 'search',
    requestMode: 'COPILOT',
    quotaBucket: 'pro_search',
    requiredPlan: 'free',
    fallbackRoutes: [{ searchMode: 'search', requestMode: 'COPILOT' }],
  },
  {
    id: 'computer',
    label: 'Computer (Auto)',
    shortLabel: 'Computer',
    description: 'Perplexity Computer (ASI) compute mode using the ASI variant of your selected model.',
    searchMode: 'asi',
    requestMode: 'ASI',
    quotaBucket: 'computer',
    requiredPlan: 'max',
    defaultModelId: 'pplx_asi',
    fallbackRoutes: [
      { searchMode: 'asi', requestMode: 'ASI' },
      { searchMode: 'browser_agent', requestMode: 'ASI', modelId: 'comet_browser_agent' },
      { searchMode: 'search', requestMode: 'COPILOT' },
    ],
  },
  {
    id: 'light',
    label: 'Compute · Light',
    shortLabel: 'Light',
    description: 'Perplexity Computer harness preset (Claude Sonnet 5.5 · medium effort).',
    searchMode: 'asi',
    requestMode: 'ASI',
    quotaBucket: 'computer',
    requiredPlan: 'max',
    defaultModelId: 'pplx_asi_sonnet',
    harnessEffort: 'medium',
    fallbackRoutes: [
      { searchMode: 'asi', requestMode: 'ASI', modelId: 'pplx_asi_sonnet' },
      { searchMode: 'browser_agent', requestMode: 'ASI', modelId: 'comet_browser_agent_sonnet' },
      { searchMode: 'search', requestMode: 'COPILOT', modelId: 'claude55sonnet' },
    ],
  },
  {
    id: 'standard',
    label: 'Compute · Standard',
    shortLabel: 'Standard',
    description: 'Perplexity Computer harness preset (Claude Opus 5.5 · medium effort).',
    searchMode: 'asi',
    requestMode: 'ASI',
    quotaBucket: 'computer',
    requiredPlan: 'max',
    defaultModelId: 'pplx_asi_opus',
    harnessEffort: 'medium',
    fallbackRoutes: [
      { searchMode: 'asi', requestMode: 'ASI', modelId: 'pplx_asi_opus' },
      { searchMode: 'browser_agent', requestMode: 'ASI', modelId: 'comet_browser_agent_opus' },
      { searchMode: 'search', requestMode: 'COPILOT', modelId: 'claude55opus' },
    ],
  },
  {
    id: 'high',
    label: 'Compute · High',
    shortLabel: 'High',
    description: 'Perplexity Computer harness preset (GPT-6.2 Astra · medium effort).',
    searchMode: 'asi',
    requestMode: 'ASI',
    quotaBucket: 'computer',
    requiredPlan: 'max',
    defaultModelId: 'pplx_asi_gpt_6_2_astra',
    harnessEffort: 'medium',
    fallbackRoutes: [
      { searchMode: 'asi', requestMode: 'ASI', modelId: 'pplx_asi_gpt_6_2_astra' },
      { searchMode: 'browser_agent', requestMode: 'ASI', modelId: 'comet_browser_agent' },
      { searchMode: 'search', requestMode: 'COPILOT', modelId: 'gpt6_2_astra' },
    ],
  },
  {
    id: 'ultra',
    label: 'Compute · Ultra',
    shortLabel: 'Ultra',
    description: 'Perplexity Computer harness preset (Claude Fable 5.2 · high effort).',
    searchMode: 'asi',
    requestMode: 'ASI',
    quotaBucket: 'computer',
    requiredPlan: 'max',
    defaultModelId: 'pplx_asi_fable_5',
    harnessEffort: 'high',
    fallbackRoutes: [
      { searchMode: 'asi', requestMode: 'ASI', modelId: 'pplx_asi_fable_5' },
      { searchMode: 'browser_agent', requestMode: 'ASI', modelId: 'comet_browser_agent_opus' },
      { searchMode: 'search', requestMode: 'COPILOT', modelId: 'claudefable52' },
    ],
  },
  {
    id: 'research',
    label: 'Deep Research',
    shortLabel: 'Research',
    description: 'Perplexity Deep Research mode for multi-step investigation and synthesis.',
    searchMode: 'research',
    requestMode: 'COPILOT',
    quotaBucket: 'research',
    requiredPlan: 'pro',
    defaultModelId: 'pplx_alpha',
    fallbackRoutes: [
      { searchMode: 'research', requestMode: 'COPILOT' },
      { searchMode: 'search', requestMode: 'COPILOT' },
    ],
  },
  {
    id: 'agentic_research',
    label: 'Agentic Research',
    shortLabel: 'Agentic Research',
    description: 'Multi-model agentic research synthesis on Perplexity Max.',
    searchMode: 'agentic_research',
    requestMode: 'COPILOT',
    quotaBucket: 'agentic_research',
    requiredPlan: 'max',
    defaultModelId: 'pplx_agentic_research',
    fallbackRoutes: [
      { searchMode: 'agentic_research', requestMode: 'COPILOT', modelId: 'pplx_agentic_research' },
      { searchMode: 'research', requestMode: 'COPILOT', modelId: 'pplx_alpha' },
      { searchMode: 'search', requestMode: 'COPILOT' },
    ],
  },
  {
    id: 'labs',
    label: 'Labs (Studio)',
    shortLabel: 'Labs',
    description: 'Perplexity Labs / Studio mode for creating files, apps, and structured artifacts.',
    searchMode: 'studio',
    requestMode: 'COPILOT',
    quotaBucket: 'labs',
    requiredPlan: 'pro',
    defaultModelId: 'pplx_beta',
    fallbackRoutes: [
      { searchMode: 'studio', requestMode: 'COPILOT' },
      { searchMode: 'search', requestMode: 'COPILOT' },
    ],
  },
];

export function normalizeComputeMode(value?: string | null): ComputeMode {
  const token = (value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  switch (token) {
    case 'computer':
    case 'compute':
    case 'asi':
    case 'pplx_asi':
      return 'computer';
    case 'light':
    case 'compute_light':
    case 'computer_light':
      return 'light';
    case 'standard':
    case 'compute_standard':
    case 'computer_standard':
      return 'standard';
    case 'high':
    case 'compute_high':
    case 'computer_high':
      return 'high';
    case 'ultra':
    case 'compute_ultra':
    case 'computer_ultra':
    case 'max':
      return 'ultra';
    case 'research':
    case 'deep_research':
      return 'research';
    case 'agentic_research':
    case 'agentic':
      return 'agentic_research';
    case 'labs':
    case 'studio':
      return 'labs';
    case 'search':
    case 'default':
    case 'auto':
    default:
      return 'search';
  }
}

export function isValidComputeModeInput(value: string): boolean {
  const token = value.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return [
    'search', 'default', 'auto',
    'computer', 'compute', 'asi', 'pplx_asi',
    'light', 'compute_light', 'computer_light',
    'standard', 'compute_standard', 'computer_standard',
    'high', 'compute_high', 'computer_high',
    'ultra', 'compute_ultra', 'computer_ultra', 'max',
    'research', 'deep_research',
    'agentic_research', 'agentic',
    'labs', 'studio',
  ].includes(token);
}

export function getComputeModeOption(mode?: string | null): ComputeModeOption {
  const normalized = normalizeComputeMode(mode);
  return COMPUTE_MODES.find((entry) => entry.id === normalized) || COMPUTE_MODES[0];
}

const CHAT_TO_ASI_MODEL_MAP: Record<string, string> = {
  turbo: 'pplx_asi',
  gpt6_2_sol: 'pplx_asi_gpt_6_2_sol',
  gpt6_2_sol_thinking: 'pplx_asi_gpt_6_2_sol',
  gpt6_1_sol: 'pplx_asi_gpt_6_1_sol',
  gpt6_1_sol_thinking: 'pplx_asi_gpt_6_1_sol',
  gpt6_2_astra: 'pplx_asi_gpt_6_2_astra',
  gpt6_2_astra_thinking: 'pplx_asi_gpt_6_2_astra',
  gpt6_astra: 'pplx_asi_astra',
  gpt6_astra_thinking: 'pplx_asi_astra',
  gemini4carbon: 'pplx_asi_gemini_4_carbon',
  gemini4carbonthinking: 'pplx_asi_gemini_4_carbon',
  geminineon: 'pplx_asi_gemini_neon',
  geminineonthinking: 'pplx_asi_gemini_neon',
  gemini4argon: 'pplx_asi_gemini_4_argon',
  gemini4argonthinking: 'pplx_asi_gemini_4_argon',
  gemini38flash: 'pplx_asi_gemini_3_8_flash',
  gemini38flashthinking: 'pplx_asi_gemini_3_8_flash',
  claude55sonnet: 'pplx_asi_sonnet',
  claude55sonnetthinking: 'pplx_asi_sonnet',
  claude55opus: 'pplx_asi_opus',
  claude55opusthinking: 'pplx_asi_opus',
  claudefable52: 'pplx_asi_fable_5',
  claudefable52thinking: 'pplx_asi_fable_5',
  claudefable51: 'pplx_asi_fable_5',
  claudefable51thinking: 'pplx_asi_fable_5',
  kimik3thinking: 'pplx_asi_kimi_k3',
  glm_5_3_thinking: 'pplx_asi_glm',
  grok47: 'pplx_asi_grok',
  grok47thinking: 'pplx_asi_grok',
};

const ASI_TO_CHAT_MODEL_MAP: Record<string, string> = {
  pplx_asi: 'turbo',
  pplx_asi_gpt_6_2_sol: 'gpt6_2_sol',
  pplx_asi_gpt_6_1_sol: 'gpt6_1_sol',
  pplx_asi_gpt_6_1_sol_fast: 'gpt6_1_sol',
  pplx_asi_gpt_6_1_sol_ultrafast: 'gpt6_1_sol',
  pplx_asi_gpt_6_2_astra: 'gpt6_2_astra',
  pplx_asi_astra: 'gpt6_astra',
  pplx_asi_astra_fast: 'gpt6_astra',
  pplx_asi_astra_ultrafast: 'gpt6_astra',
  pplx_asi_gemini_4_carbon: 'gemini4carbon',
  pplx_asi_gemini_neon: 'geminineon',
  pplx_asi_gemini_4_argon: 'gemini4argon',
  pplx_asi_gemini_3_8_flash: 'gemini38flash',
  pplx_asi_sonnet: 'claude55sonnet',
  pplx_asi_opus: 'claude55opus',
  pplx_asi_opus_fast: 'claude55opus',
  pplx_asi_fable_5: 'claudefable52',
  pplx_asi_kimi_k3: 'kimik3thinking',
  pplx_asi_glm: 'glm_5_3_thinking',
  pplx_asi_glm_5_3: 'glm_5_3_thinking',
  pplx_asi_grok: 'grok47',
  pplx_asi_deepseek_v4_pro: 'turbo',
};

export function mapModelToComputerModel(modelId: string): string {
  const trimmed = modelId.trim();
  if (trimmed.startsWith('pplx_asi')) {
    return trimmed;
  }
  const base = getBaseModelId(trimmed);
  return CHAT_TO_ASI_MODEL_MAP[trimmed] || CHAT_TO_ASI_MODEL_MAP[base] || 'pplx_asi';
}

export function mapComputerModelToSearchModel(modelId: string, thinking = false): string {
  const trimmed = modelId.trim();
  const mapped = ASI_TO_CHAT_MODEL_MAP[trimmed];
  if (mapped) {
    return getResolvedModelId(mapped, thinking);
  }
  if (trimmed === 'pplx_alpha' || trimmed === 'pplx_agentic_research' || trimmed === 'pplx_beta' || trimmed.startsWith('comet_browser_agent')) {
    return 'turbo';
  }
  return getResolvedModelId(trimmed, thinking);
}

export function resolveComputeRoute(
  baseModelId: string,
  thinking: boolean,
  computeMode?: string | null
): {
  computeMode: ComputeMode;
  modelId: string;
  fallbackSearchModelId: string;
  searchMode: PerplexitySearchMode;
  requestMode: PerplexityRequestMode;
  quotaBucket: QuotaBucket;
  requiredPlan: AccountPlan;
} {
  const modeOption = getComputeModeOption(computeMode);
  const catalogModel = getModelById(baseModelId);

  // If computeMode is 'search' (default), check if the user explicitly picked a non-search model (e.g. pplx_asi_*, pplx_alpha, pplx_beta)
  if (modeOption.id === 'search') {
    if (catalogModel && catalogModel.searchMode !== 'search') {
      return {
        computeMode: catalogModel.searchMode === 'asi' ? 'computer' : catalogModel.searchMode === 'studio' ? 'labs' : 'research',
        modelId: catalogModel.id,
        fallbackSearchModelId: mapComputerModelToSearchModel(catalogModel.id, thinking),
        searchMode: catalogModel.searchMode,
        requestMode: catalogModel.requestMode,
        quotaBucket: catalogModel.quotaBucket,
        requiredPlan: catalogModel.requiredPlan,
      };
    }
    const resolvedId = getResolvedModelId(baseModelId, thinking);
    const requestMode: PerplexityRequestMode = resolvedId === 'turbo' ? 'CONCISE' : (catalogModel?.requestMode || 'COPILOT');
    return {
      computeMode: 'search',
      modelId: resolvedId,
      fallbackSearchModelId: resolvedId,
      searchMode: 'search',
      requestMode,
      quotaBucket: resolvedId === 'turbo' ? 'free_queries' : (catalogModel?.quotaBucket || 'pro_search'),
      requiredPlan: catalogModel?.requiredPlan || 'free',
    };
  }

  // Harness preset modes (light, standard, high, ultra)
  if (modeOption.id === 'light' || modeOption.id === 'standard' || modeOption.id === 'high' || modeOption.id === 'ultra') {
    const bundledHarness = getBundledModelsConfig()?.computer_harness?.modes?.[modeOption.id];
    const modelId = bundledHarness?.orchestrator_model || modeOption.defaultModelId || 'pplx_asi';
    return {
      computeMode: modeOption.id,
      modelId,
      fallbackSearchModelId: mapComputerModelToSearchModel(modelId, thinking),
      searchMode: 'asi',
      requestMode: 'ASI',
      quotaBucket: 'computer',
      requiredPlan: 'max',
    };
  }

  if (modeOption.id === 'computer') {
    const modelId = mapModelToComputerModel(baseModelId);
    return {
      computeMode: 'computer',
      modelId,
      fallbackSearchModelId: mapComputerModelToSearchModel(modelId, thinking),
      searchMode: 'asi',
      requestMode: 'ASI',
      quotaBucket: 'computer',
      requiredPlan: 'max',
    };
  }

  if (modeOption.id === 'agentic_research') {
    return {
      computeMode: 'agentic_research',
      modelId: 'pplx_agentic_research',
      fallbackSearchModelId: getResolvedModelId(baseModelId, thinking),
      searchMode: 'agentic_research',
      requestMode: 'COPILOT',
      quotaBucket: 'agentic_research',
      requiredPlan: 'max',
    };
  }

  if (modeOption.id === 'research') {
    const modelId = baseModelId === 'turbo' || !baseModelId ? 'pplx_alpha' : getResolvedModelId(baseModelId, thinking);
    return {
      computeMode: 'research',
      modelId,
      fallbackSearchModelId: getResolvedModelId(baseModelId === 'pplx_alpha' ? 'turbo' : baseModelId, thinking),
      searchMode: 'research',
      requestMode: 'COPILOT',
      quotaBucket: 'research',
      requiredPlan: catalogModel?.requiredPlan === 'max' ? 'max' : 'pro',
    };
  }

  // labs / studio
  const modelId = baseModelId === 'turbo' || !baseModelId ? 'pplx_beta' : getResolvedModelId(baseModelId, thinking);
  return {
    computeMode: 'labs',
    modelId,
    fallbackSearchModelId: getResolvedModelId(baseModelId === 'pplx_beta' ? 'turbo' : baseModelId, thinking),
    searchMode: 'studio',
    requestMode: 'COPILOT',
    quotaBucket: 'labs',
    requiredPlan: catalogModel?.requiredPlan === 'max' ? 'max' : 'pro',
  };
}

export interface ModelInfo {
  id: string;
  label: string;
  category: string;
  description: string;
  searchMode: PerplexitySearchMode;
  requestMode: PerplexityRequestMode;
  quotaBucket: QuotaBucket;
  requiredPlan: AccountPlan;
  supportsThinking: boolean;
  thinkingModelId?: string;
  selectable?: boolean;
  provider?: string | null;
  sortOrder?: number;
  surfaced?: boolean;
  isNew?: boolean;
}

interface ModelTemplate extends ModelInfo {
  aliases: string[];
  thinkingAliases?: string[];
  fallbackVisible?: boolean;
}

const MODEL_TEMPLATES: ModelTemplate[] = [
  {
    id: 'turbo',
    label: 'Best',
    category: 'Search Models',
    description: 'Selects your best available model automatically.',
    searchMode: 'search',
    requestMode: 'CONCISE',
    quotaBucket: 'free_queries',
    requiredPlan: 'free',
    supportsThinking: false,
    aliases: ['default', 'best', 'baseline', 'turbo', 'pplx_pro'],
  },
  {
    id: 'gpt6_1_sol',
    label: 'GPT-6.1 Sol',
    category: 'OpenAI',
    description: "OpenAI's versatile model",
    searchMode: 'search',
    requestMode: 'COPILOT',
    quotaBucket: 'pro_search',
    requiredPlan: 'pro',
    supportsThinking: true,
    thinkingModelId: 'gpt6_1_sol_thinking',
    aliases: ['gpt61sol', 'gpt-6.1-sol', 'gpt 6.1 sol', 'gpt61'],
    thinkingAliases: ['gpt6_1_sol_thinking', 'gpt61solthinking'],
  },
  {
    id: 'gpt6_astra',
    label: 'GPT-6 Astra',
    category: 'OpenAI',
    description: "OpenAI's most capable model",
    searchMode: 'search',
    requestMode: 'COPILOT',
    quotaBucket: 'pro_search',
    requiredPlan: 'max',
    supportsThinking: true,
    thinkingModelId: 'gpt6_astra_thinking',
    aliases: ['gpt6astra', 'gpt-6-astra', 'gpt 6 astra'],
    thinkingAliases: ['gpt6_astra_thinking', 'gpt6astrathinking'],
  },
  {
    id: 'gemini4argon',
    label: 'Gemini 4 Argon',
    category: 'Google',
    description: "Google's most powerful model",
    searchMode: 'search',
    requestMode: 'COPILOT',
    quotaBucket: 'pro_search',
    requiredPlan: 'max',
    supportsThinking: true,
    thinkingModelId: 'gemini4argonthinking',
    aliases: ['gemini-4-argon', 'gemini 4 argon'],
    thinkingAliases: ['gemini4argonthinking', 'gemini4argon_thinking'],
  },
  {
    id: 'gemini38flash',
    label: 'Gemini 3.8 Flash',
    category: 'Google',
    description: "Google's fast model",
    searchMode: 'search',
    requestMode: 'COPILOT',
    quotaBucket: 'pro_search',
    requiredPlan: 'pro',
    supportsThinking: true,
    thinkingModelId: 'gemini38flashthinking',
    aliases: ['gemini-3.8-flash', 'gemini 3.8 flash'],
    thinkingAliases: ['gemini38flashthinking', 'gemini38flash_thinking'],
  },
  {
    id: 'claude55sonnet',
    label: 'Claude Sonnet 5.5',
    category: 'Anthropic',
    description: "Anthropic's fast model",
    searchMode: 'search',
    requestMode: 'COPILOT',
    quotaBucket: 'pro_search',
    requiredPlan: 'pro',
    supportsThinking: true,
    thinkingModelId: 'claude55sonnetthinking',
    aliases: ['claude-sonnet-5.5', 'claude sonnet 5.5', 'claudesonnet55'],
    thinkingAliases: ['claude55sonnetthinking', 'claude55sonnet_thinking'],
  },
  {
    id: 'claude55opus',
    label: 'Claude Opus 5.5',
    category: 'Anthropic',
    description: "Anthropic's latest model",
    searchMode: 'search',
    requestMode: 'COPILOT',
    quotaBucket: 'pro_search',
    requiredPlan: 'max',
    supportsThinking: true,
    thinkingModelId: 'claude55opusthinking',
    aliases: ['claude-opus-5.5', 'claude opus 5.5', 'claudeopus55'],
    thinkingAliases: ['claude55opusthinking', 'claude55opus_thinking'],
  },
  {
    id: 'claudefable51',
    label: 'Claude Fable 5.1',
    category: 'Anthropic',
    description: "Anthropic's most capable model",
    searchMode: 'search',
    requestMode: 'COPILOT',
    quotaBucket: 'pro_search',
    requiredPlan: 'max',
    supportsThinking: true,
    thinkingModelId: 'claudefable51thinking',
    aliases: ['claude-fable-5.1', 'claude fable 5.1', 'claudefable'],
    thinkingAliases: ['claudefable51thinking', 'claudefable51_thinking'],
  },
  {
    id: 'kimik3thinking',
    label: 'Kimi K3',
    category: 'Moonshot AI',
    description: "Moonshot AI's latest model. Hosted in the US.",
    searchMode: 'search',
    requestMode: 'COPILOT',
    quotaBucket: 'pro_search',
    requiredPlan: 'pro',
    supportsThinking: false,
    aliases: ['kimi-k3', 'kimi k3', 'kimik3'],
  },
  {
    id: 'glm_5_3_thinking',
    label: 'GLM 5.3',
    category: 'Z.ai',
    description: "Z.ai's most advanced model. Hosted in the US.",
    searchMode: 'search',
    requestMode: 'COPILOT',
    quotaBucket: 'pro_search',
    requiredPlan: 'pro',
    supportsThinking: false,
    aliases: ['glm-5.3', 'glm 5.3', 'glm53'],
  },
  {
    id: 'grok47',
    label: 'Grok 4.7',
    category: 'xAI',
    description: "xAI's most advanced model",
    searchMode: 'search',
    requestMode: 'COPILOT',
    quotaBucket: 'pro_search',
    requiredPlan: 'pro',
    supportsThinking: true,
    thinkingModelId: 'grok47thinking',
    aliases: ['grok-4.7', 'grok 4.7'],
    thinkingAliases: ['grok47thinking', 'grok47_thinking'],
  },
  {
    id: 'nv_nemotron_3_5_super',
    label: 'Nemotron 3.5 Super VL',
    category: 'NVIDIA',
    description: "NVIDIA's Nemotron 3.5 Super VL model",
    searchMode: 'search',
    requestMode: 'COPILOT',
    quotaBucket: 'pro_search',
    requiredPlan: 'pro',
    supportsThinking: false,
    aliases: ['nemotron-3.5-super', 'nemotron 3.5 super', 'nemotron35super'],
  },
  {
    id: 'experimental',
    label: 'Sonar 2',
    category: 'Perplexity',
    description: 'Perplexity Sonar for fast web search and summarization.',
    searchMode: 'search',
    requestMode: 'COPILOT',
    quotaBucket: 'pro_search',
    requiredPlan: 'pro',
    supportsThinking: false,
    aliases: ['experimental', 'sonar', 'sonar2'],
    fallbackVisible: false,
  },
  {
    id: 'pplx_asi',
    label: 'Computer (Auto)',
    category: 'Computer Models',
    description: 'Perplexity Computer (ASI) orchestrator model.',
    searchMode: 'asi',
    requestMode: 'ASI',
    quotaBucket: 'computer',
    requiredPlan: 'max',
    supportsThinking: false,
    aliases: ['computer', 'asi', 'pplx-asi'],
    fallbackVisible: true,
    surfaced: false,
  },
  {
    id: 'pplx_asi_opus',
    label: 'Claude Opus 5.5 (Computer)',
    category: 'Computer Models',
    description: 'Claude Opus 5.5 in Perplexity Computer (Standard harness).',
    searchMode: 'asi',
    requestMode: 'ASI',
    quotaBucket: 'computer',
    requiredPlan: 'max',
    supportsThinking: false,
    aliases: ['asi-opus', 'computer-opus'],
    fallbackVisible: true,
    surfaced: false,
  },
  {
    id: 'pplx_asi_astra',
    label: 'GPT-6 Astra (Computer)',
    category: 'Computer Models',
    description: 'GPT-6 Astra in Perplexity Computer (High harness).',
    searchMode: 'asi',
    requestMode: 'ASI',
    quotaBucket: 'computer',
    requiredPlan: 'max',
    supportsThinking: false,
    aliases: ['asi-astra', 'computer-astra'],
    fallbackVisible: true,
    surfaced: false,
  },
  {
    id: 'pplx_asi_fable_5',
    label: 'Claude Fable 5.1 (Computer)',
    category: 'Computer Models',
    description: 'Claude Fable 5.1 in Perplexity Computer (Ultra harness).',
    searchMode: 'asi',
    requestMode: 'ASI',
    quotaBucket: 'computer',
    requiredPlan: 'max',
    supportsThinking: false,
    aliases: ['asi-fable', 'computer-fable'],
    fallbackVisible: true,
    surfaced: false,
  },
  {
    id: 'pplx_asi_gpt_6_1_sol',
    label: 'GPT-6.1 Sol (Computer)',
    category: 'Computer Models',
    description: 'GPT-6.1 Sol in Perplexity Computer (Light harness).',
    searchMode: 'asi',
    requestMode: 'ASI',
    quotaBucket: 'computer',
    requiredPlan: 'max',
    supportsThinking: false,
    aliases: ['asi-sol', 'computer-sol'],
    fallbackVisible: true,
    surfaced: false,
  },
  {
    id: 'pplx_asi_gemini_4_argon',
    label: 'Gemini 4 Argon (Computer)',
    category: 'Computer Models',
    description: 'Gemini 4 Argon in Perplexity Computer.',
    searchMode: 'asi',
    requestMode: 'ASI',
    quotaBucket: 'computer',
    requiredPlan: 'max',
    supportsThinking: false,
    aliases: ['asi-argon', 'computer-argon'],
    fallbackVisible: true,
    surfaced: false,
  },
  {
    id: 'pplx_asi_sonnet',
    label: 'Claude Sonnet 5.5 (Computer)',
    category: 'Computer Models',
    description: 'Claude Sonnet 5.5 in Perplexity Computer.',
    searchMode: 'asi',
    requestMode: 'ASI',
    quotaBucket: 'computer',
    requiredPlan: 'max',
    supportsThinking: false,
    aliases: ['asi-sonnet', 'computer-sonnet'],
    fallbackVisible: true,
    surfaced: false,
  },
  {
    id: 'pplx_alpha',
    label: 'Deep Research',
    category: 'Research & Labs',
    description: 'In-depth reports and multi-step research synthesis.',
    searchMode: 'research',
    requestMode: 'COPILOT',
    quotaBucket: 'research',
    requiredPlan: 'pro',
    supportsThinking: false,
    aliases: ['deep-research', 'research'],
    fallbackVisible: true,
    surfaced: false,
  },
  {
    id: 'pplx_agentic_research',
    label: 'Agentic Research',
    category: 'Research & Labs',
    description: 'Multi-model agentic research synthesis on Perplexity Max.',
    searchMode: 'agentic_research',
    requestMode: 'COPILOT',
    quotaBucket: 'agentic_research',
    requiredPlan: 'max',
    supportsThinking: false,
    aliases: ['agentic-research'],
    fallbackVisible: true,
    surfaced: false,
  },
  {
    id: 'pplx_beta',
    label: 'Labs (Create Files & Apps)',
    category: 'Research & Labs',
    description: 'Perplexity Labs / Studio mode for creating files and apps.',
    searchMode: 'studio',
    requestMode: 'COPILOT',
    quotaBucket: 'labs',
    requiredPlan: 'pro',
    supportsThinking: false,
    aliases: ['labs', 'studio'],
    fallbackVisible: true,
    surfaced: false,
  },
];

let runtimeCatalog = new Map<string, ModelInfo>();

export function setRuntimeModelCatalog(models: ModelInfo[]): void {
  runtimeCatalog = new Map(models.map((model) => [model.id, { ...model }]));
}

let bundledCatalogCache: ModelInfo[] | undefined;
let buildingBundledCatalog = false;
let verifiedRemoteConfig: { config: PerplexityModelsConfigSnapshot; snapshotDate?: string; sha256: string } | undefined;

/**
 * F30: Activates a SHA-256 verified remote model catalog snapshot in memory without modifying
 * the built-in `bundledModelsConfig.json` fallback. Pass `undefined` to revert to the bundled snapshot.
 */
export function setVerifiedRemoteModelsConfig(
  entry: { config: PerplexityModelsConfigSnapshot; snapshotDate?: string; sha256: string } | undefined
): void {
  verifiedRemoteConfig = entry;
  bundledCatalogCache = undefined;
}

export function getActiveCatalogSource(): { source: 'remote-verified' | 'bundled'; snapshotDate: string; sha256?: string } {
  if (verifiedRemoteConfig) {
    return {
      source: 'remote-verified',
      snapshotDate: verifiedRemoteConfig.snapshotDate || 'remote',
      sha256: verifiedRemoteConfig.sha256,
    };
  }
  return {
    source: 'bundled',
    snapshotDate: getBundledSnapshotDate(),
  };
}

/**
 * Snapshot of https://www.perplexity.ai/rest/models/config shipped with the extension
 * (or a SHA-256 verified repository snapshot when F30 remote catalog update succeeded).
 * Used when the live config cannot be fetched (for example, Cloudflare blocks Node on macOS).
 */
export function getBundledModelsConfig(): PerplexityModelsConfigSnapshot | undefined {
  if (verifiedRemoteConfig) {
    return verifiedRemoteConfig.config;
  }
  return normalizeModelsConfigPayload(bundledModelsConfig);
}

export function getPureBundledModelsConfig(): PerplexityModelsConfigSnapshot | undefined {
  return normalizeModelsConfigPayload(bundledModelsConfig);
}

export function getBundledSnapshotDate(): string {
  if (verifiedRemoteConfig?.snapshotDate) {
    return verifiedRemoteConfig.snapshotDate;
  }
  return (bundledModelsConfig as { snapshot_date?: string }).snapshot_date || 'unknown';
}

export function getFallbackModelCatalog(): ModelInfo[] {
  if (bundledCatalogCache) {
    return bundledCatalogCache.map((model) => ({ ...model }));
  }

  const templates = MODEL_TEMPLATES
    .filter((template) => template.fallbackVisible !== false)
    .map(stripTemplateMetadata);

  if (buildingBundledCatalog) {
    return templates;
  }

  const bundled = getBundledModelsConfig();
  if (!bundled) {
    return templates;
  }

  buildingBundledCatalog = true;
  try {
    const built = buildModelsFromConfig(bundled, 'unknown');
    bundledCatalogCache = built.length > 0 ? built : templates;
  } finally {
    buildingBundledCatalog = false;
  }
  return bundledCatalogCache.map((model) => ({ ...model }));
}

export function buildModelsFromAvailableIds(
  availableModelIds: string[],
  accountPlan: AccountPlan = 'unknown'
): ModelInfo[] {
  const rawIds = uniqueStrings(availableModelIds);
  if (rawIds.length === 0) {
    return getFallbackModelCatalog();
  }

  const models = new Map<string, ModelInfo>();

  for (const rawId of rawIds) {
    const match = matchTemplate(rawId);
    if (!match) {
      continue;
    }

    if (match.kind === 'thinking') {
      const baseAvailable = rawIds.some((candidate) => {
        const candidateMatch = matchTemplate(candidate);
        return candidateMatch?.kind === 'base' && candidateMatch.template.id === match.template.id;
      });

      if (baseAvailable) {
        continue;
      }

      const explicitThinkingVariant = toThinkingVariant(match.template, rawId);
      models.set(explicitThinkingVariant.id, explicitThinkingVariant);
      continue;
    }

    const modelId = isRequestId(rawId) ? rawId.trim() : match.template.id;
    const thinkingModelId = match.template.supportsThinking
      ? resolveThinkingModelId(match.template, modelId, rawIds)
      : undefined;

    models.set(modelId, {
      ...stripTemplateMetadata(match.template),
      id: modelId,
      supportsThinking: Boolean(thinkingModelId),
      thinkingModelId,
      requiredPlan: inferRequiredPlan(match.template, accountPlan),
    });
  }

  if (models.size === 0) {
    return getFallbackModelCatalog();
  }

  return [...models.values()].sort(compareModels);
}

export function buildModelsFromConfig(
  modelsConfig: PerplexityModelsConfigSnapshot,
  accountPlan: AccountPlan = 'unknown'
): ModelInfo[] {
  const modelDefinitions = modelsConfig.models || {};
  const models = new Map<string, ModelInfo>();
  const representedIds = new Set<string>();
  const familyPlanHints = new Map<string, AccountPlan>();
  let order = 0;

  const bestModel = buildBestModelFromConfig(modelDefinitions, modelsConfig.default_models?.search);
  if (bestModel) {
    models.set(bestModel.id, {
      ...bestModel,
      sortOrder: order++,
    });
    for (const aliasId of ['turbo', 'pplx_pro', 'pplx_pro_upgraded']) {
      if (modelDefinitions[aliasId]?.mode === 'search') {
        representedIds.add(aliasId);
      }
    }
    familyPlanHints.set(toFamilyKey(bestModel.label), bestModel.requiredPlan);
  }

  for (const entry of modelsConfig.config || []) {
    const nonReasoningId = normalizeConfigModelId(entry.non_reasoning_model);
    const reasoningId = normalizeConfigModelId(entry.reasoning_model);
    const primaryId = nonReasoningId || reasoningId;
    if (!primaryId) {
      continue;
    }

    const primaryDefinition = modelDefinitions[primaryId];
    const reasoningDefinition = reasoningId ? modelDefinitions[reasoningId] : undefined;
    const mode = primaryDefinition?.mode || reasoningDefinition?.mode;
    if (mode !== 'search') {
      continue;
    }

    const label = firstNonEmptyString(entry.label, primaryDefinition?.label, reasoningDefinition?.label, primaryId);
    const description = firstNonEmptyString(
      entry.description,
      primaryDefinition?.description,
      reasoningDefinition?.description,
      `${label} on Perplexity.`
    );
    const requiredPlan = normalizeRequiredPlan(entry.subscription_tier, accountPlan);
    const familyKey = toFamilyKey(label);
    familyPlanHints.set(familyKey, requiredPlan);

    if (nonReasoningId) {
      models.set(nonReasoningId, {
        id: nonReasoningId,
        label,
        category: 'Featured Search Models',
        description,
        searchMode: 'search',
        requestMode: 'COPILOT',
        quotaBucket: nonReasoningId === 'turbo' ? 'free_queries' : 'pro_search',
        requiredPlan,
        supportsThinking: Boolean(reasoningId),
        thinkingModelId: reasoningId || undefined,
        provider: primaryDefinition?.provider || reasoningDefinition?.provider || null,
        sortOrder: order++,
        surfaced: true,
        isNew: entry.has_new_tag === true,
      });
      representedIds.add(nonReasoningId);
      if (reasoningId) {
        representedIds.add(reasoningId);
      }
      continue;
    }

    if (!reasoningId) {
      continue;
    }

    models.set(reasoningId, {
      id: reasoningId,
      label,
      category: 'Featured Search Models',
      description,
      searchMode: 'search',
      requestMode: 'COPILOT',
      quotaBucket: 'pro_search',
      requiredPlan,
      supportsThinking: false,
      provider: reasoningDefinition?.provider || primaryDefinition?.provider || null,
      sortOrder: order++,
      surfaced: true,
      isNew: entry.has_new_tag === true,
    });
    representedIds.add(reasoningId);
  }

  const additionalDefinitions = Object.entries(modelDefinitions)
    .filter(([modelId, definition]) => definition.mode === 'search' && !representedIds.has(modelId))
    .filter(([modelId]) => !looksLikeInternalModel(modelId))
    .sort((left, right) => left[1].label.localeCompare(right[1].label));

  // Perplexity keeps legacy aliases under the same label (e.g. two "Claude Sonnet 4.0 Thinking"
  // ids). Suffix the id so every entry in "More models" is distinguishable.
  const seenLabels = new Set([...models.values()].map((model) => model.label.toLowerCase()));
  for (const [modelId, definition] of additionalDefinitions) {
    const baseLabel = firstNonEmptyString(definition.label, modelId);
    const label = seenLabels.has(baseLabel.toLowerCase()) ? `${baseLabel} (${modelId})` : baseLabel;
    seenLabels.add(label.toLowerCase());
    models.set(modelId, {
      id: modelId,
      label,
      category: getAdditionalCategory(definition.provider),
      description: firstNonEmptyString(
        definition.description,
        `${label} is available in Perplexity's authenticated model config.`
      ),
      searchMode: 'search',
      requestMode: 'COPILOT',
      quotaBucket: modelId === 'turbo' ? 'free_queries' : 'pro_search',
      requiredPlan: inferAdditionalModelPlan(label, familyPlanHints, accountPlan),
      supportsThinking: false,
      provider: definition.provider || null,
      sortOrder: 1_000 + order++,
      surfaced: false,
      isNew: false,
    });
  }

  // Include Perplexity Computer (ASI), Research, and Labs (Studio) models from config
  const computeDefinitions = Object.entries(modelDefinitions)
    .filter(([modelId, definition]) =>
      (definition.mode === 'asi' || definition.mode === 'research' || definition.mode === 'agentic_research' || definition.mode === 'studio')
      && !representedIds.has(modelId)
      && !looksLikeInternalModel(modelId)
      && !modelId.endsWith('_fast')
      && !modelId.endsWith('_ultrafast')
      && modelId !== 'pplx_asi_glm'
    )
    .sort((left, right) => left[1].label.localeCompare(right[1].label));

  for (const [modelId, definition] of computeDefinitions) {
    const baseLabel = firstNonEmptyString(definition.label, modelId);
    const isAsi = definition.mode === 'asi';
    const displayLabel = isAsi && !/computer/i.test(baseLabel) ? `${baseLabel} (Computer)` : baseLabel;
    const label = seenLabels.has(displayLabel.toLowerCase()) ? `${displayLabel} (${modelId})` : displayLabel;
    seenLabels.add(label.toLowerCase());
    const quotaBucket: QuotaBucket = isAsi
      ? 'computer'
      : definition.mode === 'studio'
        ? 'labs'
        : definition.mode === 'agentic_research'
          ? 'agentic_research'
          : 'research';
    const requiredPlan: AccountPlan = isAsi || definition.mode === 'agentic_research' ? 'max' : 'pro';
    models.set(modelId, {
      id: modelId,
      label,
      category: isAsi ? 'Computer Models' : 'Research & Labs',
      description: firstNonEmptyString(
        definition.description,
        isAsi ? `${baseLabel} in Perplexity Computer (ASI) mode.` : `${baseLabel} mode on Perplexity.`
      ),
      searchMode: definition.mode,
      requestMode: isAsi ? 'ASI' : 'COPILOT',
      quotaBucket,
      requiredPlan,
      supportsThinking: false,
      provider: definition.provider || 'PERPLEXITY',
      sortOrder: 2_000 + order++,
      surfaced: false,
      isNew: false,
    });
  }

  if (models.size === 0) {
    return getFallbackModelCatalog();
  }

  return [...models.values()].sort(compareModels);
}

export function getModelCatalog(): ModelInfo[] {
  const merged = new Map<string, ModelInfo>();
  for (const model of getFallbackModelCatalog()) {
    merged.set(model.id, model);
  }
  for (const model of runtimeCatalog.values()) {
    merged.set(model.id, model);
  }
  return [...merged.values()];
}

export function normalizeModelId(modelId: string): string {
  const trimmed = modelId.trim();
  if (!trimmed) {
    return modelId;
  }

  const exact = getMergedCatalog().find((model) => model.id === trimmed || model.thinkingModelId === trimmed);
  if (exact) {
    return trimmed;
  }

  const templateMatch = matchTemplate(trimmed);
  if (!templateMatch) {
    return trimmed;
  }

  if (templateMatch.kind === 'thinking') {
    return templateMatch.template.thinkingModelId || trimmed;
  }

  return templateMatch.template.id;
}

export function getModelById(modelId: string): ModelInfo | undefined {
  const baseModelId = getBaseModelId(modelId);
  return getMergedCatalog().find((model) => model.id === baseModelId);
}

export function modelSupportsThinking(modelId: string): boolean {
  return Boolean(getModelById(getBaseModelId(modelId))?.supportsThinking);
}

export function getBaseModelId(modelId: string): string {
  const trimmed = modelId.trim();
  if (!trimmed) {
    return modelId;
  }

  const exact = getMergedCatalog().find((model) => model.id === trimmed);
  if (exact) {
    return exact.id;
  }

  const runtimeVariant = getMergedCatalog().find((model) => model.thinkingModelId === trimmed);
  if (runtimeVariant) {
    return runtimeVariant.id;
  }

  const templateMatch = matchTemplate(trimmed);
  if (templateMatch?.kind === 'thinking') {
    return templateMatch.template.id;
  }

  const normalized = normalizeModelId(trimmed);
  const normalizedVariant = getMergedCatalog().find((model) => model.thinkingModelId === normalized);
  return normalizedVariant?.id || normalized;
}

export function isThinkingModelId(modelId: string): boolean {
  const trimmed = modelId.trim();
  if (!trimmed) {
    return false;
  }

  const exact = getMergedCatalog().find((model) => model.id === trimmed);
  if (exact) {
    return false;
  }

  const runtimeVariant = getMergedCatalog().find((model) => model.thinkingModelId === trimmed);
  if (runtimeVariant) {
    return true;
  }

  return matchTemplate(trimmed)?.kind === 'thinking';
}

export function getResolvedModelId(modelId: string, thinkingEnabled: boolean): string {
  const model = getModelById(getBaseModelId(modelId));
  if (!model) {
    return normalizeModelId(modelId);
  }

  if (thinkingEnabled && model.thinkingModelId) {
    return model.thinkingModelId;
  }

  return model.id;
}

export function getModelLabel(modelId: string, thinkingEnabled = false): string {
  const trimmed = modelId.trim();
  if (!trimmed) {
    return modelId;
  }

  const exact = getMergedCatalog().find((model) => model.id === trimmed);
  if (exact) {
    return exact.label;
  }

  const runtimeVariant = getMergedCatalog().find((model) => model.thinkingModelId === trimmed);
  if (runtimeVariant) {
    return `${runtimeVariant.label} Thinking`;
  }

  const templateMatch = matchTemplate(trimmed);
  if (templateMatch?.kind === 'thinking') {
    return `${templateMatch.template.label} Thinking`;
  }

  const normalized = normalizeModelId(trimmed);
  const model = getMergedCatalog().find((entry) => entry.id === normalized);
  if (!model) {
    return trimmed;
  }

  const isThinkingVariant = thinkingEnabled && model.supportsThinking;
  return isThinkingVariant ? `${model.label} Thinking` : model.label;
}

export function getDefaultSourcesForModel(_modelId: string): ('web' | 'scholar' | 'social')[] {
  return ['web'];
}

export function getCategoryOrder(category: string): number {
  const order = [
    'Featured Search Models',
    'Perplexity',
    'OpenAI',
    'Anthropic',
    'Google',
    'Moonshot AI',
    'xAI',
    'NVIDIA',
    'Z.ai',
    'Computer Models',
    'Research & Labs',
    'Additional Search Models',
    'Search Models',
    'Max Models',
  ];
  const index = order.indexOf(category);
  return index === -1 ? order.length : index;
}

export function compareModels(left: ModelInfo, right: ModelInfo): number {
  const sortOrder = compareOptionalNumber(left.sortOrder, right.sortOrder);
  if (sortOrder !== 0) {
    return sortOrder;
  }

  const categoryOrder = getCategoryOrder(left.category) - getCategoryOrder(right.category);
  if (categoryOrder !== 0) {
    return categoryOrder;
  }

  const templateOrder = getTemplateSortRank(left) - getTemplateSortRank(right);
  if (templateOrder !== 0) {
    return templateOrder;
  }

  return left.label.localeCompare(right.label);
}

function stripTemplateMetadata(template: ModelTemplate): ModelInfo {
  const { aliases: _aliases, thinkingAliases: _thinkingAliases, fallbackVisible: _fallbackVisible, ...model } = template;
  return { ...model };
}

function getMergedCatalog(): ModelInfo[] {
  const merged = new Map<string, ModelInfo>();
  for (const template of MODEL_TEMPLATES) {
    merged.set(template.id, stripTemplateMetadata(template));
  }
  const source =
    runtimeCatalog.size > 0
      ? runtimeCatalog.values()
      : buildingBundledCatalog
        ? []
        : getFallbackModelCatalog();
  for (const model of source) {
    merged.set(model.id, model);
  }
  return [...merged.values()];
}

function getTemplateSortRank(model: Pick<ModelInfo, 'id'>): number {
  const match = matchTemplate(model.id);
  if (!match) {
    return MODEL_TEMPLATES.length;
  }

  const index = MODEL_TEMPLATES.findIndex((template) => template.id === match.template.id);
  return index === -1 ? MODEL_TEMPLATES.length : index;
}

function matchTemplate(modelId: string): { template: ModelTemplate; kind: 'base' | 'thinking' } | undefined {
  const token = normalizeLookupToken(modelId);
  if (!token) {
    return undefined;
  }

  const baseMatch = MODEL_TEMPLATES.find((template) =>
    [template.id, ...template.aliases].some((candidate) => normalizeLookupToken(candidate) === token)
  );
  if (baseMatch) {
    return { template: baseMatch, kind: 'base' };
  }

  const thinkingMatch = MODEL_TEMPLATES.find((template) =>
    (template.thinkingAliases || []).some((candidate) => normalizeLookupToken(candidate) === token)
    || normalizeLookupToken(template.thinkingModelId || '') === token
  );

  return thinkingMatch ? { template: thinkingMatch, kind: 'thinking' } : undefined;
}

function resolveThinkingModelId(template: ModelTemplate, baseId: string, availableIds: string[]): string | undefined {
  if (!template.supportsThinking) {
    return undefined;
  }

  const exact = availableIds.find((candidate) => {
    const token = normalizeLookupToken(candidate);
    return normalizeLookupToken(template.thinkingModelId || '') === token
      || (template.thinkingAliases || []).some((alias) => normalizeLookupToken(alias) === token);
  });
  if (exact && isRequestId(exact)) {
    return exact.trim();
  }

  if (isRequestId(baseId)) {
    return baseId.endsWith('_thinking') ? baseId : `${baseId}_thinking`;
  }

  return template.thinkingModelId;
}

function toThinkingVariant(template: ModelTemplate, rawId: string): ModelInfo {
  const modelId = isRequestId(rawId)
    ? rawId.trim()
    : (template.thinkingModelId || `${template.id}_thinking`);

  return {
    ...stripTemplateMetadata(template),
    id: modelId,
    label: `${template.label} Thinking`,
    description: `${template.label} thinking variant for deeper technical analysis.`,
    supportsThinking: false,
    thinkingModelId: undefined,
  };
}

function inferRequiredPlan(template: ModelTemplate, accountPlan: AccountPlan): AccountPlan {
  if (template.requiredPlan === 'max' || template.requiredPlan === 'enterprise') {
    return template.requiredPlan;
  }

  if (accountPlan === 'max' || accountPlan === 'enterprise') {
    return template.requiredPlan;
  }

  return template.requiredPlan;
}

function uniqueStrings(values: string[]): string[] {
  const unique = new Map<string, string>();
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed) {
      continue;
    }
    unique.set(trimmed.toLowerCase(), trimmed);
  }
  return [...unique.values()];
}

function isRequestId(value: string): boolean {
  return /^[a-z0-9_.-]+$/i.test(value.trim());
}

function normalizeLookupToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function compareOptionalNumber(left: number | undefined, right: number | undefined): number {
  if (typeof left === 'number' && typeof right === 'number') {
    return left - right;
  }
  if (typeof left === 'number') {
    return -1;
  }
  if (typeof right === 'number') {
    return 1;
  }
  return 0;
}

function normalizeConfigModelId(value: string | null | undefined): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function firstNonEmptyString(...values: Array<string | null | undefined>): string {
  return values.find((value): value is string => typeof value === 'string' && value.trim().length > 0)?.trim() || '';
}

function normalizeRequiredPlan(value: string | null | undefined, accountPlan: AccountPlan): AccountPlan {
  const normalized = (value || '').trim().toLowerCase();
  switch (normalized) {
    case 'free':
    case 'pro':
    case 'max':
    case 'enterprise':
      return normalized;
    default:
      return accountPlan === 'free' ? 'pro' : 'pro';
  }
}

function toFamilyKey(label: string): string {
  return label
    .toLowerCase()
    .replace(/\s+(thinking|low thinking)$/i, '')
    .replace(/\s+\d+(\.\d+)?$/i, '')
    .replace(/[^a-z0-9]+/g, '')
    .trim();
}

function inferAdditionalModelPlan(
  label: string,
  familyPlanHints: Map<string, AccountPlan>,
  _accountPlan: AccountPlan
): AccountPlan {
  const familyHint = familyPlanHints.get(toFamilyKey(label));
  if (familyHint) {
    return familyHint;
  }

  return /\bopus\b/i.test(label) ? 'max' : 'pro';
}

function getAdditionalCategory(provider: string | null | undefined): string {
  switch ((provider || '').trim().toUpperCase()) {
    case 'PERPLEXITY':
    case 'SONAR':
      return 'Perplexity';
    case 'OPENAI':
      return 'OpenAI';
    case 'ANTHROPIC':
      return 'Anthropic';
    case 'GOOGLE':
      return 'Google';
    case 'MOONSHOT_AI':
      return 'Moonshot AI';
    case 'XAI':
      return 'xAI';
    case 'NVIDIA':
      return 'NVIDIA';
    case 'ZAI':
      return 'Z.ai';
    default:
      return 'Additional Search Models';
  }
}

const NON_CHAT_MODEL_IDS = new Set([
  'pplx_pro',
  'pplx_pro_upgraded',
  'chatgpt_tools',
  'claudecode',
  'codex',
  'nanobananapro',
  'nanobanana2',
  'sora2',
  'sora2pro',
  'veo31',
  'veo31fast',
]);

function looksLikeInternalModel(modelId: string): boolean {
  const lowered = modelId.toLowerCase();
  return lowered.includes('internal_testing') || NON_CHAT_MODEL_IDS.has(lowered);
}

function buildBestModelFromConfig(
  modelDefinitions: Record<string, { label: string; description?: string | null; mode: PerplexitySearchMode; provider?: string | null }>,
  defaultSearchModelId: string | undefined
): ModelInfo | undefined {
  const preferredIds = [
    normalizeConfigModelId(defaultSearchModelId),
    'turbo',
    'pplx_pro',
    'pplx_pro_upgraded',
  ].filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);

  const definitionId = preferredIds.find((candidate) => modelDefinitions[candidate]?.mode === 'search');
  if (!definitionId) {
    return undefined;
  }

  const definition = modelDefinitions[definitionId];
  return {
    id: modelDefinitions.turbo?.mode === 'search' ? 'turbo' : definitionId,
    label: 'Best',
    category: 'Featured Search Models',
    description: firstNonEmptyString(
      definition.description,
      'Automatically selects the best Perplexity model for the query.'
    ),
    searchMode: 'search',
    requestMode: 'CONCISE',
    quotaBucket: 'free_queries',
    requiredPlan: 'free',
    supportsThinking: false,
    provider: definition.provider || 'PERPLEXITY',
    surfaced: true,
    isNew: false,
  };
}
