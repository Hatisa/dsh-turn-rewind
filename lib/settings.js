import z from '@deepseek-ai/schemastery';
import { resolveConfig } from './engine.js';
/**
 * Namespace join key shared by the host section and the browser settings card.
 *
 * DSH 0.1.5 removed the `settingsNamespace` helper and made `SettingsNamespace`
 * a compile-time-only brand, so a plain lowercase literal is the entire runtime
 * value — the upstream convention (`const CHAT_SETTINGS_NAMESPACE = 'ui-chat'`).
 * The literal satisfies 0.1.5's registration grammar `/^[a-z][a-z0-9-]*$/` and is
 * the exact key both browser settings transports use.
 */
export const TURN_REWIND_SETTINGS_NAMESPACE = 'turn-rewind';
function isVolatileValue(value) {
    return value !== null && typeof value === 'object' && typeof value.get === 'function';
}
/**
 * Project loader-owned volatile Config values onto plain values.
 *
 * DSH 0.3 updates the wrapper objects in place and emits
 * `loader/volatile-update`; reading them again is the only supported way to
 * observe the new values. Older hosts pass plain values, which pass through.
 * @param config - the plugin Config handed to the service constructor.
 * @returns a shallow copy with every volatile wrapper replaced by its value.
 */
export function unwrapVolatileConfig(config = {}) {
    const result = {};
    for (const [key, value] of Object.entries(config)) {
        result[key] = isVolatileValue(value) ? value.get() : value;
    }
    return result;
}
/** Older Schemastery releases have no volatile marker; their settings provider owns updates. */
function volatileWhenSupported(schema) {
    const compatible = schema;
    return typeof compatible.volatile === 'function' ? compatible.volatile() : schema;
}
/** Shared schema for the legacy settings namespace and DSH 0.1.7 Config form. */
export const TurnRewindSettingsSchema = (() => {
    const defaults = tunableSettings(resolveConfig({}));
    return z.object({
        maxRestorePoints: volatileWhenSupported(z.number().step(1).min(1).default(defaults.maxRestorePoints)),
        maxTurnCheckpointsPerSession: volatileWhenSupported(z.number().step(1).min(1).default(defaults.maxTurnCheckpointsPerSession)),
        maxFiles: volatileWhenSupported(z.number().step(1).min(1).default(defaults.maxFiles)),
        maxFileBytes: volatileWhenSupported(z.number().step(1).min(1).default(defaults.maxFileBytes)),
        maxSnapshotBytes: volatileWhenSupported(z.number().step(1).min(1).default(defaults.maxSnapshotBytes)),
        planTtlMs: volatileWhenSupported(z.number().step(1).min(1).default(defaults.planTtlMs)),
        staleLockMs: volatileWhenSupported(z.number().step(1).min(1).default(defaults.staleLockMs)),
        turnCheckpointMode: volatileWhenSupported(z.union(['off', 'auto', 'git-native', 'legacy']).default(defaults.turnCheckpointMode)),
        turnCheckpointTimeoutMs: volatileWhenSupported(z.number().step(1).min(1).default(defaults.turnCheckpointTimeoutMs)),
        turnCheckpointMaxNewBytes: volatileWhenSupported(z.number().step(1).min(1).default(defaults.turnCheckpointMaxNewBytes)),
        turnCheckpointTrust: volatileWhenSupported(z.union(['fast', 'strict']).default(defaults.turnCheckpointTrust)),
    });
})();
/** Project one resolved configuration onto the settings namespace subset. */
function tunableSettings(resolved) {
    return {
        maxRestorePoints: resolved.maxRestorePoints,
        maxTurnCheckpointsPerSession: resolved.maxTurnCheckpointsPerSession,
        maxFiles: resolved.maxFiles,
        maxFileBytes: resolved.maxFileBytes,
        maxSnapshotBytes: resolved.maxSnapshotBytes,
        planTtlMs: resolved.planTtlMs,
        staleLockMs: resolved.staleLockMs,
        turnCheckpointMode: resolved.turnCheckpointMode,
        turnCheckpointTimeoutMs: resolved.turnCheckpointTimeoutMs,
        turnCheckpointMaxNewBytes: resolved.turnCheckpointMaxNewBytes,
        turnCheckpointTrust: resolved.turnCheckpointTrust,
    };
}
/**
 * Register the `turn-rewind` settings namespace and apply its resolved value to the
 * running engine. The composition entry (from `cordis.patch.yml`) is the base layer;
 * the user layer persists through the DSH settings provider. `storageDir` is never
 * carried by the namespace: the storage root must not move while the engine runs.
 *
 * `settings` is an optional service, so the whole wiring stays behind
 * `ctx.inject(['settings'], …)`: a host without a provider keeps running on the
 * composition entry alone.
 */
export function installTurnRewindSettings(ctx, config, engine) {
    const readConfig = () => unwrapVolatileConfig(config);
    const entry = tunableSettings(resolveConfig(readConfig()));
    let source = () => entry;
    const hooks = {
        setSource: (current) => { source = current; },
        onChange: () => {
            try {
                engine.updateConfig({ ...readConfig(), ...source() });
            }
            catch (error) {
                ctx.logger.warn(`[turn-rewind] could not apply settings update: ${error instanceof Error ? error.message : String(error)}`);
            }
        },
    };
    // DSH 0.3 projects volatile Config fields into its generated settings form.
    // The loader mutates those wrappers in place and emits this event; the
    // legacy settings-provider callback below is not installed on that path.
    if (Object.values(config).some(isVolatileValue) && typeof ctx.on === 'function') {
        // The bundled Cordis event map predates this Loader event; the listener
        // still runs on this plugin's context and is disposed with it.
        const events = ctx;
        events.on('loader/volatile-update', () => {
            try {
                engine.updateConfig(readConfig());
            }
            catch (error) {
                ctx.logger.warn(`[turn-rewind] could not apply settings update: ${error instanceof Error ? error.message : String(error)}`);
            }
        });
    }
    ctx.inject(['settings'], (scope) => {
        const provider = scope.settings;
        // 0.1.5 owns the canonical wiring on the provider itself; it also suppresses the
        // detach fallback while the consumer is unloading, which the deleted free
        // function did not do.
        if (typeof provider.installSection === 'function') {
            provider.installSection(ctx, TURN_REWIND_SETTINGS_NAMESPACE, TurnRewindSettingsSchema, entry, hooks);
            return;
        }
        // DSH 0.1.7 projects the plugin's Config schema instead of registering a
        // separate namespace. Its settings service exposes neither old method.
        if (typeof provider.register !== 'function')
            return;
        // Older hosts shipped that wiring only as the free `installSettingsSection`,
        // which 0.1.5 removed, so reproduce its body against `register` + `scope.get()`
        // + `scope.watch()` — present in every supported version.
        const settingsScope = provider.register(TURN_REWIND_SETTINGS_NAMESPACE, TurnRewindSettingsSchema, { base: entry });
        hooks.setSource(() => settingsScope.get());
        scope.effect(() => () => {
            hooks.setSource(() => entry);
            hooks.onChange();
        });
        hooks.onChange();
        settingsScope.watch(() => { hooks.onChange(); });
    });
}
