// @effect-migrated
import { Schema, SchemaTransformation } from 'effect';
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiMiddleware,
  HttpApiSchema,
  HttpApiSecurity,
} from 'effect/http-api';
import { connectionSetup, connectionDiscovery, discoveredConnectionModel } from './providers.js';
import { searchSetup, searchState } from './search.js';
import { authStateSchema, modelSchema, statusSchema } from './desktop.js';
import { mcpSetup } from './mcp-setup.js';
import { featureName } from './features.js';
import { UrlString } from './checks.js';

// The Desktop API: what the server serves on loopback. The
// webview reaches it through the Rust host's `server_request` command, which
// holds the bearer token; the host itself also calls the `addon` and
// `lifecycle` groups. The server implements every endpoint with
// `HttpApiBuilder`, and the desktop calls the webview's part with
// `HttpApiClient`, so both sides are checked against these schemas.

/**
 * The server refused or failed a request. On the wire it is `{ error }` with
 * status 400, the message the Rust host shows as is.
 */
export class DesktopRequestError extends Schema.TaggedError<DesktopRequestError>()(
  'DesktopRequestError',
  { message: Schema.String },
) {}

/** A `DesktopRequestError` as the server sends it: `{ error }` with status 400. */
export const desktopRequestRefused = Schema.Struct({ error: Schema.String }).pipe(
  Schema.decodeTo(
    DesktopRequestError,
    SchemaTransformation.transform({
      decode: ({ error }) => ({ _tag: 'DesktopRequestError' as const, message: error }),
      encode: ({ message }) => ({ error: message }),
    }),
  ),
  HttpApiSchema.status(400),
);

/**
 * Admits a request only with the session's bearer token and without an
 * `Origin` header, which a browser page would send, and bounds its body. Every
 * response it admits is marked `cache-control: no-store`.
 */
export class DesktopAuthorization extends HttpApiMiddleware.Service<DesktopAuthorization>()(
  '@wisp/protocol/desktop-api/DesktopAuthorization',
  { security: { bearer: HttpApiSecurity.bearer } },
) {}

/**
 * Answers a request that fails to decode, or a handler that fails
 * unexpectedly, with a `DesktopRequestError`, as every other refusal.
 */
export class DesktopRequestErrors extends HttpApiMiddleware.Service<DesktopRequestErrors>()(
  '@wisp/protocol/desktop-api/DesktopRequestErrors',
  { error: desktopRequestRefused },
) {}

const id = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));
const characterKey = Schema.String.check(Schema.isMinLength(1));
const ok = Schema.Struct({ ok: Schema.Literal(true) });
const error = desktopRequestRefused;

/** The account the server started a sign-in for, and where the player signs in. */
export const signInStarted = Schema.Struct({ authorizationUrl: UrlString });
/** The body of `/search/remove-exa`: an empty object and nothing else. */
export const removeExaInput = Schema.Record(Schema.String, Schema.Never);
/** The app update the desktop found, or null when it has none to offer. */
export const appUpdateInput = Schema.Struct({
  version: Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))),
});
export const connectionRemoval = Schema.Struct({ id: Schema.String.check(Schema.isUUID()) });
/** The models a connection's provider lists, as `/connections/discover` answers. */
export const discoveredModels = Schema.Struct({ models: Schema.Array(discoveredConnectionModel) });
/** The user's choice for a feature flag; null returns it to the channel default. */
export const featureChoice = Schema.Struct({
  id: featureName,
  enabled: Schema.NullOr(Schema.Boolean),
});
/** Called by the Rust host around addon installs; not part of the webview's API. */
export const wowTransportInput = Schema.Union([
  Schema.Struct({ action: Schema.Literal('pause') }),
  Schema.Struct({
    action: Schema.Literal('resume'),
    wow: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  }),
]);
export type WowTransportInput = typeof wowTransportInput.Type;

