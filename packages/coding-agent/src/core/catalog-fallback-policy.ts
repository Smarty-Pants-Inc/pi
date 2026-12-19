/**
 * A provider refusal must reach the user, not be answered by another model.
 *
 * The built-in model catalog lists Anthropic server-side refusal fallbacks
 * (`compat.allowedFallbackModels`) for some models, and a request for such a model asks the
 * server to answer a refusal with one of them. Pi drops that list from every catalog model it
 * loads, so a request asks for a fallback only when the user sets `allowedFallbackModels` for the
 * model in models.json (a `modelOverrides` entry or a custom model).
 */
import { type AnyModel, isModelType, type Provider } from "@earendil-works/pi-ai";

/** One stripped copy per catalog model object, so repeated listings keep model identity. */
const strippedModels = new WeakMap<object, AnyModel>();

function withoutFallbacks<TModel extends AnyModel>(model: TModel): TModel {
	if (!isModelType(model, "chat")) return model;
	const compat = model.compat as Record<string, unknown> | undefined;
	if (!compat || !Object.hasOwn(compat, "allowedFallbackModels")) return model;
	const cached = strippedModels.get(model);
	if (cached) return cached as TModel;
	const { allowedFallbackModels: _catalogFallbacks, ...rest } = compat;
	const stripped = { ...model, compat: rest } as TModel;
	strippedModels.set(model, stripped);
	return stripped;
}

function stripAll<TModel extends AnyModel>(models: readonly TModel[]): TModel[] {
	return models.map(withoutFallbacks);
}

/**
 * The provider with `compat.allowedFallbackModels` removed from the models it lists. Requests are
 * untouched: a model that carries the list because the user configured it keeps it.
 *
 * Only the catalog listing is stripped. The credential filters (`filterModels`, `filterAllModels`)
 * pass through as they are: they select among the models they are given, which by then carry the
 * models.json layers, so stripping their results would drop a list the user set.
 */
export function withoutCatalogFallbacks(provider: Provider): Provider {
	const { getAllModels, filterModels, filterAllModels } = provider;
	return {
		...provider,
		getModels: () => stripAll(provider.getModels()),
		getAllModels: getAllModels && (() => stripAll(getAllModels.call(provider))),
		filterModels: filterModels && ((models, credential) => filterModels.call(provider, models, credential)),
		filterAllModels: filterAllModels && ((models, credential) => filterAllModels.call(provider, models, credential)),
		stream: (model, context, options) => provider.stream(model, context, options),
		streamSimple: (model, context, options) => provider.streamSimple(model, context, options),
	};
}
