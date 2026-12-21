import type { EnvironmentInfo, PlatformKind } from '../types/geoproof';

interface NavigatorWithStandalone extends Navigator {
  standalone?: boolean;
}

interface WindowWithWebviewHints extends Window {
  TelegramWebviewProxy?: unknown;
}

const IN_APP_PATTERNS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: 'Telegram', pattern: /Telegram/i },
  { name: 'WhatsApp', pattern: /WhatsApp/i },
  { name: 'Instagram', pattern: /Instagram/i },
  { name: 'VK', pattern: /VKAndroidApp|VKClient|\bVK\b/i },
  { name: 'Facebook', pattern: /FBAN|FBAV|FB_IAB|FBIOS|Messenger/i },
  { name: 'Viber', pattern: /Viber/i },
  { name: 'Line', pattern: /\bLine\//i },
  { name: 'WeChat', pattern: /MicroMessenger/i },
];

function detectPlatform(ua: string, nav?: Navigator): PlatformKind {
  if (/iPhone|iPad|iPod/i.test(ua)) {
    return 'ios';
  }
  if (nav && nav.platform === 'MacIntel' && (nav.maxTouchPoints ?? 0) > 1) {
    return 'ios';
  }
  if (/Android/i.test(ua)) {
    return 'android';
  }
  return 'desktop';
}

function detectInAppBrowser(ua: string, win?: Window): string | null {
  const webviewWin = win as WindowWithWebviewHints | undefined;
  if (webviewWin && typeof webviewWin.TelegramWebviewProxy !== 'undefined') {
    return 'Telegram';
  }

  for (const entry of IN_APP_PATTERNS) {
    if (entry.pattern.test(ua)) {
      return entry.name;
    }
  }

  if (/;\s*wv\)/i.test(ua)) {
    return 'WebView';
  }

  return null;
}

function detectStandalone(win?: Window, nav?: Navigator): boolean {
  const navStandalone = (nav as NavigatorWithStandalone | undefined)?.standalone;
  if (navStandalone === true) {
    return true;
  }

  if (win && typeof win.matchMedia === 'function') {
    try {
      if (win.matchMedia('(display-mode: standalone)').matches) {
        return true;
      }
    } catch {
      // Игнорируем ошибку matchMedia в нестандартных окружениях.
    }
  }

  return false;
}

export function detectEnvironment(win?: Window, nav?: Navigator): EnvironmentInfo {
  const targetWin = win ?? (typeof window !== 'undefined' ? window : undefined);
  const targetNav = nav ?? (typeof navigator !== 'undefined' ? navigator : undefined);

  const ua = targetNav?.userAgent ?? '';
  const platform = detectPlatform(ua, targetNav);
  const isStandalone = detectStandalone(targetWin, targetNav);
  const inAppBrowserName = detectInAppBrowser(ua, targetWin);
  const isInAppBrowser = inAppBrowserName !== null;

  const isSecureContext =
    typeof targetWin?.isSecureContext === 'boolean'
      ? targetWin.isSecureContext
      : false;

  const isOnline =
    typeof targetNav?.onLine === 'boolean' ? targetNav.onLine : true;

  const isChrome =
    /Chrome|CriOS/i.test(ua) &&
    !/Edg|EdgA|EdgiOS|OPR|OPT|YaBrowser|SamsungBrowser/i.test(ua);

  const isSafari =
    !isChrome &&
    !/FxiOS|Firefox|Edg|EdgA|EdgiOS|OPR|OPiOS|Android/i.test(ua) &&
    (/Safari/i.test(ua) || (platform === 'ios' && /AppleWebKit/i.test(ua) && !isInAppBrowser));

  return {
    platform,
    isStandalone,
    isInAppBrowser,
    inAppBrowserName,
    isSecureContext,
    isOnline,
    isSafari,
    isChrome,
  };
}
