// @euta/input-os — optional OS-level input adapter (ADR-013).
// Usage: runScript(path, { inputDrivers: { os: createOsInputDriverFactory() } })
export { createOsInputDriverFactory, OsInputDriver, OsInputUnsupportedError, OsInputNotPreparedError, type OsInputOptions } from './driver.js';
export { robotjsBackend, loadRobot, OsInputBackendError, MAC_PERMISSION_HELP, type OsBackend, type MouseButton } from './backend.js';
export {
  contentOrigin,
  toScreenPoint,
  viewportToScreen,
  toBackendUnits,
  detectCoordinateSpace,
  pathPoints,
  OffscreenTargetError,
  type WindowMetrics,
  type Box,
  type Point,
  type CoordinateSpace,
  type ScreenPointInput,
} from './geometry.js';
export { parseKeyChord, selectAllChord, UnknownKeyError, type KeyChord, type Modifier } from './keys.js';

import { createOsInputDriverFactory } from './driver.js';
/** Default factory (robotjs backend) — what CLI/MCP auto-detection loads. */
export const osInputDriverFactory = createOsInputDriverFactory();
