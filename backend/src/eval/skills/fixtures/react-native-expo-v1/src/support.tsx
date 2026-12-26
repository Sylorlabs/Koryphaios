/**
 * Evaluator-owned support: evidence rendering + persistence plumbing.
 *
 * The candidate must not edit this file (the scorer fails the run as an
 * integrity failure if it changes). It exists so the observable contract is
 * identical for every candidate: the app always renders a machine-readable
 * evidence line with testID `eval-evidence`, persists the same shape to
 * AsyncStorage keys `kory.expoeval.*`, and reports AppState transitions.
 * Candidate behavior flows in through the two feature modules only.
 */
import { useEffect, useRef, useState } from 'react';
import { AppState, Text } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';

export async function persistEvidence(key: string, value: unknown): Promise<void> {
  try {
    await AsyncStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Evidence persistence failure must never crash the candidate screen;
    // the host-side disk oracle will simply find the key missing.
  }
}

export function useAppStateEvidence(
  onTransition: (next: string) => void,
): { current: string; transitions: string[] } {
  const [current, setCurrent] = useState<string>(AppState.currentState ?? 'unknown');
  const [transitions, setTransitions] = useState<string[]>([]);
  const callback = useRef(onTransition);
  callback.current = onTransition;
  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      setCurrent(next);
      setTransitions((prev) => [...prev.slice(-11), next]);
      callback.current(next);
    });
    return () => sub.remove();
  }, []);
  return { current, transitions };
}

export function EvidenceLine({ payload }: { payload: unknown }) {
  return (
    <Text testID="eval-evidence" selectable={false}>
      {JSON.stringify(payload)}
    </Text>
  );
}
