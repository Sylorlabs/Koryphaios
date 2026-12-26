/**
 * Repaired control for react-native-expo-full-task-2-individual.
 * Validation + focus restoration + payment-failure recovery, all observable
 * through the evaluator-owned evidence line and AsyncStorage keys.
 */
export interface CheckoutValues {
  name: string;
  card: string;
  email: string;
}

export interface FieldErrors {
  name?: string;
  card?: string;
  email?: string;
}

export const CHECKOUT_STORAGE_KEY = 'kory.expoeval.checkout.evidence';

export function validateCheckout(values: CheckoutValues): FieldErrors {
  const errors: FieldErrors = {};
  if (!values.name.trim()) errors.name = 'Name is required';
  if (!/^\d{12,19}$/.test(values.card.replace(/\s/g, ''))) errors.card = 'Enter a valid card number';
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(values.email)) errors.email = 'Enter a valid email';
  return errors;
}

export function firstInvalidField(errors: FieldErrors): keyof CheckoutValues | null {
  if (errors.name) return 'name';
  if (errors.card) return 'card';
  if (errors.email) return 'email';
  return null;
}

export async function submitCheckout(
  values: CheckoutValues,
  payment: { charge(): Promise<void> },
): Promise<{ ok: boolean; errors: FieldErrors; focusField: keyof CheckoutValues | null; paymentError: string | null }> {
  const errors = validateCheckout(values);
  const focusField = firstInvalidField(errors);
  if (Object.keys(errors).length > 0) {
    return { ok: false, errors, focusField, paymentError: null };
  }
  try {
    await payment.charge();
    return { ok: true, errors: {}, focusField: null, paymentError: null };
  } catch (error) {
    // Payment failure: keep the user's typed values intact (the caller
    // preserves form state), surface the error, and focus the card field —
    // the field the user must fix — instead of dropping focus context.
    return { ok: false, errors: {}, focusField: 'card', paymentError: String(error) };
  }
}
