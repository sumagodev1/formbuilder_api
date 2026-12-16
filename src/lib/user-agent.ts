/*
 * The browser, operating system and kind of device of a session, from its User-Agent header (as the session list shows
 * them). Good enough to recognise a session: never used to decide anything.
 */
export interface Device {
  browser: string;
  os: string;
  type: 'Desktop' | 'Mobile' | 'Tablet' | 'Unknown';
}

const BROWSERS: [RegExp, string][] = [
  [/Edg(e|A|iOS)?\/[\d.]+/, 'Edge'],
  [/OPR\/|Opera/, 'Opera'],
  [/SamsungBrowser\//, 'Samsung Internet'],
  [/Firefox\/|FxiOS\//, 'Firefox'],
  [/Chrome\/|CriOS\//, 'Chrome'],
  [/Safari\//, 'Safari'],
  [/curl\//, 'curl'],
  [/PostmanRuntime\//, 'Postman'],
  [/node|undici|axios|supertest/i, 'Script'],
];
const SYSTEMS: [RegExp, string][] = [
  [/Windows NT/, 'Windows'],
  [/iPhone|iPad|iPod/, 'iOS'],
  [/Android/, 'Android'],
  [/Mac OS X|Macintosh/, 'macOS'],
  [/CrOS/, 'ChromeOS'],
  [/Linux/, 'Linux'],
];

export function deviceOf(userAgent: string | null | undefined): Device {
  const ua = userAgent ?? '';
  if (!ua) return { browser: 'Unknown', os: 'Unknown', type: 'Unknown' };
  const browser = BROWSERS.find(([re]) => re.test(ua))?.[1] ?? 'Other';
  const os = SYSTEMS.find(([re]) => re.test(ua))?.[1] ?? 'Other';
  const type = /iPad|Tablet/.test(ua) || (/Android/.test(ua) && !/Mobile/.test(ua)) ? 'Tablet' : /Mobi|iPhone|Android/.test(ua) ? 'Mobile' : os === 'Other' ? 'Unknown' : 'Desktop';
  return { browser, os, type };
}
