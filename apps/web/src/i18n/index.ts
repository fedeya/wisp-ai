import es from './es.json';
import type { Locale } from './config';
export { localizedPath, stripLocale, isLocale, locales, preferredLocale } from './config';
export type { Locale } from './config';
const spanish = new Map<string, string>(Object.entries(es));
export function getTranslator(locale: Locale) {
  return (source: string): string => {
    if (locale === 'en') {
      return source;
    }
    const translation = spanish.get(source.trim());
    if (translation === undefined) {
      return source;
    }
    return source.replace(source.trim(), translation);
  };
}
export const descriptions: Record<Locale, string> = {
  en: 'Your AI companion for WoW: Forever. Find gear upgrades, create macros, plan quests and set routines that remember your guide. Open source for Windows.',
  es: 'Tu compañero de IA para WoW: Forever. Mejorá tu equipo, creá macros y seguí tu guía con memoria y rutinas. Código abierto para Windows.',
};
