import { TAX_REFUSE_IN_MAX, TAX_SALES_REGIONS } from '@peable.to/contracts/vocabulary';
import type { TaxBehavior, UpdateTaxSettingsParams } from '@peable.to/shared-types/tax';

export interface CollectionSettingsForm {
  legalName: string;
  country: string;
  state: string;
  postalCode: string;
  city: string;
  line1: string;
  line2: string;
  defaultTaxCode: string;
  taxBehavior: TaxBehavior;
  /** `unregistered_consumer_sales.refuse_in`: countries and `EU` (ADR 0027 D9). */
  refuseIn: readonly string[];
}

/**
 * Saving collection settings replaces the address and the refusal list: send
 * every editable field, through the one settings save (back to draft until the
 * owner approves).
 */
export function buildCollectionSettingsBody(form: CollectionSettingsForm): UpdateTaxSettingsParams {
  const country = form.country.trim().toUpperCase();
  return {
    legal_name: form.legalName.trim() || null,
    head_office: country
      ? {
          country,
          state: form.state.trim().toUpperCase() || null,
          postal_code: form.postalCode.trim() || null,
          city: form.city.trim() || null,
          line1: form.line1.trim() || null,
          line2: form.line2.trim() || null,
        }
      : null,
    default_tax_code: form.defaultTaxCode,
    default_tax_behavior: form.taxBehavior,
    unregistered_consumer_sales: { refuse_in: [...form.refuseIn] },
  };
}

/** Whether a `refuse_in` entry is a region token (`EU`) rather than a country. */
export const isSalesRegion = (entry: string): boolean =>
  (TAX_SALES_REGIONS as readonly string[]).includes(entry);

/**
 * Adding a typed entry to the refusal list: `de` reads as `DE`, `eu` as `EU`.
 * The contract takes two letters (an ISO country, or `EU`), each once, at most
 * `TAX_REFUSE_IN_MAX`; an entry already listed leaves the list as it is.
 */
export function addRefuseIn(
  list: readonly string[],
  typed: string,
): { list: readonly string[]; error: 'invalid' | 'full' | null } {
  const entry = typed.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(entry)) return { list, error: 'invalid' };
  if (list.includes(entry)) return { list, error: null };
  if (list.length >= TAX_REFUSE_IN_MAX) return { list, error: 'full' };
  return { list: [...list, entry], error: null };
}

export function removeRefuseIn(list: readonly string[], entry: string): readonly string[] {
  return list.filter((listed) => listed !== entry);
}
