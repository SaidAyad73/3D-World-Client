import * as T from 'three'
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js'

// Joint origins use MediaPipe Pose landmark indices. Forward is local -Z.
export function createAvatar() {
  const root = new T.Group()
  const landmarks = new Map<number, T.Group>()
  const fabric = new T.MeshStandardMaterial({ color: '#1e3948', roughness: 0.86 })
  const jacket = new T.MeshStandardMaterial({ color: '#d76a39', roughness: 0.78 })
  const trim = new T.MeshStandardMaterial({ color: '#e6e2d9' })
  const skin = new T.MeshStandardMaterial({ color: '#b97755' })
  const hair = new T.MeshStandardMaterial({ color: '#28211f' })

  function joint(parent: T.Object3D, x: number, y: number, z: number, index?: number) {
    const pivot = new T.Group()
    pivot.position.set(x, y, z)
    parent.add(pivot)
    if (index !== undefined) landmarks.set(index, pivot)
    return pivot
  }

  function part(parent: T.Object3D, material: T.Material, w: number, h: number,
                d: number, y: number, z = 0) {
    const mesh = new T.Mesh(new RoundedBoxGeometry(w, h, d, 3, Math.min(w,h,d) * 0.4), material)
    mesh.position.set(0, y, z)
    mesh.castShadow = true
    parent.add(mesh)
    return mesh
  }

  const body = joint(root, 0, 0.87, 0)
  part(body, fabric, 0.35, 0.2, 0.23, 0.02)
  part(body, jacket, 0.425, 0.52, 0.27, 0.27)
  part(body, fabric, 0.37, 0.1, 0.26, 0.075)
  part(body, trim, 0.3, 0.105, 0.28, 0.49)
  const head = joint(body, 0, 0.53, 0)
  part(head, skin, 0.245, 0.29, 0.245, 0.14)
  part(head, hair, 0.262, 0.19, 0.255, 0.225, 0.015)
  part(head, hair, 0.22, 0.17, 0.09, 0.145, 0.09)
  part(joint(head, 0, 0.12, -0.12, 0), skin, 0.04, 0.045, 0.04, 0)
  // Small canvas pack with a flap and two webbing straps.
  part(body, fabric, 0.29, 0.33, 0.145, 0.285, 0.14)
  part(body, trim, 0.245, 0.09, 0.04, 0.36, 0.204)

  const sides = [-1, 1].map((side, i) => {
    part(joint(body, side * 0.145, 0.41, 0.11), fabric, 0.05, 0.21, 0.085, 0)
    const hip = joint(body, side * 0.096, 0, 0, 23 + i)
    part(hip, fabric, 0.16, 0.44, 0.18, -0.19)
    const knee = joint(hip, 0, -0.385, 0, 25 + i)
    part(knee, fabric, 0.135, 0.405, 0.15, -0.18)
    const ankle = joint(knee, 0, -0.38, 0, 27 + i)
    part(ankle, trim, 0.15, 0.133, 0.265, -0.038, -0.05)
    joint(ankle, 0, -0.08, 0.08, 29 + i)
    joint(ankle, 0, -0.08, -0.18, 31 + i)
    const shoulder = joint(body, side * 0.247, 0.435, 0, 11 + i)
    part(shoulder, jacket, 0.142, 0.34, 0.158, -0.132)
    const elbow = joint(shoulder, 0, -0.286, 0, 13 + i)
    part(elbow, jacket, 0.126, 0.257, 0.134, -0.105)
    part(elbow, trim, 0.125, 0.063, 0.136, -0.214)
    const wrist = joint(elbow, 0, -0.255, 0, 15 + i)
    part(wrist, skin, 0.103, 0.15, 0.12, -0.035)
    return { side, hip, knee, shoulder, elbow }
  })

  let phase = 0, walk = 0, reach = 0, throwTime = 0
  function update(dt: number, speed: number, pitch: number, holding: boolean) {
    walk = T.MathUtils.damp(walk, Math.min(1, speed / 1.8), 14, dt)
    phase += dt * (6 + speed * 1.5)
    throwTime = Math.max(0, throwTime - dt)
    reach = T.MathUtils.damp(reach, holding || throwTime > 0 ? 1 : 0, 18, dt)
    body.position.y = 0.87 + 0.036 * Math.abs(Math.sin(phase)) * walk
    head.rotation.x = pitch * 0.5
    for (const { side, hip, knee, shoulder, elbow } of sides) {
      const stride = side * Math.sin(phase) * walk
      hip.rotation.x = stride * 0.56 + 0.1 * walk
      knee.rotation.x = Math.min(0, side * Math.cos(phase)) * walk * 0.66
      shoulder.rotation.x = T.MathUtils.lerp(-stride * 0.47, 1.25 + pitch, reach)
      elbow.rotation.x = throwTime > 0 ? 0.15 : 0.18 + 0.49 * reach
    }
  }
  return { root, landmarks, update, throwObject: () => { throwTime = 0.18 } }
}
