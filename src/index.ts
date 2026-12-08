/**
 * Public Host plugin entry; profile providers are registered by the composition root.
 * @module @zaimokuza/dsh-acp-adapter
 */

export { apply, Config, inject, name } from './host/composition/index.ts'
/** @deprecated Mount the Host plugin through Cordis so its services follow the plugin lifetime. */
export { installInstalledProfileRegistry } from './host/composition/index.ts'
