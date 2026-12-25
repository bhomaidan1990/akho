/**
 * In-memory capability metadata registry (P0.2, PR #59).
 *
 * Existing loaders/registries remain the source of truth for their
 * subsystem (backend/tools for tool execution, backend/config/markdown for
 * Skills/rules, backend/context/mcp for MCP servers). This registry
 * only stores projected descriptors so that
 * listing, filtering, collision reporting, and cache invalidation are
 * consistent. It never loads, executes, or authorizes anything.
 */
import {
  CapabilityDescriptor,
  CapabilityDiagnostic,
  CapabilityKind,
  CapabilityScopeType,
  CapabilitySource,
  CapabilityStatus,
  CapabilityValidationState,
  capabilityLookupKey,
  cloneCapabilityDescriptor,
  validateCapabilityDescriptor,
} from "./types";

/**
 * Default collision precedence, most-trusted first. User content wins
 * over workspace, so repo-supplied content cannot silently shadow the
 * user's own. Built-ins
 * cannot be shadowed by MCP/workspace tools, and unknown sources rank
 * last. Per-kind overrides are possible via registry options, e.g. a
 * future rule-resolution policy that prefers more specific scopes; the
 * default must not be weakened for executable kinds.
 */
export const DEFAULT_CAPABILITY_PRECEDENCE: readonly CapabilitySource[] = [
  "builtin",
  "user",
  "config",
  "git",
  "mcp-server",
  "workspace",
  "unknown",
];

/** Within one source, a more specific scope wins (directory > workspace). */
const SCOPE_SPECIFICITY: Record<CapabilityScopeType, number> = {
  directory: 0,
  server: 1,
  workspace: 2,
  global: 3,
};

export interface CapabilityRegistryOptions {
  /**
   * Per-kind source precedence override (most-trusted first). Sources
   * omitted from a list rank after all listed sources, in default order.
   */
  precedence?: Partial<Record<CapabilityKind, readonly CapabilitySource[]>>;
}

export interface CapabilityFilter {
  kinds?: readonly CapabilityKind[];
  sources?: readonly CapabilitySource[];
  scopeTypes?: readonly CapabilityScopeType[];
  statuses?: readonly CapabilityStatus[];
  validationStates?: readonly CapabilityValidationState[];
  /** Case-insensitive substring match over name + description + tags. */
  query?: string;
  /** Only collision winners (enabled, not invalid, not shadowed). */
  onlyEffective?: boolean;
}

/** A stored descriptor plus its computed collision outcome. */
export interface CapabilityEntry {
  descriptor: CapabilityDescriptor;
  /**
   * True when this descriptor is the deterministic winner of its
   * (kind, lookupKey) group among enabled, non-invalid descriptors.
   * Disabled/invalid descriptors are never effective and never shadow
   * others. "Effective" is a discovery outcome, not a permission.
   */
  effective: boolean;
  /** Id of the winner shadowing this descriptor, when shadowed. */
  shadowedBy?: string;
}

export interface CapabilityCollision {
  kind: CapabilityKind;
  lookupKey: string;
  /** Winner id, or undefined when no member is enabled/non-invalid. */
  winnerId?: string;
  /** All member ids in deterministic precedence order. */
  memberIds: string[];
  diagnostic: CapabilityDiagnostic;
}

export interface CapabilityResolution {
  kind: CapabilityKind;
  lookupKey: string;
  winner?: CapabilityDescriptor;
  /** Non-winning members (including disabled/invalid), precedence order. */
  shadowed: CapabilityDescriptor[];
  collision?: CapabilityCollision;
}

export interface CapabilityRegistrationResult {
  /** The stored descriptor copy; undefined when structurally rejected. */
  descriptor?: CapabilityDescriptor;
  /** Structural validation diagnostics (errors = rejected, not stored). */
  diagnostics: CapabilityDiagnostic[];
  /** True when an existing descriptor with the same id was replaced. */
  replaced: boolean;
  /** Collision this registration participates in, if any. */
  collision?: CapabilityCollision;
}

export type CapabilityRegistryEventType =
  "registered" | "removed" | "invalidated" | "replaced";

