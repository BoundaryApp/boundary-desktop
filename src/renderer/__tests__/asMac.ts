/**
 * Import this before anything that reads `product/thisHost.ts`: the window then reads as macOS, so
 * a test can assert the macOS wording. jsdom's own user agent names no Mac.
 */
Object.defineProperty(window.navigator, 'userAgent', {
  configurable: true,
  value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
});
