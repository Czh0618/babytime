export const SOUND_GROUP_GAP_MS = 60_000;
export const CRY_GROUP_GAP_MS = 5 * 60_000;
export const CRY_RESOLVED_COOLDOWN_MS = 5 * 60_000;
export const CRY_SETTLE_GRACE_MS = 3 * 60_000;

interface TimedSignal {
  deviceId: string;
  bindingVersion: number;
  eventId: string;
  kind: string;
  occurredAt: string;
  babyId?: string | null;
  room?: string | null;
  data?: { sound?: string };
}

export interface GroupSoundOptions<Signal extends TimedSignal = TimedSignal> {
  crossDeviceCry?: boolean;
  gapFor?: (signal: Signal) => number;
}

export function isCrySignal(signal: Pick<TimedSignal, "kind" | "data">): boolean {
  return signal.kind === "sound" && signal.data?.sound === "cry";
}

export function soundGapMs(signal: Pick<TimedSignal, "kind" | "data">): number {
  return isCrySignal(signal) ? CRY_GROUP_GAP_MS : SOUND_GROUP_GAP_MS;
}

export function groupSoundEvents<Signal extends TimedSignal>(
  events: readonly Signal[],
  gapMs = SOUND_GROUP_GAP_MS,
  gaps: readonly { deviceId: string; from: string; to: string }[] = [],
  options: GroupSoundOptions<Signal> = {},
): Signal[][] {
  const groups: Signal[][] = [];
  const active = new Map<string, Signal[][]>();
  const seen = new Set<string>();
  const ordered = [...events].sort((left, right) =>
    Date.parse(left.occurredAt) - Date.parse(right.occurredAt) ||
    left.deviceId.localeCompare(right.deviceId) || left.eventId.localeCompare(right.eventId));
  const gapKey = (event: Signal) => {
    if (options.crossDeviceCry && isCrySignal(event)) {
      if (event.babyId) return JSON.stringify(["baby", event.babyId, event.kind, "cry"]);
      if (event.room) return JSON.stringify(["room", event.room, event.kind, "cry"]);
    }
    return JSON.stringify(["device", event.deviceId, event.bindingVersion, event.kind, event.data?.sound]);
  };
  for (const event of ordered) {
    const time = Date.parse(event.occurredAt);
    const id = JSON.stringify([event.deviceId, event.bindingVersion, event.eventId]);
    if (!Number.isFinite(time) || seen.has(id)) continue;
    seen.add(id);
    const source = gapKey(event);
    const maxGap = options.gapFor ? options.gapFor(event) : gapMs;
    const recent = (active.get(source) ?? []).filter(group => {
      const last = Date.parse(group[group.length - 1]!.occurredAt);
      return time - last <= maxGap;
    });
    let matched: Signal[] | undefined;
    for (const candidate of recent) {
      const last = Date.parse(candidate[candidate.length - 1]!.occurredAt);
      const bindingConflict = candidate.some(item =>
        item.deviceId === event.deviceId && item.bindingVersion !== event.bindingVersion);
      if (bindingConflict) continue;
      const sameDeviceLast = [...candidate].reverse().find(item => item.deviceId === event.deviceId);
      const gapAnchor = sameDeviceLast ? Math.min(last, Date.parse(sameDeviceLast.occurredAt)) : last;
      if (!gaps.some(gap => gap.deviceId === event.deviceId && Date.parse(gap.from) < time && Date.parse(gap.to) > gapAnchor)) {
        matched = candidate;
        break;
      }
    }
    if (matched) {
      matched.push(event);
      active.set(source, recent);
    } else {
      const group = [event];
      groups.push(group);
      recent.push(group);
      active.set(source, recent);
    }
  }
  return groups;
}
