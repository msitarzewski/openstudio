/**
 * Simple console logger with timestamps and log levels
 */

const LOG_LEVELS = {
  INFO: 'INFO',
  WARN: 'WARN',
  ERROR: 'ERROR'
};

/**
 * Format timestamp in ISO format
 * @returns {string} ISO timestamp
 */
function getTimestamp() {
  return new Date().toISOString();
}

/** Visitors choose some of what is logged. It must not look like entries of its own, or fill the disk. */
const clean = (value) => (typeof value === 'string' ? value.slice(0, 4000).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ') : value);

/**
 * Log info message
 * @param {string} message - Log message
 * @param {...any} args - Additional arguments
 */
export function info(message, ...args) {
  console.log(`[${getTimestamp()}] [${LOG_LEVELS.INFO}]`, clean(message), ...args.map(clean));
}

/**
 * Log warning message
 * @param {string} message - Log message
 * @param {...any} args - Additional arguments
 */
export function warn(message, ...args) {
  console.warn(`[${getTimestamp()}] [${LOG_LEVELS.WARN}]`, clean(message), ...args.map(clean));
}

/**
 * Log error message
 * @param {string} message - Log message
 * @param {...any} args - Additional arguments
 */
export function error(message, ...args) {
  console.error(`[${getTimestamp()}] [${LOG_LEVELS.ERROR}]`, clean(message), ...args.map(clean));
}

export default { info, warn, error };
