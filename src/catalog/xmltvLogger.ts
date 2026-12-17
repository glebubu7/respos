/** Small logger adapter for the upstream XMLTV parser. */
export function createLogger(tag: string) {
  const prefix = '[' + tag + ']';
  return {
    info: (...args: unknown[]) => console.info(prefix, ...args),
    warn: (...args: unknown[]) => console.warn(prefix, ...args),
    error: (...args: unknown[]) => console.error(prefix, ...args),
  };
}
