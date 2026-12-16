/** Show the first 3 and last 4 characters of an API key, dots in between. */
export function maskApiKey(key: string): string {
  if (key.length <= 12) return '••••••••••••';
  const prefix = key.substring(0, 3);
  const suffix = key.substring(key.length - 4);
  return `${prefix}${'•'.repeat(key.length - 7)}${suffix}`;
}

/** The SDK setup snippet shown on an app page, built around one key value. */
export function sdkSnippet(keyText: string): string {
  return `<BugReporterProvider
  apiKey="${keyText}"
  apiUrl="https://your-platform.com"
>`;
}
