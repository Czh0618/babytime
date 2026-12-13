interface TimedSignal {
  deviceId: string;
  bindingVersion: number;
  eventId: string;
  kind: string;
  occurredAt: string;
  data?: { sound?: string };
}

export function groupSoundEvents<Signal extends TimedSignal>(
  events: readonly Signal[],
  gapMs = 60_000,
  gaps: readonly { deviceId: string; from: string; to: string }[] = [],
): Signal[][] {
  const groups: Signal[][] = [];
  const active = new Map<string, Signal[]>();
  const seen = new Set<string>();
  const ordered = [...events].sort((left, right) =>
    Date.parse(left.occurredAt) - Date.parse(right.occurredAt) ||
    left.deviceId.localeCompare(right.deviceId) || left.eventId.localeCompare(right.eventId));
  for (const event of ordered) {
    const time = Date.parse(event.occurredAt);
    const id = JSON.stringify([event.deviceId, event.bindingVersion, event.eventId]);
    if (!Number.isFinite(time) || seen.has(id)) continue;
    seen.add(id);
    const source = JSON.stringify([event.deviceId, event.bindingVersion, event.kind, event.data?.sound]);
    const previous = active.get(source);
    const last = previous && Date.parse(previous[previous.length - 1]!.occurredAt);
    if (previous && last !== undefined && time - last <= gapMs &&
        !gaps.some(gap => gap.deviceId === event.deviceId && Date.parse(gap.from) < time && Date.parse(gap.to) > last)) {
      previous.push(event);
    } else {
      const group = [event];
      groups.push(group);
      active.set(source, group);
    }
  }
  return groups;
}