export interface CapabilityRegistryEvent {
  type: CapabilityRegistryEventType;
  /** Affected descriptor ids (removed and/or newly stored). */
  ids: string[];
  /** Registry generation after this change; use as a cache key. */
  generation: number;
}

export type CapabilityRegistryListener = (
  event: CapabilityRegistryEvent,
) => void;

function matchesFilter(
  descriptor: CapabilityDescriptor,
  filter: CapabilityFilter,
): boolean {
  if (filter.kinds && !filter.kinds.includes(descriptor.kind)) return false;
  if (
    filter.sources &&
    !filter.sources.includes(descriptor.provenance.source)
  ) {
    return false;
  }
  if (filter.scopeTypes && !filter.scopeTypes.includes(descriptor.scope.type)) {
    return false;
  }
  if (filter.statuses && !filter.statuses.includes(descriptor.status)) {
    return false;
  }
  if (
    filter.validationStates &&
    !filter.validationStates.includes(descriptor.validation.state)
  ) {
    return false;
  }
  if (filter.query) {
    const haystack = [
      descriptor.name,
      descriptor.description ?? "",
      ...(descriptor.tags ?? []),
    ]
      .join("\n")
      .toLowerCase();
    if (!haystack.includes(filter.query.toLowerCase())) return false;
  }
  return true;
}

export class CapabilityRegistry {
  private readonly byId = new Map<string, CapabilityDescriptor>();
  private readonly listeners = new Set<CapabilityRegistryListener>();
  private readonly precedence: Partial<
    Record<CapabilityKind, readonly CapabilitySource[]>
  >;
  private generationCounter = 0;

  constructor(options: CapabilityRegistryOptions = {}) {
    this.precedence = options.precedence ?? {};
  }

  /** Monotonic change counter; snapshot consumers key caches on this. */
  get generation(): number {
    return this.generationCounter;
  }

  get size(): number {
    return this.byId.size;
  }

