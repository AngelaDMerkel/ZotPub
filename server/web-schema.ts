import { readFileSync } from 'node:fs';

type Schema = {
  itemTypes: Record<string, { fields: string[]; baseFields?: Record<string, string>; titleField?: string; nativeDates?: string[]; creators: string[] }>;
  labels: {
    itemTypes: Record<string, string>;
    fields: Record<string, string>;
    creatorTypes: Record<string, string>;
  };
};
export const schema: Schema = JSON.parse(readFileSync(new URL('./web-schema.json', import.meta.url), 'utf8'));
