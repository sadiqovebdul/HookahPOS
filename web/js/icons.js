// Neutral icons for the messenger buttons (own simple drawings, not the apps' logos).
const svg = (size, body) => `<svg class="mi" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

/** Paper plane: "send to Telegram". */
export const iconSend = (size = 16) => svg(size, `<g stroke="#2b8fd9"><path d="M21 3 10.5 13.5"/><path d="M21 3l-6.5 18-4-7.5L3 9.5 21 3z"/></g>`);
/** Speech bubble: "send to WhatsApp". */
export const iconChat = (size = 16) => svg(size, `<g stroke="#1fa05a"><path d="M20.5 11.5a8.5 8.5 0 0 1-12.3 7.6L3.5 20.5l1.4-4.6A8.5 8.5 0 1 1 20.5 11.5z"/><path d="M8.5 11.5h7M8.5 14.5h4"/></g>`);
