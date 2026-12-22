import operatorRoute from '../infrastructure/http/plant/routes/operatorRoute.js';

/** Compose shared operator endpoints with optional installation fields and routes. */
export default function operatorCatalogView(basePath, provider, { decorate, extraRoutes } = {}) {
    const selected = decorate ? decorate(provider) : provider;
    const routes = [...operatorRoute(basePath, selected), ...(extraRoutes?.(basePath, selected) ?? [])];
    return { provider: selected, routes };
}