const mcpTested = Schema.Struct({
  tools: Schema.Array(
    Schema.Struct({ name: Schema.String, description: Schema.optional(Schema.String) }),
  ),
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

export class StatusGroup extends HttpApiGroup.make('status').add(
  HttpApiEndpoint.get('read', '/status', { success: statusSchema, error, disableCodecs: true }),
) {}

export class AuthGroup extends HttpApiGroup.make('auth').add(
  HttpApiEndpoint.post('start', '/auth/start', {
    payload: Schema.Struct({
      profileId: Schema.optional(id),
      newAccount: Schema.optional(Schema.Boolean),
    }),
    success: signInStarted,
    error,
    disableCodecs: true,
  }),
  HttpApiEndpoint.post('cancel', '/auth/cancel', {
    success: authStateSchema,
    error,
    disableCodecs: true,
  }),
  HttpApiEndpoint.post('disconnect', '/auth/disconnect', {
    success: authStateSchema,
    error,
    disableCodecs: true,
  }),
  HttpApiEndpoint.post('select', '/auth/select', {
    payload: Schema.Struct({ profileId: id }),
    success: authStateSchema,
    error,
    disableCodecs: true,
  }),
) {}

/** The models the connections offer and the default one; the paths predate the group. */
export class ModelsGroup extends HttpApiGroup.make('models').add(
  HttpApiEndpoint.get('list', '/auth/models', {
    success: Schema.Struct({ models: Schema.Array(modelSchema) }),
    error,
    disableCodecs: true,
  }),
  HttpApiEndpoint.post('setDefault', '/auth/model', {
    payload: Schema.Struct({
      model: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
    }),
    success: Schema.Struct({ ok: Schema.Literal(true), model: Schema.String }),
    error,
    disableCodecs: true,
  }),
) {}

export class ConnectionsGroup extends HttpApiGroup.make('connections').add(
  HttpApiEndpoint.post('save', '/connections/save', {
    payload: connectionSetup,
    success: Schema.Struct({ id: Schema.String }),
    error,
    disableCodecs: true,
  }),
  HttpApiEndpoint.post('test', '/connections/test', {
    payload: connectionSetup,
    success: ok,
    error,
    disableCodecs: true,
  }),
  HttpApiEndpoint.post('discover', '/connections/discover', {
    payload: connectionDiscovery,
    success: discoveredModels,
    error,
    disableCodecs: true,
  }),
  HttpApiEndpoint.post('remove', '/connections/remove', {
    payload: connectionRemoval,
    success: ok,
    error,
    disableCodecs: true,
  }),
) {}

export class SearchGroup extends HttpApiGroup.make('search').add(
  HttpApiEndpoint.post('save', '/search/save', {
    payload: searchSetup,
    success: searchState,
    error,
    disableCodecs: true,
  }),
  HttpApiEndpoint.post('test', '/search/test', {
    payload: searchSetup,
    success: ok,
    error,
    disableCodecs: true,
  }),
  HttpApiEndpoint.post('removeExa', '/search/remove-exa', {
    payload: removeExaInput,
    success: searchState,
    error,
    disableCodecs: true,
  }),
) {}

/**
 * The MCP servers, and the capability switches, which start and stop the
 * servers they name; the switches' path predates the group.
 */
export class McpsGroup extends HttpApiGroup.make('mcps').add(
  HttpApiEndpoint.post('setCapability', '/integrations/set', {
    payload: Schema.Struct({ id, enabled: Schema.Boolean }),
    success: ok,
    error,
    disableCodecs: true,
  }),
  HttpApiEndpoint.post('test', '/mcps/test', {
    payload: mcpSetup,
    success: mcpTested,
    error,
    disableCodecs: true,
  }),
  HttpApiEndpoint.post('save', '/mcps/save', {
    payload: mcpSetup,
    success: mcpTested,
    error,
    disableCodecs: true,
  }),
  HttpApiEndpoint.post('remove', '/mcps/remove', {
    payload: Schema.Struct({ name: id }),
    success: ok,
    error,
    disableCodecs: true,
  }),
) {}

export class PanelsGroup extends HttpApiGroup.make('panels').add(
  HttpApiEndpoint.post('action', '/panels/action', {
    payload: Schema.Struct({
      characterKey,
      id,
      action: Schema.Literals(['remove', 'show', 'hide']),
    }),
    success: ok,
    error,
    disableCodecs: true,
  }),
) {}

export class RoutinesGroup extends HttpApiGroup.make('routines').add(
  HttpApiEndpoint.post('action', '/routines/action', {
    payload: Schema.Struct({
      characterKey,
      id,
      operation: Schema.Literals(['pause', 'resume', 'remove']),
    }),
    success: ok,
    error,
    disableCodecs: true,
  }),
  HttpApiEndpoint.post('open', '/routines/open', {
    payload: Schema.Struct({ id }),
    success: ok,
    error,
    disableCodecs: true,
  }),
) {}

export class SimulatorGroup extends HttpApiGroup.make('simulator').add(
  HttpApiEndpoint.post('character', '/simulator/character', {
    success: Schema.Unknown,
    error,
    disableCodecs: true,
  }),
) {}

export class AppUpdateGroup extends HttpApiGroup.make('appUpdate').add(
  HttpApiEndpoint.post('report', '/app-update', {
    payload: appUpdateInput,
    success: ok,
    error,
    disableCodecs: true,
  }),
) {}

export class FeaturesGroup extends HttpApiGroup.make('features').add(
  HttpApiEndpoint.post('set', '/features/set', {
    payload: featureChoice,
    success: ok,
    error,
    disableCodecs: true,
  }),
) {}

/** Pauses the WoW transport while the Rust host installs the addon, and resumes it. */
export class AddonGroup extends HttpApiGroup.make('addon').add(
  HttpApiEndpoint.post('transport', '/addon/transport', {
    payload: wowTransportInput,
    success: ok,
    error,
    disableCodecs: true,
  }),
) {}

/** Stops the server when the Rust host asks, once no turn is running. */
export class LifecycleGroup extends HttpApiGroup.make('lifecycle').add(
  HttpApiEndpoint.post('stop', '/stop', { success: ok, error, disableCodecs: true }),
) {}

/** The endpoints the webview calls; the Rust host forwards each of them. */
export class DesktopWebviewApi extends HttpApi.make('desktop')
  .add(
    StatusGroup,
    AuthGroup,
    ModelsGroup,
    ConnectionsGroup,
    SearchGroup,
    McpsGroup,
    PanelsGroup,
    RoutinesGroup,
    SimulatorGroup,
    AppUpdateGroup,
    FeaturesGroup,
  )
  .middleware(DesktopRequestErrors)
  .middleware(DesktopAuthorization) {}

/** Everything the desktop server serves: the webview's endpoints and the Rust host's own. */
export class DesktopApi extends HttpApi.make('desktop')
  .add(
    StatusGroup,
    AuthGroup,
    ModelsGroup,
    ConnectionsGroup,
    SearchGroup,
    McpsGroup,
    PanelsGroup,
    RoutinesGroup,
    SimulatorGroup,
    AppUpdateGroup,
    FeaturesGroup,
    AddonGroup,
    LifecycleGroup,
  )
  .middleware(DesktopRequestErrors)
  .middleware(DesktopAuthorization) {}
