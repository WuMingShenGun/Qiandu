import type {
  ModelCatalogEntry,
  ModelProviderSummary,
  OcrEngineKind,
  TierModelDefaultSlot,
} from '@qiandu/shared';

export const VISION_CLOUD_COST_PAGE_THRESHOLD = 20;

function isPrivateIpv4(host: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  const a = Number(match[1]);
  const b = Number(match[2]);
  const c = Number(match[3]);
  const d = Number(match[4]);
  if ([a, b, c, d].some((n) => n < 0 || n > 255)) return false;
  if (a === 127 || a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

/**
 * Matches server `localEndpoint` policy for loopback and private LAN HTTP endpoints.
 */
function isLocalVisionBaseUrl(baseUrl: string | null | undefined): boolean {
  if (!baseUrl || baseUrl.trim().length === 0) {
    return false;
  }
  try {
    const parsed = new URL(baseUrl.trim());
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host === '::1') {
      return true;
    }
    if (isPrivateIpv4(host)) {
      return true;
    }
    if (host.includes(':') && /^f[cd][0-9a-f]{2}:/i.test(host)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

interface VisionModelOption {
  readonly model: ModelCatalogEntry;
  readonly provider: ModelProviderSummary;
  readonly isLocal: boolean;
}

interface ResolvedVisionModelSummary {
  readonly options: readonly VisionModelOption[];
  readonly selected: VisionModelOption | null;
  readonly defaultOption: VisionModelOption | null;
  readonly isLocal: boolean;
  readonly hasMissingOverride: boolean;
}

export function resolveVisionModelSummary(input: {
  readonly overrideModelId: string | null | undefined;
  readonly models: readonly ModelCatalogEntry[];
  readonly providers: readonly ModelProviderSummary[];
  readonly tierDefaults: readonly TierModelDefaultSlot[];
}): ResolvedVisionModelSummary {
  const providerById = new Map(input.providers.map((p) => [p.id, p]));
  const options: VisionModelOption[] = [];

  const sortedProviders = [...input.providers].sort(
    (a, b) => a.sortOrder - b.sortOrder,
  );
  const providerOrder = new Map(sortedProviders.map((p, i) => [p.id, i]));

  for (const model of input.models) {
    if (!model.enabled || !model.inputModalities.includes('image')) {
      continue;
    }
    const provider = providerById.get(model.providerId);
    if (!provider || !provider.enabled) {
      continue;
    }
    options.push({
      model,
      provider,
      isLocal:
        provider.kind === 'http' && isLocalVisionBaseUrl(provider.baseUrl),
    });
  }

  options.sort((a, b) => {
    const pDiff =
      (providerOrder.get(a.provider.id) ?? 999) -
      (providerOrder.get(b.provider.id) ?? 999);
    if (pDiff !== 0) return pDiff;
    return a.model.sortOrder - b.model.sortOrder;
  });

  const visionSlot = input.tierDefaults.find((slot) => slot.tier === 'vision');
  const defaultOption: VisionModelOption | null =
    visionSlot?.missingBoundModelId
      ? null
      : visionSlot?.catalogModelId
        ? (options.find(
            (opt) =>
              opt.model.id === visionSlot.catalogModelId ||
              opt.model.modelId === visionSlot.catalogModelId,
          ) ?? null)
        : (options[0] ?? null);

  const trimmedOverride = input.overrideModelId?.trim() ?? '';
  if (trimmedOverride.length > 0) {
    const match =
      options.find(
        (opt) =>
          opt.model.id === trimmedOverride ||
          opt.model.modelId === trimmedOverride,
      ) ?? null;
    return {
      options,
      selected: match,
      defaultOption,
      isLocal: match?.isLocal ?? false,
      hasMissingOverride: match === null,
    };
  }

  return {
    options,
    selected: defaultOption,
    defaultOption,
    isLocal: defaultOption?.isLocal ?? false,
    hasMissingOverride: false,
  };
}

export function shouldWarnVisionCloudCost(input: {
  readonly engine: OcrEngineKind | null | undefined;
  readonly isLocal: boolean;
  readonly pendingPages: number;
}): boolean {
  return (
    input.engine === 'vision' &&
    !input.isLocal &&
    input.pendingPages > VISION_CLOUD_COST_PAGE_THRESHOLD
  );
}
