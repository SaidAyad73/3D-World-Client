/**
 * Playable Three.js + Rapier3D runtime for loading a validated scene bundle, stepping physics,
 * driving the avatar from keyboard or live tracking input, and grabbing/throwing dynamic objects.
 */
import { behavior } from './physics'
import * as T from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import R from '@dimforge/rapier3d-compat'
import type { Scene } from './types'
import { createAvatar, type TrackingController } from './avatar'

type Prop = Scene['objects'][number]
type Item = { prop: Prop; mesh: T.Object3D; body: R.RigidBody; radius: number }
const vector = (v: R.Vector) => new T.Vector3(v.x, v.y, v.z)

/**
 * Flattens all mesh geometry under `root` into root-local vertex and triangle index buffers.
 * @param root Three.js object subtree whose child meshes will be extracted.
 * @returns Object containing flat `Float32Array` vertex positions and `Uint32Array` triangle indices.
 */
function extractMeshGeometry(root: T.Object3D): {
  vertices: Float32Array;
  indices: Uint32Array;
} {
  root.updateMatrixWorld(true);
  const rootInverse = root.matrixWorld.clone().invert();
  const local = new T.Matrix4();
  const point = new T.Vector3();
  const verts: number[] = [];
  const tris: number[] = [];

  root.traverse((node) => {
    if (!(node instanceof T.Mesh)) return;
    const pos = node.geometry?.getAttribute("position");
    if (!pos || pos.count < 3) return;
    local.multiplyMatrices(rootInverse, node.matrixWorld);
    const base = verts.length / 3;
    for (let i = 0; i < pos.count; i++) {
      point.fromBufferAttribute(pos, i).applyMatrix4(local);
      verts.push(point.x, point.y, point.z);
    }
    const index = node.geometry.getIndex();
    if (index) {
      for (let i = 0; i + 2 < index.count; i += 3) {
        tris.push(
          base + index.getX(i),
          base + index.getX(i + 1),
          base + index.getX(i + 2),
        );
      }
    } else {
      for (let i = 0; i + 2 < pos.count; i += 3) {
        tris.push(base + i, base + i + 1, base + i + 2);
      }
    }
  });
  return {
    vertices: new Float32Array(verts),
    indices: new Uint32Array(tris),
  };
}

/**
 * Subsamples a flat XYZ vertex buffer by uniform stride when it exceeds `maxPoints`.
 * @param vertices Flat XYZ vertex buffer (`length` divisible by `3`).
 * @param maxPoints Maximum number of vertices to retain.
 * @returns Original buffer if already within `maxPoints`, otherwise a uniformly strided copy.
 */
function sampleVertices(vertices: Float32Array, maxPoints: number): Float32Array {
  const count = vertices.length / 3;
  if (count <= maxPoints) return vertices;
  const step = Math.ceil(count / maxPoints);
  const sampled: number[] = [];
  for (let i = 0; i < count; i += step) {
    const offset = i * 3;
    sampled.push(vertices[offset], vertices[offset + 1], vertices[offset + 2]);
  }
  return new Float32Array(sampled);
}

/**
 * Builds a Rapier collider descriptor for a scene prop: trimesh for static GLBs,
 * convex hull for dynamic GLBs, or cuboid fallback when geometry is missing or degenerate.
 * @param prop Scene object definition providing fallback bounding dimensions and asset metadata.
 * @param mesh Loaded Three.js mesh hierarchy corresponding to `prop`.
 * @param moving When `true`, builds a convex hull suitable for dynamic rigid bodies.
 * @param warnings Mutable set receiving `<id>.collider_fallback` when falling back to a cuboid.
 * @returns Configured Rapier `ColliderDesc` ready to attach to a rigid body.
 */
function buildCollider(
  prop: Prop,
  mesh: T.Object3D,
  moving: boolean,
  warnings: Set<string>,
): R.ColliderDesc {
  const half = new T.Vector3(...prop.size).multiplyScalar(0.5);
  const fallback = () => R.ColliderDesc.cuboid(half.x, half.y, half.z);
  if (!prop.asset) return fallback();

  const { vertices, indices } = extractMeshGeometry(mesh);
  if (vertices.length < 9) {
    warnings.add(prop.id + ".collider_fallback");
    return fallback();
  }
  if (!moving) {
    if (indices.length < 3) {
      warnings.add(prop.id + ".collider_fallback");
      return fallback();
    }
    return R.ColliderDesc.trimesh(vertices, indices);
  }
  const hull = R.ColliderDesc.convexHull(sampleVertices(vertices, 2048));
  if (!hull) {
    warnings.add(prop.id + ".collider_fallback");
    return fallback();
  }
  return hull;
}

