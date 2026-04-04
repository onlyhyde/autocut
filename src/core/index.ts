// ─────────────────────────────────────────────────────────────────────────────
// Core engine barrel export
// ─────────────────────────────────────────────────────────────────────────────

// State machine
export {
  PipelineStatus,
  TRANSITION_MAP,
  InvalidTransitionError,
  canTransition,
  assertTransition,
  getNextStates,
  isTerminal,
} from './state-machine.js';

// Pipeline
export type {
  PipelineContext,
  PipelineStage,
  PipelineEventMap,
  AppMode,
  StageRegistry,
} from './pipeline.js';

export {
  Pipeline,
  StageTimeoutError,
  getStageSequence,
  createContentPipeline,
  createPipelineContext,
} from './pipeline.js';

// Orchestrator
export type {
  PipelineInput,
  PipelineHandle,
} from './orchestrator.js';

export {
  ContentOrchestrator,
  getOrchestrator,
} from './orchestrator.js';
