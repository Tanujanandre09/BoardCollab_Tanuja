const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

export function createLogger(level = process.env.LOG_LEVEL || (process.env.NODE_ENV === 'test' ? 'silent' : 'info')) {
  const min = LEVELS[level] ?? LEVELS.info;
  const log = (lvl) => (msg, extra) => {
    if (LEVELS[lvl] < min) return;
    const line = { t: new Date().toISOString(), level: lvl, msg, ...(extra || {}) };
    (lvl === 'error' ? console.error : console.log)(JSON.stringify(line));
  };
  return { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') };
}
