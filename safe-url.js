const LBC_URL = /^https:\/\/(www\.)?leboncoin\.fr\//;

// Shared by popup and service worker: URLs come from the leboncoin API, only open real leboncoin https ones.
export function isLeboncoinUrl(url) {
  return typeof url === 'string' && LBC_URL.test(url);
}
