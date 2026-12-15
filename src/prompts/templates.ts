// SPDX-License-Identifier: Apache-2.0

// The one variable syntax, shared with the server and the Prompts page: any trimmed, non-blank text with no brace
// between double braces. The name starts and ends on a non-space, so a long unclosed {{ scans in linear time. The u
// flag makes \s match a non-breaking space, as it does on the server.
export const VARIABLE = /\{\{\s*([^{}\s][^{}]*[^{}\s]|[^{}\s])\s*\}\}/gu;

/** Replaces each known variable; an unknown one stays as written, and null or undefined becomes empty. */
export function render(template: string, variables: Readonly<Record<string, unknown>>): string {
  return template.replace(VARIABLE, (match, name: string) => {
    if (!Object.hasOwn(variables, name)) {
      return match;
    }
    const value = variables[name];
    return value === null || value === undefined ? "" : String(value);
  });
}

export function scan(template: string, seen: string[]): void {
  for (const match of template.matchAll(VARIABLE)) {
    const name = match[1] as string;
    if (!seen.includes(name)) {
      seen.push(name);
    }
  }
}