  /**
   * Subscribe to changes (file/config/server reloads call invalidate()
   * or replace()). Returns an unsubscribe function. Listener exceptions
   * are swallowed so one bad consumer cannot break registration.
   */
  subscribe(listener: CapabilityRegistryListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(type: CapabilityRegistryEventType, ids: string[]): void {
    this.generationCounter += 1;
    const event: CapabilityRegistryEvent = {
      type,
      ids,
      generation: this.generationCounter,
    };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Intentionally ignored; see subscribe().
      }
    }
  }

  private sourceRank(kind: CapabilityKind, source: CapabilitySource): number {
    const order = this.precedence[kind] ?? DEFAULT_CAPABILITY_PRECEDENCE;
    const index = order.indexOf(source);
    if (index !== -1) return index;
    // Unlisted sources rank after listed ones, in default order.
    return order.length + DEFAULT_CAPABILITY_PRECEDENCE.indexOf(source);
  }

  /**
   * Deterministic precedence comparator: source rank, then scope
   * specificity, then location, then id. Never insertion order, so the
   * winner is identical regardless of loader completion order.
   */
  private comparePrecedence(
    a: CapabilityDescriptor,
    b: CapabilityDescriptor,
  ): number {
    return (
      this.sourceRank(a.kind, a.provenance.source) -
        this.sourceRank(b.kind, b.provenance.source) ||
      SCOPE_SPECIFICITY[a.scope.type] - SCOPE_SPECIFICITY[b.scope.type] ||
      (a.provenance.location ?? "").localeCompare(
        b.provenance.location ?? "",
      ) ||
      a.id.localeCompare(b.id)
    );
  }

  private static isEligible(descriptor: CapabilityDescriptor): boolean {
    return (
      descriptor.status === "enabled" &&
      descriptor.validation.state !== "invalid"
    );
  }

  private groupMembers(
    kind: CapabilityKind,
    lookupKey: string,
  ): CapabilityDescriptor[] {
    return [...this.byId.values()]
      .filter((d) => d.kind === kind && capabilityLookupKey(d) === lookupKey)
      .sort((a, b) => this.comparePrecedence(a, b));
  }

  private collisionFor(
    kind: CapabilityKind,
    lookupKey: string,
  ): CapabilityCollision | undefined {
    const members = this.groupMembers(kind, lookupKey);
    if (members.length < 2) return undefined;
    const winner = members.find((d) => CapabilityRegistry.isEligible(d));
    return {
      kind,
      lookupKey,
      winnerId: winner?.id,
      memberIds: members.map((d) => d.id),
      diagnostic: {
        code: "capability.duplicate-name",
        severity: "warning",
        message: winner
          ? `${members.length} ${kind} capabilities named "${lookupKey}"; "${winner.id}" (${winner.provenance.source}) takes precedence, others are shadowed`
          : `${members.length} ${kind} capabilities named "${lookupKey}", none enabled and valid`,
      },
    };
  }

  /**
   * Register (or replace, on same id) one descriptor. Structurally
   * invalid descriptors are rejected and not stored; descriptors whose
   * subsystem validation state is "invalid" ARE stored, so diagnostics
   * UIs can show them, but they never win a collision.
   */
  register(descriptor: CapabilityDescriptor): CapabilityRegistrationResult {
    const diagnostics = validateCapabilityDescriptor(descriptor);
    if (diagnostics.some((d) => d.severity === "error")) {
      return { diagnostics, replaced: false };
    }
    const replaced = this.byId.has(descriptor.id);
    const stored = cloneCapabilityDescriptor(descriptor);
    this.byId.set(stored.id, stored);
    this.emit("registered", [stored.id]);
    return {
      descriptor: cloneCapabilityDescriptor(stored),
      diagnostics,
      replaced,
      collision: this.collisionFor(stored.kind, capabilityLookupKey(stored)),
    };
  }

  registerAll(
    descriptors: readonly CapabilityDescriptor[],
  ): CapabilityRegistrationResult[] {
    return descriptors.map((d) => this.register(d));
  }

  get(id: string): CapabilityDescriptor | undefined {
    const found = this.byId.get(id);
    return found ? cloneCapabilityDescriptor(found) : undefined;
  }

  /**
   * List entries in deterministic order (kind, lookupKey, precedence).
   * Filter first, then onlyEffective is applied to the filtered set's
   * collision outcomes computed over the whole registry.
   */
  list(filter: CapabilityFilter = {}): CapabilityEntry[] {
    const entries: CapabilityEntry[] = [];
    const groups = new Map<string, CapabilityDescriptor[]>();
    for (const descriptor of this.byId.values()) {
      const key = `${descriptor.kind}\0${capabilityLookupKey(descriptor)}`;
      const group = groups.get(key) ?? [];
      group.push(descriptor);
      groups.set(key, group);
    }
    const winnerByGroup = new Map<string, string>();
    for (const [key, group] of groups) {
      const winner = [...group]
        .sort((a, b) => this.comparePrecedence(a, b))
        .find((d) => CapabilityRegistry.isEligible(d));
      if (winner) winnerByGroup.set(key, winner.id);
    }

    for (const descriptor of this.byId.values()) {
      if (!matchesFilter(descriptor, filter)) continue;
      const key = `${descriptor.kind}\0${capabilityLookupKey(descriptor)}`;
      const winnerId = winnerByGroup.get(key);
      const effective = winnerId === descriptor.id;
      if (filter.onlyEffective && !effective) continue;
      entries.push({
        descriptor: cloneCapabilityDescriptor(descriptor),
        effective,
        shadowedBy:
          !effective && winnerId && CapabilityRegistry.isEligible(descriptor)
            ? winnerId
            : undefined,
      });
    }
    return entries.sort(
      (a, b) =>
        a.descriptor.kind.localeCompare(b.descriptor.kind) ||
        capabilityLookupKey(a.descriptor).localeCompare(
          capabilityLookupKey(b.descriptor),
        ) ||
        this.comparePrecedence(a.descriptor, b.descriptor),
    );
  }

  /** Resolve one (kind, name-or-lookupKey) to its deterministic winner. */
  resolve(kind: CapabilityKind, nameOrLookupKey: string): CapabilityResolution {
    const lookupKey = nameOrLookupKey.trim();
    const members = this.groupMembers(kind, lookupKey);
    const winner = members.find((d) => CapabilityRegistry.isEligible(d));
    return {
      kind,
      lookupKey,
      winner: winner ? cloneCapabilityDescriptor(winner) : undefined,
      shadowed: members
        .filter((d) => d.id !== winner?.id)
        .map(cloneCapabilityDescriptor),
      collision: this.collisionFor(kind, lookupKey),
    };
  }

  /** Every duplicate (kind, lookupKey) group, deterministically ordered. */
  collisions(): CapabilityCollision[] {
    const seen = new Set<string>();
    const result: CapabilityCollision[] = [];
    for (const descriptor of this.byId.values()) {
      const key = `${descriptor.kind}\0${capabilityLookupKey(descriptor)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const collision = this.collisionFor(
        descriptor.kind,
        capabilityLookupKey(descriptor),
      );
      if (collision) result.push(collision);
    }
    return result.sort(
      (a, b) =>
        a.kind.localeCompare(b.kind) || a.lookupKey.localeCompare(b.lookupKey),
    );
  }

  /** Remove one descriptor by id. Returns false when absent. */
  remove(id: string): boolean {
    if (!this.byId.delete(id)) return false;
    this.emit("removed", [id]);
    return true;
  }

  private removeMatching(filter: CapabilityFilter): string[] {
    const ids = filter.onlyEffective
      ? this.list(filter).map(({ descriptor }) => descriptor.id)
      : [...this.byId.values()]
          .filter((descriptor) => matchesFilter(descriptor, filter))
          .map((descriptor) => descriptor.id);
    for (const id of ids) this.byId.delete(id);
    return ids;
  }

  /**
   * Invalidate (drop) every descriptor matching the filter — the hook
   * file/config/server change handlers call so stale capabilities are
   * never retained. With no filter, drops everything. Returns removed
   * ids; emits one event (and bumps generation) only when something
   * was actually removed.
   */
  invalidate(filter: CapabilityFilter = {}): string[] {
    const removed = this.removeMatching(filter).sort();
    if (removed.length > 0) {
      this.emit("invalidated", removed);
    }
    return removed;
  }

  /**
   * Atomic reload of one loader's slice: drop descriptors matching the
   * filter, then store the fresh set, as a single generation bump and
   * event. Structurally invalid fresh descriptors are rejected (and
   * reported) but the stale ones are still dropped. This is the
   * intended watcher/config-change path, e.g.
   * `replace({ kinds: ["skill"], sources: ["workspace"] }, fresh)`.
   */
  replace(
    filter: CapabilityFilter,
    descriptors: readonly CapabilityDescriptor[],
  ): CapabilityRegistrationResult[] {
    const removed = this.removeMatching(filter);
    const results: CapabilityRegistrationResult[] = [];
    const storedIds: string[] = [];
    for (const descriptor of descriptors) {
      const diagnostics = validateCapabilityDescriptor(descriptor);
      if (diagnostics.some((d) => d.severity === "error")) {
        results.push({ diagnostics, replaced: false });
        continue;
      }
      const replaced = this.byId.has(descriptor.id);
      const stored = cloneCapabilityDescriptor(descriptor);
      this.byId.set(stored.id, stored);
      storedIds.push(stored.id);
      results.push({
        descriptor: cloneCapabilityDescriptor(stored),
        diagnostics,
        replaced,
      });
    }
    // Collision info needs the final state, so fill it in afterwards.
    for (const result of results) {
      if (result.descriptor) {
        result.collision = this.collisionFor(
          result.descriptor.kind,
          capabilityLookupKey(result.descriptor),
        );
      }
    }
    this.emit("replaced", [...removed, ...storedIds].sort());
    return results;
  }

  /** Point-in-time view for cache consumers; key caches on generation. */
  snapshot(filter: CapabilityFilter = {}): {
    generation: number;
    entries: CapabilityEntry[];
  } {
    return { generation: this.generationCounter, entries: this.list(filter) };
  }

  clear(): void {
    if (this.byId.size === 0) return;
    const ids = [...this.byId.keys()].sort();
    this.byId.clear();
    this.emit("invalidated", ids);
  }
}
