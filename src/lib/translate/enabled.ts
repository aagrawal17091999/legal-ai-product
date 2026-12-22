/**
 * Launch switch for document translation. While false, the sidebar shows it as
 * "Coming soon", the /translate pages redirect to /chat, and POST /api/translate
 * refuses new jobs. Live since the routed Sonnet/Opus vision pipeline shipped.
 */
export const TRANSLATION_ENABLED = true;
