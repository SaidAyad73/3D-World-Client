/**
 * Convenience type aliases re-exported from the generated OpenAPI contract.
 */
import type { components } from './contract'
/** Scene manifest containing version, units, spawn point, and object definitions. */
export type Scene = components['schemas']['Scene']
/** Detected object segmentation candidate returned by the reconstruction server. */
export type Candidate = components['schemas']['Candidate']
/** Asynchronous server job record for scene builds, refinements, and physics estimates. */
export type Job = components['schemas']['Job']
