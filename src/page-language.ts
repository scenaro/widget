/** Wording used when the script tag gives no label of its own. */
const FRENCH = {
  adviser: 'Conseiller',
  askAdvice: 'Demander conseil',
  available: 'Disponible',
  chat: 'Par écrit',
  immersive: 'En immersion',
  waiting: 'Le chat écrit arrive bientôt.',
  loading: 'Chargement en cours',
};

const ENGLISH: typeof FRENCH = {
  adviser: 'Adviser',
  askAdvice: 'Ask for advice',
  available: 'Available',
  chat: 'In writing',
  immersive: 'Immersive',
  waiting: 'Written chat is coming soon.',
  loading: 'Loading',
};

/** Follows <html lang>. Pages that declare no language keep the French wording. */
export function defaultLabels(): typeof FRENCH {
  const language = document.documentElement.lang.trim().toLowerCase().split(/[-_]/)[0];
  return language === '' || language === 'fr' ? FRENCH : ENGLISH;
}
