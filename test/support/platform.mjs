// Fake process.platform, so a test can take the Windows or the POSIX branch on any machine.

const realPlatform = process.platform;

/** Run as if on `platform`. @param {NodeJS.Platform} platform */
export const onPlatform = (platform) => Object.defineProperty(process, 'platform', { value: platform, configurable: true });

/** Undo onPlatform: call it in afterEach. */
export const restorePlatform = () => onPlatform(realPlatform);
