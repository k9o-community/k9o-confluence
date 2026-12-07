/**
 * Packaged sandbox function for k9o-confluence.
 *
 * Serves two kinds of frame:
 *   - `context.kind === "webhook"` for the declared `webhook_ingress` path `/confluence`. The gateway verifies
 *     `Authorization: JWT` before it enqueues the frame; this function holds no signing secret and verifies nothing. Any normal
 *     return acknowledges; a throw is retried from the gateway outbox, which `ingestDelivery` is built for.
 *   - the operator routes (`bff`): page, search and space calls to Confluence Cloud through `credentials.send`, role
 *     `confluence-api`. The platform attaches the credential; nothing here sees it.
 *
 * The registry client below is built from an inert boot context and does no I/O; the plugin token is minted per dispatch
 * and arrives on the frame, so each delivery and each route call builds its own client from `ctx.client`.
 *
 * Install settings: the platform has no install-settings read an extension can call yet, so settings resolve to their declared defaults.
 */
import { createExtensionClient, startInvokeServer, type BffHandler } from "@k9o/extension-runtime";
import { ConfluenceClient } from "../src/outbound.ts";
import { clientEnricher, ingestDelivery } from "../src/ingest.ts";
import { makeHandlers, ROUTE_PAGE, ROUTE_PAGES, ROUTE_SEARCH, ROUTE_SPACE, ROUTE_SPACES, ROUTE_SPACE_BY_KEY } from "../src/bff.ts";
import { resolveSettings } from "../src/settings.ts";

const EXTENSION_SLUG = "confluence";

type Ctx = Parameters<BffHandler>[1];

const registry = createExtensionClient({
  context: { pluginToken: "boot-inert", baseUrl: "http://127.0.0.1:0", projectId: "boot", projectSlug: "boot" },
});

const clientFor = (ctx: Ctx) =>
  createExtensionClient({ context: { ...ctx.client, extensionSlug: ctx.client.extensionSlug ?? EXTENSION_SLUG } });

const settings = () => resolveSettings(undefined);

registry.webhookIngress.handle("/confluence", async (delivery, ctx) => {
  const k9o = clientFor(ctx);
  const s = settings();
  return ingestDelivery(
    { deliveryId: delivery.deliveryId, body: delivery.body, json: delivery.json },
    k9o.tables,
    clientEnricher(new ConfluenceClient(k9o.credentials, s.cloudId), s.captureBodies, s.cloudId),
  );
});

const handlers = makeHandlers<Ctx>((ctx) => new ConfluenceClient(clientFor(ctx).credentials, settings().cloudId));
for (const path of [ROUTE_PAGES, ROUTE_PAGE, ROUTE_SEARCH, ROUTE_SPACES, ROUTE_SPACE, ROUTE_SPACE_BY_KEY]) {
  const h = handlers[path];
  if (h !== undefined) registry.bff.handle(path, (req, ctx) => h(req, ctx));
}

startInvokeServer(registry.functions, {
  bff: registry.bff,
  hooks: registry.hooks,
  webhookIngress: registry.webhookIngress,
});
