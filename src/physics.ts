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

/** Only a dynamic body with usable mass can participate in movement. */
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

/** Validate known data while preserving unfamiliar components and fields. */
export function validatePhysics(prop: Prop) {
  if (!validate(prop.physics)) {
    const issue = validate.errors![0];
    throw Error(
      prop.id + " physics" + issue.instancePath + " " + issue.message,
    );
  }
}

/** Resolve only registered behaviors. No scene mutation or synthetic estimates. */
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

/** Build validated fallback defaults for every supported physics component from the schema. */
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

/** Upgrade the flat v1 fields in memory, including its zero-mass fixed bodies. */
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
