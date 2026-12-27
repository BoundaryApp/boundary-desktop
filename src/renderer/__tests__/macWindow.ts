/**
 * Makes the test file's window a Mac's. Import it before the module under test:
 * `product/thisHost.ts` reads the system when it loads. `loadOn` covers one module at a time.
 */
Object.defineProperty(window.navigator, 'userAgent', {
  configurable: true,
  value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
});

export {};
