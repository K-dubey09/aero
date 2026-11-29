import pkg from '../../package.json'

/**
 * Single source of truth for the running app version — package.json.
 * Health endpoints, telemetry and diagnostics all read from here, so a
 * release bump can never drift from what the code reports.
 */
export const APP_VERSION: string = pkg.version
