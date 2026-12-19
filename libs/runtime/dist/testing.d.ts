import { type ClockPort, type ContextBus, type MachineGroup, type RuntimeInstance, type RuntimeSpec } from './index.ts';
export declare function createFakeClock(startMs?: number): ClockPort & {
    advance(ms: number): void;
};
export interface VerifyContextOptions {
    readonly steps?: number;
    readonly seed?: number;
    readonly io?: object;
    readonly ports?: Readonly<Record<string, unknown>>;
    readonly kernels?: Readonly<Record<string, unknown>>;
    readonly commands?: object;
    readonly group?: MachineGroup;
    readonly crossViews?: Readonly<Record<string, ValueSampleGenerator | readonly unknown[]>>;
    readonly valueSamples?: Readonly<Record<string, ValueSampleGenerator | readonly unknown[]>>;
    readonly step: (rng: () => number, rt: RuntimeInstance, bus: ContextBus, clock: ClockPort & {
        advance(ms: number): void;
    }) => void;
    readonly checkVacuity?: boolean;
    readonly requiredStates?: readonly string[];
}
export interface VerifyContextReport {
    readonly context: string;
    readonly steps: number;
    readonly seed: number;
    readonly visitedStates: readonly string[];
    readonly propertyChecks: Readonly<Record<string, number>>;
    readonly propertyMutationCatches: Readonly<Record<string, number>>;
}
export declare function verifyContext(spec: RuntimeSpec, pure: object, opts: VerifyContextOptions): Promise<VerifyContextReport>;
export type ValueSampleGenerator = (rng: () => number) => unknown;
export interface AutoVerifyOptions {
    readonly steps?: number;
    readonly seed?: number;
    readonly checkVacuity?: boolean;
    readonly requiredStates?: readonly string[];
    readonly kernels?: Readonly<Record<string, unknown>>;
    /**
     * Optional command handlers for contexts declaring `command` entries.
     */
    readonly commands?: object;
    /**
     * Optional existing MachineGroup (with upstream contexts registered) or synthetic cross-context
     * view samples (`{ 'hub/ui': [...] }` or `{ 'hub/ui': (rng) => ... }`) for stateless projection verification.
     */
    readonly group?: MachineGroup;
    readonly crossViews?: Readonly<Record<string, ValueSampleGenerator | readonly unknown[]>>;
    /**
     * Typed sample generators (or sample value arrays) keyed by `value type` or named `struct` name
     * so `autoVerifyContext` fuzzes realistic payloads without O(struct_fields^2) fanout.
     */
    readonly valueSamples?: Readonly<Record<string, ValueSampleGenerator | readonly unknown[]>>;
}
/**
 * Zero-boilerplate deterministic chaos fuzzer + mutation anti-vacuity verifier.
 * Synthesizes typed random `in` facts, cross-context `pub fact`s, chaotic delayed/failing/succeeding
 * effects, resource emits, and fake-clock timer jumps purely from `spec.schemas`.
 * For stateless projection/command contexts (`spec.machines.length === 0`), verifies pure view
 * determinism, memoized referential stability, and command `canAccept` contracts with zero fake-state chaos.
 */
export declare function autoVerifyContext(spec: RuntimeSpec, pure: object, opts?: AutoVerifyOptions): Promise<VerifyContextReport>;
