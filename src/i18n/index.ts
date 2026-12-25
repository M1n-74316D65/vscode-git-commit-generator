import { en } from './en';
import { es } from './es';

export const translations = {
  en,
  es,
};

export type Language = keyof typeof translations;
export type Translation = typeof en;

export function getTranslation(lang: string): Translation {
  if (Object.hasOwn(translations, lang)) {
    return translations[lang as Language];
  }
  return translations.en;
}

export function formatMessage(template: string, ...args: string[]): string {
  return template.replace(/\{(\d+)\}/g, (match, rawIndex: string) => {
    const index = Number(rawIndex);
    return index < args.length ? args[index] : match;
  });
}
