import type {
  AdapterCatalogRoute,
  ModelCapabilityCatalog,
  ModelCapabilityRecord,
} from '@koryphaios/shared';
import { getCapabilityAdapter } from './capabilities';

export function dedicatedModelCatalog(provider: string):
  | {
      catalog: ModelCapabilityCatalog;
      services: AdapterCatalogRoute[];
    }
  | undefined {
  const adapter = getCapabilityAdapter(provider);
  if (!adapter) return undefined;
  const models: ModelCapabilityRecord[] = [];
  for (const preset of adapter.catalogModels ?? []) {
    const route = adapter.catalogRoutes?.[preset.capability];
    if (!route) continue;
    const implemented =
      preset.capability === 'image' || preset.capability === 'video'
        ? !!adapter.generate
        : preset.capability === 'audio'
          ? !!adapter.synthesize
          : preset.capability === 'embedding'
            ? !!adapter.embed
            : preset.capability === 'rerank'
              ? !!adapter.rerank
              : false;
    if (!implemented) continue;
    models.push({
      id: preset.id,
      label: preset.label,
      source: 'adapter-contract',
      availability: 'declared',
      input: { state: 'stated', values: route.input },
      output: { state: 'stated', values: route.output },
      endpoints: { state: 'stated', values: [route.endpoint] },
      // An adapter may forward a field without knowing whether this exact
      // model accepts it. Keep those two kinds of evidence distinct.
      parameters: { state: 'unknown' },
      adapterRoute: route,
    });
  }
  // Some implemented services (memory, arbitrary Replicate audio) have no
  // model presets. Report the route, not an invented compatible model id.
  const services = [...(adapter.catalogServices ?? [])];
  if (
    adapter.synthesize &&
    adapter.catalogRoutes?.audio &&
    !(adapter.catalogModels ?? []).some((model) => model.capability === 'audio')
  ) {
    services.push(adapter.catalogRoutes.audio);
  }
  return structuredClone({ catalog: { state: 'contract', models }, services });
}
