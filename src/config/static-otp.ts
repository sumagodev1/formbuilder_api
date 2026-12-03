/*
 * A fixed OTP for a developer's own machine (STATIC_OTP, e.g. 666666): no e-mail or SMS is sent and this code is the OTP.
 * It counts only where both are true: NODE_ENV is development, and the app's address is localhost. Anywhere else it is
 * ignored: a fixed code there would let anyone sign in as anyone.
 */
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

export function staticOtpFor(nodeEnv: string, appUrl: string, code: string | undefined): string | null {
  if (!code || nodeEnv !== 'development') return null;
  try {
    return LOCAL_HOSTS.includes(new URL(appUrl).hostname) ? code : null;
  } catch {
    return null;
  }
}
