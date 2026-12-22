// Interface language. English text in the code is the key; other languages live in their own dictionary.
import ru from "./ru.js";

export const LANGUAGES = [["en", "English"], ["ru", "Русский"]];
export const LANG = document.documentElement.lang === "ru" ? "ru" : "en"; // chosen by the server, see chat/language.py

const dictionary = { ru }[LANG] || {};
const pluralRules = new Intl.PluralRules(LANG);

export function fill(text, params) {
  return params ? text.replace(/\{(\w+)\}/g, (hole, key) => params[key] ?? hole) : text;
}

export const tr = (text, params) => fill(dictionary[text] ?? text, params);

// trn(3, "{n} member", "{n} members"): a dictionary keys its forms by the plural one.
export function trn(n, one, other) {
  const category = pluralRules.select(n);
  const forms = dictionary[other];
  return fill(forms ? forms[category] ?? forms.many : category === "one" ? one : other, { n });
}

export function setLanguage(code) {
  document.cookie = `django_language=${code}; path=/; max-age=31536000; samesite=lax`;
}
