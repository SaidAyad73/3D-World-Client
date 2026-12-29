/**
 * Schema-backed validation, runtime behavior resolution, default generation, and v1-to-v2 migration
 * for object physics components defined in `openapi.yaml`.
 */
import Ajv from "ajv/dist/2020";
import contract from "../openapi.yaml?raw";
import type { Scene } from "./types";

const spec = JSON.parse(contract);
/** API contract version read from the bundled OpenAPI specification. */
export const apiVersion: string = spec.info.version;
const schema = spec.components.schemas.Physics;
const validate = new Ajv({ ownProperties: true }).compile(schema);

type Prop = Scene["objects"][number];
type Physics = Prop["physics"];
type Behavior = { mass?: number; friction?: number; restitution?: number };
type Handler = (
  data: Physics[string],
  prop: Prop,
  units: Scene["units"],
  result: Behavior,
) => void;

/**
 * Resolves rigid-body mass from explicit `mass_kg` or metric `density_kg_m3 * volume_m3` for dynamic bodies.
 * @param data Validated `rigid_body` component payload.
 * @param prop Scene object owning the component.
 * @param units Scene coordinate units (`"m"` or `"relative"`).
 * @param result Mutable behavior accumulator updated with `mass` when applicable.
 * @throws {Error} When the resolved mass is non-finite or non-positive in 32-bit float range.
 */
function rigidBody(
  data: NonNullable<Physics["rigid_body"]>,
  prop: Prop,
  units: Scene["units"],
  result: Behavior,
) {
  if (data.body_type !== "dynamic") return;
  if (data.mass_kg !== undefined) result.mass = data.mass_kg;
  else if (
    units === "m" &&
    prop.volume_m3 !== undefined &&
    data.density_kg_m3 !== undefined
  ) {
    result.mass = prop.volume_m3 * data.density_kg_m3;
  }
  if (
    result.mass !== undefined &&
    (!Number.isFinite(Math.fround(result.mass)) ||
      Math.fround(result.mass) <= 0)
  )
    throw Error("Mass outside simulation range for " + prop.id);
}

/**
 * Copies optional friction and restitution coefficients from the `contact` physics component.
 * @param data Validated `contact` component payload.
 * @param _prop Unused scene object reference.
 * @param _units Unused scene units parameter.
 * @param result Mutable behavior accumulator updated with `friction` and `restitution`.
 */
function contact(
  data: NonNullable<Physics["contact"]>,
  _prop: Prop,
  _units: Scene["units"],
  result: Behavior,
) {
  if (data.friction !== undefined) result.friction = data.friction;
  if (data.restitution !== undefined) result.restitution = data.restitution;
}

const handlers = new Map<string, Handler>([
  ["rigid_body", rigidBody],
  ["contact", contact],
]);

/**
 * Validates known physics component data against the OpenAPI schema while preserving unfamiliar fields.
 * @param prop Scene object whose `physics` record is validated.
 * @throws {Error} When AJV validation fails, including the object ID, instance path, and error message.
 */
export function validatePhysics(prop: Prop) {
  if (!validate(prop.physics)) {
    const issue = validate.errors![0];
    throw Error(
      prop.id + " physics" + issue.instancePath + " " + issue.message,
    );
  }
}

/**
 * Resolves only registered physics behaviors without mutating the scene or inventing estimates.
 * @param prop Scene object whose `physics` record is inspected.
 * @param units Scene coordinate units (`"m"` or `"relative"`).
 * @param warnings Mutable set receiving IDs of unsupported components or unrecognized fields.
 * @param registry Optional handler map overriding the default component handlers.
 * @returns Resolved `Behavior` containing supported mass, friction, and restitution values.
 */
export function behavior(
  prop: Prop,
  units: Scene["units"],
  warnings: Set<string>,
  registry = handlers,
) {
  const result: Behavior = {};
  for (const [id, data] of Object.entries(prop.physics)) {
    const handler = registry.get(id);
    if (!handler) {
      warnings.add(id);
      continue;
    }
    const fields = schema.properties[id]?.properties;
    if (fields)
      for (const field of Object.keys(data)) {
        if (!Object.hasOwn(fields, field)) warnings.add(id + "." + field);
      }
    handler(data, prop, units, result);
  }
  return result;
}

/**
 * Builds validated fallback defaults for every supported physics component from the OpenAPI schema.
 * @returns Default physics object conforming to the schema.
 * @throws {Error} When a schema component lacks defaults or the constructed defaults fail validation.
 */
export function defaultPhysics(): Physics {
  const defaults: Record<string, Record<string, unknown>> = {};
  for (const [id, compSchema] of Object.entries<any>(schema.properties ?? {})) {
    if (compSchema.default && typeof compSchema.default === "object") {
      defaults[id] = structuredClone(compSchema.default);
      continue;
    }
    const fields = compSchema.properties ?? {};
    const built: Record<string, unknown> = {};
    for (const [field, fieldSchema] of Object.entries<any>(fields)) {
      if (Object.hasOwn(fieldSchema, "default")) {
        built[field] = structuredClone(fieldSchema.default);
      }
    }
    if (!Object.keys(built).length) {
      throw Error("Missing schema defaults for physics component: " + id);
    }
    defaults[id] = built;
  }
  if (!validate(defaults)) {
    const issue = validate.errors![0];
    throw Error("Invalid schema default physics" + issue.instancePath + " " + issue.message);
  }
  return defaults as Physics;
}

/**
 * Upgrades flat v1 scene physics fields to the structured v2 schema in memory, including zero-mass fixed bodies.
 * @param scene Raw parsed scene manifest (mutated in place when `version === 1`).
 * @returns Upgraded v2 scene object, or the input unchanged if it is not a v1 manifest.
 */
export function upgradeArchive(scene: any) {
  if (scene?.version !== 1 || !Array.isArray(scene.objects)) return scene;
  for (const prop of scene.objects) {
    const { body_type, mass_kg, restitution, friction, ...unknown } =
      prop.physics ?? {};
    prop.physics = {
      rigid_body:
        body_type === "fixed" && mass_kg === 0
          ? { body_type }
          : { body_type, mass_kg },
      contact: { friction, restitution },
    };
    if (Object.keys(unknown).length) prop.physics.legacy = unknown;
  }
  scene.version = 2;
  return scene;
}
