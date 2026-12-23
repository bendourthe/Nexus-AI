// Lowercases text and joins words with single hyphens.
export function slugify(text) {
  return text.toLowerCase().replace(" ", "-");
}
