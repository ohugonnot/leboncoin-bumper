export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c =>
    ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

export function escapeAttr(s) { return escapeHtml(s); }

export function timeAgo(date) {
  const sec = Math.round((Date.now() - date.getTime()) / 1000);
  if (sec < 60) return 'à l\'instant';
  if (sec < 3600) return `il y a ${Math.round(sec/60)} min`;
  if (sec < 86400) return `il y a ${Math.round(sec/3600)} h`;
  return `il y a ${Math.round(sec/86400)} j`;
}

const LBC_URL = /^https:\/\/(www\.)?leboncoin\.fr\//;

// Les URLs viennent de l'API leboncoin : on ne les met dans un href que si elles pointent vraiment vers leboncoin en https.
export function safeUrl(url) {
  return typeof url === 'string' && LBC_URL.test(url) ? url : '#';
}
