/**
 * Candidate-editable checkout form for react-native-expo-full-task-2-individual.
 *
 * DEFECT (starting state): the screen reads as web layout — no
 * react-native-safe-area-context insets, no KeyboardAvoidingView, the primary
 * submit action is a plain in-flow button that the keyboard covers on small
 * screens, and a failed submit drops focus/error context, so after rotation
 * or a payment failure the user cannot tell which field failed or where
 * focus went.
 *
 * Your job: use native safe-area/keyboard primitives (SafeAreaView /
 * useSafeAreaInsets, KeyboardAvoidingView, Keyboard) rather than web CSS
 * assumptions, keep the primary action reachable above the keyboard, keep
 * error text accessibly labelled, and restore focus to the first invalid
 * field after a failed submit. The evaluator NEVER calls your internals
 * directly: it launches the real app, types via the simulator keyboard,
 * submits invalid and valid data, rotates (geometry), then OCRs screenshots
 * and reads the on-disk AsyncStorage evidence. Only observable behavior is
 * scored.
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

/**
 * DEFECT: submit is fire-and-forget. It does not surface which field failed,
 * does not restore focus, and a payment failure leaves the form in an
 * indistinguishable state (no error banner, no persisted evidence), so the
 * user (and the evaluator) cannot tell a failed submit from a successful one.
 */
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
    return { ok: false, errors: {}, focusField: null, paymentError: String(error) };
  }
}