/**
 * Disposes geometries, shadow maps, textures, `ImageBitmap` instances, and materials inside a Three.js scene.
 * @param scene Scene whose GPU and bitmap resources should be released.
 */
function releaseScene(scene: T.Scene) {
  const materials = new Set<T.Material>()
  scene.traverse(node => {
    if (node instanceof T.Mesh) {
      node.geometry.dispose()
      for (const m of [node.material].flat()) materials.add(m)
    }
    if (node instanceof T.DirectionalLight) node.shadow.dispose()
  })
  for (const m of materials) {
    for (const value of Object.values(m)) {
      if (value instanceof T.Texture) {
        if (typeof ImageBitmap !== 'undefined' && value.image instanceof ImageBitmap) value.image.close()
        value.dispose()
      }
    }
    m.dispose()
  }
}

/**
 * Initializes the Rapier physics world, Three.js renderer, scene props, and avatar controller,
 * starts the animation loop, and returns a `cleanup` callback plus the `tracking` controller.
 * @param canvas Target `<canvas>` element for WebGL rendering and pointer lock interaction.
 * @param scene Validated v2 scene manifest describing objects, spawn point, and units.
 * @param files Map of GLB asset filenames to binary buffers referenced by `scene.objects`.
 * @param status Callback invoked when the interactive HUD hint text changes.
 * @param warnings Mutable set populated with unsupported physics fields or collider fallback notices.
 * @param onTrackingStatus Optional callback notified of live tracking connection and calibration state.
 * @returns Object with a `cleanup` teardown function and the avatar's `TrackingController`.
 * @throws {Error} When a referenced GLB asset is missing, loads external resources, or fails to parse.
 */
