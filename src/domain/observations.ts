import type { CareObservation } from "./care-types.ts";

export type ObservationDeviceStatus = "active" | "paused" | "revoked";
export interface ObservationLiveDevice {
  id: string;
  bindingVersion: number;
  status: ObservationDeviceStatus;
  installed: boolean;
  lastTestId: string | null;
  lastTestAt: string | null;
  lastReceivedAt: string | null;
  lastReceivedKind: "sound" | "heartbeat" | null;
  revision: string;
}
export interface ObservationLiveSnapshot {
  serverTime: string;
  devices: ObservationLiveDevice[];
}
export interface ObservationDevice {
  id: string;
  name: string;
  babyId: string | null;
  room: string | null;
  bindingVersion: number;
  status: ObservationDeviceStatus;
  heartbeatIntervalMs: number | null;
  lastHeartbeatAt: string | null;
  lastEventAt: string | null;
  clockSkewMs: number | null;
  coverage: "unknown" | "covered" | "interrupted";
  gaps: Array<{ from: string; to: string }>;
}
export interface ObservationInput {
  eventId: string;
  bindingVersion: number;
  kind: "sound" | "heartbeat";
  occurredAt: string;
  timeZone: string;
  data?: { sound?: "cry" | "other" };
}
export interface ObservationEvidence extends ObservationInput {
  id: string;
  deviceId: string;
  receivedAt: string;
}
export type ObservationDecision = "accept" | "adjust" | "merge" | "ignore" | "undo";
export interface ObservationCandidate {
  id: string;
  babyId: string | null;
  room: string | null;
  version: number;
  status: "pending" | "accepted" | "merged" | "ignored" | "undone" | "expired";
  evidence: ObservationEvidence[];
  recordId: string | null;
}
export interface ResolveObservationInput {
  version: number;
  operationId: string;
  decision: ObservationDecision;
  babyId?: string;
  capturedAt?: string;
  care?: CareObservation;
  recordId?: string;
  recordUpdatedAt?: string;
}
export interface ResolveObservationBatchInput {
  operationId: string;
  items: Array<{ id: string; version: number }>;
  decision: Exclude<ObservationDecision, "undo">;
  babyId?: string;
  capturedAt?: string;
  care?: CareObservation;
  recordId?: string;
  recordUpdatedAt?: string;
}
