import { z } from 'zod'
import {
  hasAtMostThreeDecimals,
  QUANTITY_MAX_DECIMALS_MESSAGE,
} from '@/lib/quantity'

export const productFormSchema = z.object({
  code: z
    .string()
    .trim()
    .min(2, 'Ingresa un código válido.')
    .max(40)
    .regex(
      /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
      'Usa letras, números, puntos o guiones.',
    ),
  referenceCode: z.string().trim().max(200).optional(),
  name: z.string().trim().min(2, 'Ingresa el nombre.').max(120),
  description: z.string().trim().max(500),
  categoryId: z.string().min(1, 'Selecciona una categoría.'),
  brandId: z.string(),
  unitId: z.string().min(1, 'Selecciona una unidad.'),
  salePrice: z.coerce
    .number<number>()
    .finite()
    .min(0, 'El precio no puede ser negativo.'),
  initialStock: z
    .number()
    .min(0, 'La cantidad inicial no puede ser negativa.')
    .max(999_999_999)
    .refine(hasAtMostThreeDecimals, QUANTITY_MAX_DECIMALS_MESSAGE)
    .optional(),
  minimumStock: z.coerce
    .number<number>()
    .finite()
    .min(1, 'El stock mínimo debe ser mayor que cero.')
    .refine(hasAtMostThreeDecimals, QUANTITY_MAX_DECIMALS_MESSAGE),
})

export type ProductFormValues = z.input<typeof productFormSchema>
