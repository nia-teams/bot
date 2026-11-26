export const quoteShell = (value: string): string => `'${value.replace(/'/g, `'"'"'`)}'`;
