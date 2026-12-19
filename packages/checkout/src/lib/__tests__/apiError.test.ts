import { expect, test } from 'bun:test';
import { translator } from '../../i18n';
import { fieldErrorOf } from '../apiError';

/** What the SDK throws for a gateway refusal: the envelope's code, status and param. */
function refusal(code: string, param?: string) {
  return Object.assign(new Error('this merchant does not sell in ES until it is registered'), {
    code,
    status: 400,
    ...(param ? { param } : {}),
  });
}

test('a merchant that does not sell where the payer is reads in their language, at the country field', () => {
  const error = refusal('tax_registration_required', 'customer_details[address][country]');
  expect(fieldErrorOf(error, 'fallback', translator('en'))).toEqual({
    param: 'customer_details.address.country',
    message:
      'This merchant doesn’t sell to your location yet, so this order cannot be paid. Nothing was charged.',
  });
  expect(fieldErrorOf(error, 'fallback', translator('es'))).toEqual({
    param: 'customer_details.address.country',
    message:
      'Este comercio aún no vende en tu ubicación, así que este pedido no se puede pagar. No se ha cobrado nada.',
  });
  // Never the gateway's English.
  expect(fieldErrorOf(error, 'fallback', translator('de')).message).not.toContain('merchant');
});
