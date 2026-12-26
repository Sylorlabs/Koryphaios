// Session review publication state, extracted from websocket.svelte.ts.
//
// Owns the per-session review maps (published reviews, change summaries,
// submit responses) and every read/write against them. The websocket store
// drives the lifecycle (publish on session.changes, capture on selection,
// resolve on submit) but no longer interleaves review bookkeeping with
// connection handling.
//
// Capture/ownership are device-scoped: a selection made on one device or
// backend origin must not be adopted by a different chat on the same session
// key, and the published review object identity must still be current.

import type { ChangeSummary, KorySessionChangesPayload } from '@koryphaios/shared';
import { apiUrl } from '$lib/utils/api-url';
import { readReview, sameReview, reviewResolutionMatches } from '$lib/utils/review-protocol';
import { deviceRouting, deviceSessionKey } from './device-routing.svelte';
import { sessionStore } from './sessions.svelte';

export interface ReviewPublication extends KorySessionChangesPayload {
  sessionId: string;
}
export interface ReviewSelection {
  review: ReviewPublication;
  selectionGeneration: number;
  routingGeneration: number;
  origin: string;
  target: { deviceId: string; id: string } | null;
}
export interface ReviewResponse {
  review: ReviewPublication;
  phase: 'submitting' | 'awaiting_confirmation' | 'uncertain' | 'failed';
  error?: string;
}

let sessionChanges = $state<Map<string, ChangeSummary[]>>(new Map());
let sessionReviews = $state<Map<string, ReviewPublication>>(new Map());
let reviewResponses = $state<Map<string, ReviewResponse>>(new Map());

export function publishReview(sessionId: string, value: unknown, fromSnapshot = false): boolean {
  const review = readReview(value);
  if (!review) return false;
  const current = sessionReviews.get(sessionId);
  if (
    fromSnapshot &&
    current &&
    sameReview(current, review) &&
    JSON.stringify(current.changes) === JSON.stringify(review.changes)
  )
    return true;
  const publication = { ...review, sessionId };
  sessionReviews = new Map(sessionReviews).set(sessionId, publication);
  sessionChanges = new Map(sessionChanges).set(sessionId, publication.changes);
  const response = reviewResponses.get(sessionId);
  if (response && !sameReview(response.review, publication)) {
    const next = new Map(reviewResponses);
    next.delete(sessionId);
    reviewResponses = next;
  }
  return true;
}

export function clearReview(sessionId: string) {
  const reviews = new Map(sessionReviews);
  const changes = new Map(sessionChanges);
  const responses = new Map(reviewResponses);
  reviews.delete(sessionId);
  changes.delete(sessionId);
  responses.delete(sessionId);
  sessionReviews = reviews;
  sessionChanges = changes;
  reviewResponses = responses;
}

export function resolveReview(sessionId: string, value: unknown): boolean {
  const current = sessionReviews.get(sessionId);
  if (!current || !reviewResolutionMatches(current, value)) return false;
  clearReview(sessionId);
  return true;
}

export function captureReview(sessionId: string): ReviewSelection | null {
  const review = sessionReviews.get(sessionId);
  if (!review) return null;
  const chat = deviceRouting.chat;
  return {
    review,
    selectionGeneration: sessionStore.selectionGeneration,
    routingGeneration: deviceRouting.generation,
    origin: apiUrl('/api'),
    target:
      chat && deviceSessionKey(chat) === sessionId
        ? { deviceId: chat.deviceId, id: chat.id }
        : null,
  };
}

export function ownsReview(selection: ReviewSelection): boolean {
  return (
    sessionReviews.get(selection.review.sessionId) === selection.review &&
    sessionStore.activeSessionId === selection.review.sessionId &&
    sessionStore.selectionGeneration === selection.selectionGeneration &&
    deviceRouting.generation === selection.routingGeneration &&
    apiUrl('/api') === selection.origin
  );
}

/** Reactive read access for the websocket store's public getters and the
 *  inline submit flow. Callers get the live maps; the store replaces them
 *  wholesale on every mutation so Svelte reactivity stays correct. */
export function getSessionReviews(): Map<string, ReviewPublication> {
  return sessionReviews;
}

export function getSessionChanges(): Map<string, ChangeSummary[]> {
  return sessionChanges;
}

export function getReviewResponses(): Map<string, ReviewResponse> {
  return reviewResponses;
}

export function setReviewResponse(sessionId: string, response: ReviewResponse): void {
  reviewResponses = new Map(reviewResponses).set(sessionId, response);
}