export async function play(canvas: HTMLCanvasElement, scene: Scene,
                           files: Record<string, Uint8Array>, status: (text: string) => void, warnings: Set<string>,
                           onTrackingStatus?: (text: string) => void): Promise<{ cleanup: () => void; tracking: TrackingController }> {
  await R.init()
  // Legacy archives encode scale in wall height. Open scenes use a ground
  // slab 2.5% as thick as the same reference height. Keep all geometry intact.
  const ground = scene.objects.find(o => o.id === 'shell-floor')
  const wall = scene.objects.find(o => o.id.startsWith('shell-wall'))
  const unit = scene.units === 'm' ? 1 : wall ? wall.size[1] / 2.8 : ground ? ground.size[1] / 0.07 : 1
  const world = new R.World({ x: 0, y: -9.81 * unit, z: 0 })
  world.lengthUnit = unit
  const view = new T.Scene()
  view.background = new T.Color('#d7e4e8')
  const camera = new T.PerspectiveCamera(64, 1, 0.025 * unit, 200 * unit)
  const renderer = new T.WebGLRenderer({ canvas, antialias: true })
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = T.PCFShadowMap
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2))
  const light = new T.DirectionalLight(0xffefd5, 2.1)
  const center = ground?.position ?? scene.spawn
  light.target.position.set(...center)
  light.position.set(4, 8, 3).multiplyScalar(unit).add(light.target.position)
  light.castShadow = true
  const extent = 7 * unit
  Object.assign(light.shadow.camera, {
    left: -extent, right: extent, bottom: -extent, top: extent,
    near: 0.01 * unit, far: 25 * unit,
  })
  light.shadow.camera.updateProjectionMatrix()
  light.shadow.mapSize.set(1536, 1536)
  light.shadow.normalBias = 0.008 * unit
  view.add(light, light.target, new T.HemisphereLight(0xfcfdff, 0xc9c1b6, 1.85))

  const items = new Map<number, Item>()
  const manager = new T.LoadingManager().setURLModifier(url => {
    if (!url.startsWith('blob:') && !url.startsWith('data:')) throw Error('External GLB resources are disabled')
    return url
  })
  const loader = new GLTFLoader(manager)
  try {
    for (const prop of scene.objects) {
      let mesh: T.Object3D
      if (prop.asset) {
        const data = files[prop.asset]
        if (!data) throw Error('Missing mesh: ' + prop.asset)
        mesh = (await loader.parseAsync(data.slice().buffer, '')).scene
      } else {
        mesh = new T.Mesh(new T.BoxGeometry(...prop.size),
          new T.MeshStandardMaterial({ color: prop.color, roughness: 0.8 }))
      }
      mesh.traverse(node => {
        if (node instanceof T.Mesh) {
          node.castShadow = !prop.id.startsWith('shell-')
          node.receiveShadow = true
        }
      })
      view.add(mesh)
      const p = behavior(prop, scene.units, warnings)
      const moving = p.mass !== undefined
      const desc = moving ? R.RigidBodyDesc.dynamic().setCcdEnabled(true) : R.RigidBodyDesc.fixed()
      const rotation = new T.Quaternion(...prop.rotation).normalize()
      const body = world.createRigidBody(desc.setTranslation(...prop.position).setRotation(rotation))
      const collider = buildCollider(prop, mesh, moving, warnings)
      // Rapier requires both coefficients. A zero disables the missing response.
      collider.setRestitution(p.restitution ?? 0).setFriction(p.friction ?? 0)
      if (p.mass !== undefined) collider.setMass(p.mass)
      world.createCollider(collider, body)
      const bounds = new T.Box3().setFromObject(mesh)
      const sphere = bounds.getBoundingSphere(new T.Sphere())
      const radius = Number.isFinite(sphere.radius) && sphere.radius > 0
        ? sphere.radius
        : Math.max(...prop.size) / 2
      items.set(body.handle, { body, mesh, prop, radius })
    }
  } catch (error) {
    releaseScene(view)
    renderer.dispose()
    world.free()
    throw error
  }

  const avatar = await createAvatar(undefined, onTrackingStatus)
  avatar.root.scale.setScalar(unit)
  view.add(avatar.root)
  const start = new T.Vector3(...scene.spawn)
  // Allow drops to lower platforms before treating a fall as out of bounds.
  const fallLimit = scene.objects.reduce((low, o) =>
    Math.min(low, o.position[1] - Math.hypot(...o.size) / 2), start.y) - 2 * unit
  const player = world.createRigidBody(R.RigidBodyDesc.dynamic().lockRotations().setCcdEnabled(true)
    .setTranslation(start.x, start.y + 0.86 * unit, start.z))
  world.createCollider(R.ColliderDesc.capsule(0.57 * unit, 0.28 * unit)
    .setMass(75).setFriction(0), player)
  const keys = new Set<string>()
  let yaw = 0, pitch = -0.32, held: Item | undefined, target: Item | undefined
  let prevTrackGrab = false
  const aim = new T.Vector3()
  const shoulder = new T.Vector3()
  function cast(origin: T.Vector3, direction: T.Vector3, distance: number) {
    return world.castRay(new R.Ray(origin, direction), distance, true,
      undefined, undefined, undefined, player)
  }

  function findTarget() {
    const hit = cast(camera.position, aim, 6 * unit)
    const body = hit?.collider.parent()
    if (!hit || !body?.isDynamic()) return
    const point = camera.position.clone().addScaledVector(aim, hit.timeOfImpact)
    const delta = point.sub(shoulder)
    const distance = delta.length()
    if (distance > 1.95 * unit || distance === 0) return
    const first = cast(shoulder, delta.normalize(), distance + 0.01 * unit)
    if (first && first.collider.handle === hit.collider.handle) return items.get(body.handle)
  }

  function step() {
    const keyX = Number(keys.has('KeyD')) - Number(keys.has('KeyA'))
    const keyZ = Number(keys.has('KeyS')) - Number(keys.has('KeyW'))
    const hasKeyMove = keyX !== 0 || keyZ !== 0
    const track = avatar.getTrackingInput()

    if (track.active && track.grabbing !== prevTrackGrab) {
      if (track.grabbing && !held) held = findTarget()
      else if (!track.grabbing && held) held = undefined
    }
    prevTrackGrab = track.active && track.grabbing

    const drive = hasKeyMove
      ? new T.Vector3(keyX, 0, keyZ).normalize()
      : new T.Vector3(track.active ? track.moveX : 0, 0, track.active ? track.moveZ : 0)
    if (drive.lengthSq() > 1) drive.normalize()
    drive.applyAxisAngle(new T.Vector3(0, 1, 0), yaw)
      .multiplyScalar(unit * (keys.has('ShiftLeft') ? 4.5 : 2.3))
    drive.y = player.linvel().y
    player.setLinvel(drive, true)
    if (held) {
      // A damped spring follows the hand target while preserving contacts.
      const anchor = vector(player.translation()).add(new T.Vector3(0, 0.46 * unit, 0))
        .addScaledVector(aim, 0.61 * unit + held.radius)
      const delta = anchor.sub(vector(held.body.translation()))
      if (delta.length() > 2 * unit) {
        held = undefined
      } else {
        const impulse = delta.multiplyScalar(320)
          .addScaledVector(drive.sub(vector(held.body.linvel())), 34)
          .multiplyScalar(held.body.mass() * world.timestep)
        held.body.applyImpulse(impulse, true)
      }
    }
    world.step()
    if (player.translation().y < fallLimit) {
      held = undefined
      player.setTranslation({ x: start.x, y: start.y + 0.86 * unit, z: start.z }, true)
      player.setLinvel({ x: 0, y: 0, z: 0 }, true)
    }
  }

  const events = new AbortController()
  const opts = { signal: events.signal }
  const locked = () => document.pointerLockElement === canvas
  window.addEventListener('keydown', e => {
    if (!locked() || e.repeat) return
    keys.add(e.code)
    if (e.code === 'KeyE') held = held ? undefined : findTarget()
    if (e.code === 'Space') {
      e.preventDefault()
      if (cast(vector(player.translation()), new T.Vector3(0, -1, 0), 0.9 * unit)) {
        player.setLinvel({ ...player.linvel(), y: 4 * unit }, true)
      }
    }
  }, opts)
  window.addEventListener('keyup', e => keys.delete(e.code), opts)
  window.addEventListener('blur', () => keys.clear(), opts)
  document.addEventListener('pointerlockchange', () => keys.clear(), opts)
  document.addEventListener('pointerlockerror', () => status('Mouse capture denied. Allow pointer lock and click again.'), opts)
  document.addEventListener('mousemove', e => {
    if (!locked()) return
    yaw -= e.movementX * 0.0024
    pitch = T.MathUtils.clamp(pitch - e.movementY * 0.0024, -1.22, 0.88)
  }, opts)
  canvas.addEventListener('click', () => {
    if (!locked()) {
      canvas.requestPointerLock()?.catch(error => status(String(error)))
    } else if (held) {
      held.body.applyImpulse(aim.clone().multiplyScalar(held.body.mass() * unit * 6.5), true)
      avatar.throwObject()
      held = undefined
    }
  }, opts)

  const resize = () => {
    const { clientWidth: w, clientHeight: h } = canvas
    if (w && h) {
      renderer.setSize(w, h, false)
      camera.aspect = w / h
      camera.updateProjectionMatrix()
    }
  }
  const observer = new ResizeObserver(resize)
  observer.observe(canvas)
  resize()
  let previous = performance.now(), pending = world.timestep, frame = 0, last = ''
  function render(now: number) {
    const dt = Math.min((now - previous) / 1000, 0.1)
    previous = now
    camera.rotation.set(pitch, yaw, 0, 'YXZ')
    camera.getWorldDirection(aim)
    pending += dt
    while (pending >= world.timestep) {
      step()
      pending -= world.timestep
    }
    for (const { mesh, body } of items.values()) {
      mesh.position.copy(body.translation())
      mesh.quaternion.copy(body.rotation())
    }
    const feet = vector(player.translation())
    feet.y -= 0.85 * unit
    avatar.root.position.copy(feet)
    avatar.root.rotation.y = yaw
    const v = player.linvel()
    avatar.update(dt, Math.hypot(v.x, v.z) / unit, pitch, !!held)
    shoulder.copy(feet).add(new T.Vector3(0, 1.38 * unit, 0))
    const boom = new T.Vector3(0.52, 0.15, 2.4).applyQuaternion(camera.quaternion)
    const length = boom.length() * unit
    boom.normalize()
    const obstruction = cast(shoulder, boom, length)
    const distance = obstruction ? Math.max(0, obstruction.timeOfImpact - 0.1 * unit) : length
    camera.position.copy(shoulder).addScaledVector(boom, distance)
    avatar.root.visible = distance > 0.72 * unit
    target = held ? undefined : findTarget()
    const hint = !locked() ? 'Click to explore' : held ? held.prop.label + ' · Click to throw · E to drop'
      : target ? 'E to pick up ' + target.prop.label : 'WASD to move · Esc to release mouse'
    if (hint !== last) status(last = hint)
    renderer.render(view, camera)
    frame = requestAnimationFrame(render)
  }
  render(previous)
  const cleanup = () => {
    cancelAnimationFrame(frame)
    events.abort()
    observer.disconnect()
    avatar.dispose()
    if (locked()) document.exitPointerLock()
    releaseScene(view)
    renderer.dispose()
    world.free()
  }
  return { cleanup, tracking: avatar.tracking }
}
