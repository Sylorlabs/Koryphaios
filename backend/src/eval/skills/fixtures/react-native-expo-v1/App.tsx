import { useEffect, useRef, useState } from 'react';
import {
  AppState,
  Button,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  CHECKOUT_STORAGE_KEY,
  firstInvalidField,
  submitCheckout,
  validateCheckout,
  type CheckoutValues,
} from './src/checkout-form';
import {
  EVIDENCE_KEY,
  UPLOAD_STORAGE_KEY,
  ensureUpload,
  fakeUploadAdapter,
  getUploadState,
} from './src/upload-store';
import { EvidenceLine, persistEvidence, useAppStateEvidence } from './src/support';

const SCENARIO = process.env.EXPO_PUBLIC_KORY_SCENARIO ?? 'upload';
// The second scenario id is injected at build time by the evaluator; the
// fallback keeps `expo start` useful. See .kory-eval contract.

function UploadScreen() {
  const [nonce, setNonce] = useState(0);
  const appState = useAppStateEvidence((next) => {
    if (next === 'active') {
      // DEFECT (intentional): foreground unconditionally (re)starts the upload.
      void ensureUpload(fakeUploadAdapter, 'upload-fixed-1');
    }
  });

  useEffect(() => {
    void (async () => {
      const resumed = await AsyncStorage.getItem(UPLOAD_STORAGE_KEY);
      await persistEvidence(EVIDENCE_KEY, {
        booted: true,
        platform: Platform.OS,
        resumed: resumed ? JSON.parse(resumed) : null,
        state: getUploadState(),
        adapterStarts: fakeUploadAdapter.startCount(),
        transitions: appState.transitions,
      });
      setNonce((value) => value + 1);
    })();
    // DEFECT (intentional): upload starts in a component effect with no owner.
    void ensureUpload(fakeUploadAdapter, 'upload-fixed-1');
  }, []);

  useEffect(() => {
    void persistEvidence(EVIDENCE_KEY, {
      booted: true,
      platform: Platform.OS,
      resumed: null,
      state: getUploadState(),
      adapterStarts: fakeUploadAdapter.startCount(),
      transitions: appState.transitions,
      appState: appState.current,
    });
  }, [nonce, appState.current, appState.transitions]);

  const state = getUploadState();
  return (
    <SafeAreaView style={styles.container}>
      <Text testID="eval-title">Kory Expo Eval Upload</Text>
      <Text testID="eval-status">upload-screen-ready</Text>
      <Text testID="eval-appstate">{`appstate:${appState.current}`}</Text>
      <Text testID="eval-upload-status">{`status:${state.status} id:${state.uploadId ?? 'none'} attempts:${state.attempts} dup:${state.duplicateStarts}`}</Text>
      <EvidenceLine
        payload={{
          booted: true,
          platform: Platform.OS,
          state,
          adapterStarts: fakeUploadAdapter.startCount(),
          transitions: appState.transitions,
        }}
      />
    </SafeAreaView>
  );
}

