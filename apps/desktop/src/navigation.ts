export type NavigationDecision =
  | { readonly action: 'allow' }
  | { readonly action: 'open-external'; readonly url: string }
  | { readonly action: 'block' };

/**
 * Decides how the desktop main window handles a navigation or new-window
 * request: same-origin URLs stay in the app, external http/https URLs open in
 * the system browser, and every other scheme is blocked.
 */
export function classifyNavigation(
  rawUrl: string,
  appOrigin: string,
): NavigationDecision {
  let app: URL;
  try {
    app = new URL(appOrigin);
  } catch {
    return { action: 'block' };
  }
  let target: URL;
  try {
    target = new URL(rawUrl);
  } catch {
    return { action: 'block' };
  }
  if (target.origin === app.origin) {
    return { action: 'allow' };
  }
  if (target.protocol === 'http:' || target.protocol === 'https:') {
    return { action: 'open-external', url: target.href };
  }
  return { action: 'block' };
}
