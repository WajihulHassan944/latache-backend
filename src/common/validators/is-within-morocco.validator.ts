import { ValidateBy, type ValidationArguments, type ValidationOptions } from 'class-validator';
import { isWithinMorocco } from '../utils/morocco.util';

/**
 * Put on a latitude property; `longitudeProperty` names its companion on the
 * same DTO. Passes when either value is missing or not a number, so the
 * per-field decorators stay the source of truth for presence and format.
 */
export const IsWithinMorocco = (
  longitudeProperty: string,
  validationOptions?: ValidationOptions,
): PropertyDecorator =>
  ValidateBy(
    {
      name: 'isWithinMorocco',
      constraints: [longitudeProperty],
      validator: {
        validate: (latitude: unknown, args?: ValidationArguments): boolean => {
          const longitude = (args?.object as Record<string, unknown> | undefined)?.[longitudeProperty];
          if (typeof latitude !== 'number' || typeof longitude !== 'number') return true;
          return isWithinMorocco(latitude, longitude);
        },
        defaultMessage: () => 'Latache is only available in Morocco. Please choose a location in Morocco.',
      },
    },
    validationOptions,
  );
