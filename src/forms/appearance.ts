import { z } from 'zod';
import { color, optionalText } from '../lib/text';

/*
 * How a public form looks: settings of the project's branding that each form may override. Fixed choices and
 * validated values only (no CSS, no HTML); the frontend turns them into classes and CSS variables.
 */
export const FONTS = ['system', 'inter', 'roboto', 'open-sans', 'lato', 'noto-sans', 'poppins', 'merriweather', 'montserrat', 'playfair-display', 'nunito', 'raleway'] as const;

export const appearanceFields = {
  font: z.enum(FONTS).nullable().optional(),
  /* card: a centred card; split: a side panel (steps, help, contact) beside the form; wide: a wider card. */
  layout: z.enum(['card', 'split', 'wide']).nullable().optional(),
  headerStyle: z.enum(['gradient', 'solid', 'image', 'minimal']).nullable().optional(),
  pattern: z.enum(['none', 'dots', 'grid', 'waves']).nullable().optional(),
  headerTextColor: color('Header text colour').nullable().optional(),
  textColor: color('Text colour').nullable().optional(),
  fieldStyle: z.enum(['outlined', 'filled', 'underlined']).nullable().optional(),
  choiceStyle: z.enum(['classic', 'cards']).nullable().optional(),
  buttonShape: z.enum(['rounded', 'pill', 'square']).nullable().optional(),
  radius: z.number().int().min(0).max(24).nullable().optional(),
  stepStyle: z.enum(['numbered', 'chips', 'bar']).nullable().optional(),
  showProgress: z.boolean().nullable().optional(),
  /* Closing date, number of steps and time needed, shown under the title. */
  showHighlights: z.boolean().nullable().optional(),
  estimatedMinutes: z.number().int().min(1).max(240).nullable().optional(),
  /* "Need help?" text of the side panel (Markdown). */
  helpText: optionalText('Help text', 2000),
  successTitle: optionalText('Success title', 120),
};
