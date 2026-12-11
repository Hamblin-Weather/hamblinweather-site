import { defineCollection } from 'astro:content';
import { z } from 'astro/zod';
import { glob } from 'astro/loaders';
import { updateCategories } from './data/update-categories';
import { forecastPaperSchema } from './lib/forecast-paper';

const updates = defineCollection({
  loader: glob({ pattern: '**/*.md', base: './src/content/updates' }),
  schema: z.object({
    title: z.string(),
    description: z.string(),
    published: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    publishedTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).optional(),
    category: z.enum(updateCategories),
    editorFormat: z.literal('rich').optional(),
    thumbnail: z.string().refine((value) => {
      if (/^\.\.\/\.\.\/blog-media\/[a-f0-9]{64}\.(?:png|jpg|gif|webp|avif)$/.test(value)) return true;
      if (/^\/(?!\/)/.test(value) && !/[\\\s]/.test(value)) return true;
      try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password; }
      catch { return false; }
    }, 'Use an uploaded thumbnail or an absolute HTTPS image URL.').optional(),
    thumbnailAlt: z.string().optional(),
    thumbnailWidth: z.number().int().positive().optional(),
    thumbnailHeight: z.number().int().positive().optional(),
  }),
});

const forecastPapers = defineCollection({
  loader: glob({ pattern: '**/*.json', base: './src/content/forecast-papers' }),
  schema: forecastPaperSchema,
});

export const collections = { updates, forecastPapers };

