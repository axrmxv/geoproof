import { describe, expect, it } from 'vitest';
import { detectEnvironment } from '../../src/platform/environment';

function createMockWindow(options: {
  isSecureContext?: boolean;
  standaloneMedia?: boolean;
  telegramProxy?: boolean;
} = {}): Window {
  const mockWin = {
    isSecureContext: options.isSecureContext ?? true,
    matchMedia: (query: string) => ({
      matches:
        query === '(display-mode: standalone)' && Boolean(options.standaloneMedia),
      media: query,
    }),
    ...(options.telegramProxy ? { TelegramWebviewProxy: {} } : {}),
  };
  return mockWin as unknown as Window;
}

function createMockNavigator(options: {
  userAgent: string;
  platform?: string;
  maxTouchPoints?: number;
  standalone?: boolean;
  onLine?: boolean;
}): Navigator {
  const mockNav = {
    userAgent: options.userAgent,
    platform: options.platform ?? '',
    maxTouchPoints: options.maxTouchPoints ?? 0,
    standalone: options.standalone,
    onLine: options.onLine ?? true,
  };
  return mockNav as unknown as Navigator;
}

describe('detectEnvironment (определение платформы и окружения)', () => {
  it('определяет Android Chrome в обычной вкладке', () => {
    const env = detectEnvironment(
      createMockWindow({ isSecureContext: true }),
      createMockNavigator({
        userAgent:
          'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.6367.82 Mobile Safari/537.36',
      }),
    );

    expect(env).toEqual({
      platform: 'android',
      isStandalone: false,
      isInAppBrowser: false,
      inAppBrowserName: null,
      isSecureContext: true,
      isOnline: true,
      isSafari: false,
      isChrome: true,
    });
  });

  it('определяет iPhone Safari в обычной вкладке', () => {
    const env = detectEnvironment(
      createMockWindow({ isSecureContext: true }),
      createMockNavigator({
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
        platform: 'iPhone',
        maxTouchPoints: 5,
      }),
    );

    expect(env).toEqual({
      platform: 'ios',
      isStandalone: false,
      isInAppBrowser: false,
      inAppBrowserName: null,
      isSecureContext: true,
      isOnline: true,
      isSafari: true,
      isChrome: false,
    });
  });

  it('определяет iOS standalone (запуск с иконки) и iPadOS desktop-mode', () => {
    const iosStandalone = detectEnvironment(
      createMockWindow({ isSecureContext: true }),
      createMockNavigator({
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
        standalone: true,
      }),
    );

    expect(iosStandalone.platform).toBe('ios');
    expect(iosStandalone.isStandalone).toBe(true);
    expect(iosStandalone.isSafari).toBe(true);
    expect(iosStandalone.isInAppBrowser).toBe(false);

    const ipadDesktopUa = detectEnvironment(
      createMockWindow({ isSecureContext: true, standaloneMedia: true }),
      createMockNavigator({
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
        platform: 'MacIntel',
        maxTouchPoints: 5,
      }),
    );

    expect(ipadDesktopUa.platform).toBe('ios');
    expect(ipadDesktopUa.isStandalone).toBe(true);
  });

  it('распознаёт встроенные браузеры мессенджеров (Telegram, Instagram, VK, WhatsApp)', () => {
    const telegramEnv = detectEnvironment(
      createMockWindow({ telegramProxy: true }),
      createMockNavigator({
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
      }),
    );
    expect(telegramEnv.isInAppBrowser).toBe(true);
    expect(telegramEnv.inAppBrowserName).toBe('Telegram');

    const instagramEnv = detectEnvironment(
      createMockWindow(),
      createMockNavigator({
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/21E219 Instagram 320.0.0.18.107',
      }),
    );
    expect(instagramEnv.isInAppBrowser).toBe(true);
    expect(instagramEnv.inAppBrowserName).toBe('Instagram');

    const vkEnv = detectEnvironment(
      createMockWindow(),
      createMockNavigator({
        userAgent:
          'Mozilla/5.0 (Linux; Android 13; SM-G991B) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36 VKAndroidApp/8.55',
      }),
    );
    expect(vkEnv.isInAppBrowser).toBe(true);
    expect(vkEnv.inAppBrowserName).toBe('VK');

    const whatsappEnv = detectEnvironment(
      createMockWindow(),
      createMockNavigator({
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 WhatsApp/2.24.6',
      }),
    );
    expect(whatsappEnv.isInAppBrowser).toBe(true);
    expect(whatsappEnv.inAppBrowserName).toBe('WhatsApp');
  });

  it('корректно отражает isSecureContext = false и офлайн-состояние', () => {
    const insecureEnv = detectEnvironment(
      createMockWindow({ isSecureContext: false }),
      createMockNavigator({
        userAgent:
          'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.6367.82 Mobile Safari/537.36',
        onLine: false,
      }),
    );

    expect(insecureEnv.isSecureContext).toBe(false);
    expect(insecureEnv.isOnline).toBe(false);
  });
});
