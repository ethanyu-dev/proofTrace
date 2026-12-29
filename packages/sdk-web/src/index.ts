export * from './types.js';
export * from './ids.js';
export * from './transport.js';
export * from './core.js';
export * from './plugins/console.js';
export * from './plugins/lifecycle.js';
export * from './plugins/error.js';
export * from './plugins/network-ignore-presets.js';
export * from './plugins/network.js';
export * from './plugins/dom-selector.js';
export * from './plugins/vitals.js';
export * from './plugins/frustration.js';
export * from './plugins/security.js';
export * from './plugins/replay.js';
export {
  PROOFTRACE_REPLAY_BRIDGE_KEY,
  WUJIE_SANDBOX_IFRAME_SELECTOR,
  detectMicroFrontendEnvironment,
  isWujieShadowHostActive,
  type HostBridgeRecordOptions,
  type HostReplayBridge,
  type MicroFrontendEnvironment,
} from './replay/microfrontend.js';
export {
  installHostReplayBridge,
  type HostBridgeRecorderFn,
  type HostReplayBridgeOptions,
} from './replay/host-bridge.js';
export {
  createCrossRealmHostRecorder,
  type CrossRealmRecorderController,
  type CrossRealmRecorderOptions,
} from './replay/cross-realm-recorder.js';
export {
  absolutifyCssUrls,
  extractStylesheetCssText,
  patchShadowStylesInEvent,
} from './replay/shadow-css.js';