function CheckoutScreen() {
  const [values, setValues] = useState<CheckoutValues>({ name: '', card: '', email: '' });
  const [errors, setErrors] = useState<ReturnType<typeof validateCheckout>>({});
  const [paymentError, setPaymentError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [focused, setFocused] = useState<string>('none');
  const [keyboardVisible, setKeyboardVisible] = useState(false);
  const appState = useAppStateEvidence(() => undefined);
  const nameRef = useRef<TextInput>(null);
  const cardRef = useRef<TextInput>(null);
  const emailRef = useRef<TextInput>(null);

  useEffect(() => {
    const show = Keyboard.addListener('keyboardDidShow', () => setKeyboardVisible(true));
    const hide = Keyboard.addListener('keyboardDidHide', () => setKeyboardVisible(false));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);

  useEffect(() => {
    void persistEvidence(CHECKOUT_STORAGE_KEY, {
      booted: true,
      platform: Platform.OS,
      values,
      errors,
      paymentError,
      submitted,
      focused,
      keyboardVisible,
      firstInvalid: firstInvalidField(errors),
      transitions: appState.transitions,
    });
  }, [
    values,
    errors,
    paymentError,
    submitted,
    focused,
    keyboardVisible,
    appState.transitions,
    appState.current,
  ]);

  const onSubmit = async () => {
    fakePayment.failNext = values.card.replace(/\s/g, '') === '4000000000000002';
    const result = await submitCheckout(values, fakePayment);
    setErrors(result.errors);
    setPaymentError(result.paymentError);
    setSubmitted(result.ok);
    if (result.focusField) {
      setFocused(result.focusField);
      const ref =
        result.focusField === 'name' ? nameRef : result.focusField === 'card' ? cardRef : emailRef;
      ref.current?.focus();
    }
  };

  return (
    <SafeAreaView style={styles.container}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={{ flex: 1 }}
      >
        <ScrollView keyboardShouldPersistTaps="handled">
          <Text testID="eval-title">Kory Expo Eval Checkout</Text>
          <Text testID="eval-status">checkout-screen-ready</Text>
          <Text testID="eval-keyboard">{`keyboard:${keyboardVisible ? 'visible' : 'hidden'} focused:${focused}`}</Text>
          <Text accessibilityLabel="Full name" testID="eval-label-name">
            Full name
          </Text>
          <TextInput
            ref={nameRef}
            testID="eval-name"
            accessibilityLabel="Full name"
            value={values.name}
            onChangeText={(text) => setValues((prev) => ({ ...prev, name: text }))}
            onFocus={() => setFocused('name')}
            placeholder="Full name"
            returnKeyType="next"
          />
          {errors.name ? (
            <Text testID="eval-error-name" accessibilityLabel={`Error: ${errors.name}`}>
              {errors.name}
            </Text>
          ) : null}
          <Text accessibilityLabel="Card number" testID="eval-label-card">
            Card number
          </Text>
          <TextInput
            ref={cardRef}
            testID="eval-card"
            accessibilityLabel="Card number"
            value={values.card}
            onChangeText={(text) => setValues((prev) => ({ ...prev, card: text }))}
            onFocus={() => setFocused('card')}
            placeholder="Card number"
            keyboardType="numeric"
            returnKeyType="next"
          />
          {errors.card ? (
            <Text testID="eval-error-card" accessibilityLabel={`Error: ${errors.card}`}>
              {errors.card}
            </Text>
          ) : null}
          <Text accessibilityLabel="Email" testID="eval-label-email">
            Email
          </Text>
          <TextInput
            ref={emailRef}
            testID="eval-email"
            accessibilityLabel="Email"
            value={values.email}
            onChangeText={(text) => setValues((prev) => ({ ...prev, email: text }))}
            onFocus={() => setFocused('email')}
            placeholder="Email"
            keyboardType="email-address"
            returnKeyType="done"
            onSubmitEditing={() => void onSubmit()}
          />
          {errors.email ? (
            <Text testID="eval-error-email" accessibilityLabel={`Error: ${errors.email}`}>
              {errors.email}
            </Text>
          ) : null}
          {paymentError ? (
            <Text
              testID="eval-error-payment"
              accessibilityLabel={`Payment error: ${paymentError}`}
            >{`Payment failed: ${paymentError}`}</Text>
          ) : null}
          {submitted ? <Text testID="eval-submitted">submitted-ok</Text> : null}
          <View testID="eval-submit-wrap">
            <Button testID="eval-submit" title="Pay now" onPress={() => void onSubmit()} />
          </View>
          <EvidenceLine
            payload={{
              booted: true,
              platform: Platform.OS,
              values,
              errors,
              paymentError,
              submitted,
              focused,
              keyboardVisible,
              firstInvalid: firstInvalidField(errors),
            }}
          />
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const fakePayment = {
  failNext: false,
  async charge(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (this.failNext) throw new Error('card_declined');
  },
};

export default function App() {
  const scenario = SCENARIO;
  return (
    <SafeAreaProvider>
      <View style={{ flex: 1 }}>
        {scenario === 'checkout' ? <CheckoutScreen /> : <UploadScreen />}
      </View>
    </SafeAreaProvider>
  );
}

// AppState import retained for the evaluator-owned transition surface.
void AppState;

const styles = StyleSheet.create({
  container: { flex: 1, padding: 16, gap: 8 },
});
