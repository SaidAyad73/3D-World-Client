/**
 * Avatar loading, live MediaPipe tracking integration, torso-lean locomotion input, and UI monitor snapshots.
 */
import * as T from 'three'
import { loadAvatar } from './avatar_rig/avatarRuntime.js'
import { Member5Session } from './avatar_rig/member5.js'
import { LiveSocket } from './avatar_rig/liveSocket.js'

/** Normalized locomotion and grab input derived from live body tracking. */
export interface TrackingInput {
  moveX: number
  moveZ: number
  grabbing: boolean
  active: boolean
  calibrated: boolean
}

/** Snapshot of connection, calibration, and landmark state for the tracking overlay monitor. */
export interface TrackingMonitorSnapshot {
  connected: boolean
  inFrame: boolean
  orientationConfirmed: boolean
  mismatch: boolean
  calibrationSamples: number
  calibrationTarget: number
  calibrated: boolean
  leftHand: boolean
  rightHand: boolean
  label: string
  level: 'idle' | 'warn' | 'ok'
  width: number
  height: number
  keypoints: number[][] | null
  hands: { left: { x: number; y: number; z: number }[]; right: { x: number; y: number; z: number }[] } | null
}

/** Imperative controls exposed to the UI for managing the live tracking WebSocket and calibration. */
export interface TrackingController {
  connect: (url: string) => void
  disconnect: () => void
  recalibrate: () => void
  isConnected: () => boolean
  getMonitor: () => TrackingMonitorSnapshot
}

interface LandmarkFrame {
  worldKeypoints: number[][] | null
  keypoints: number[][]
  bodyDetected: boolean
  image?: { width: number; height: number }
  hands?: { left: { x: number; y: number; z: number }[]; right: { x: number; y: number; z: number }[] }
}

const COCO_LEFT_SHOULDER = 5
const COCO_RIGHT_SHOULDER = 6
const COCO_LEFT_HIP = 11
const COCO_RIGHT_HIP = 12
const MIN_VISIBILITY = 0.5
const CALIBRATION_SAMPLES = 8
const WORLD_DEADZONE = 0.035
const WORLD_FULL_LEAN = 0.14
const IMAGE_DEADZONE = 0.025
const IMAGE_FULL_LEAN = 0.1
const POSE_FRESH_MS = 750

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v))
}

/** Maps an axis offset to `[-1, 1]` using a deadzone and full-deflection threshold. */
function shapeAxis(value: number, deadzone: number, full: number): number {
  const mag = Math.abs(value)
  if (mag <= deadzone) return 0
  return Math.sign(value) * clamp((mag - deadzone) / (full - deadzone), 0, 1)
}

/** Computes shoulder-minus-hip lean offset in metric world space when visible, or image-space X fallback. */
function torsoOffset(frame: LandmarkFrame | null): { x: number; z: number; world: boolean } | null {
  if (!frame || !frame.bodyDetected) return null

  const world = frame.worldKeypoints
  if (world) {
    const ls = world[COCO_LEFT_SHOULDER]
    const rs = world[COCO_RIGHT_SHOULDER]
    const lh = world[COCO_LEFT_HIP]
    const rh = world[COCO_RIGHT_HIP]
    if (ls && rs && lh && rh && Math.min(ls[3], rs[3], lh[3], rh[3]) >= MIN_VISIBILITY) {
      const shoulderX = (ls[0] + rs[0]) * 0.5
      const shoulderZ = (ls[2] + rs[2]) * 0.5
      const hipX = (lh[0] + rh[0]) * 0.5
      const hipZ = (lh[2] + rh[2]) * 0.5
      return { x: shoulderX - hipX, z: shoulderZ - hipZ, world: true }
    }
  }

  const img = frame.keypoints
  const ls = img[COCO_LEFT_SHOULDER]
  const rs = img[COCO_RIGHT_SHOULDER]
  const lh = img[COCO_LEFT_HIP]
  const rh = img[COCO_RIGHT_HIP]
  if (ls && rs && lh && rh && Math.min(ls[2], rs[2], lh[2], rh[2]) >= MIN_VISIBILITY) {
    const shoulderX = (ls[0] + rs[0]) * 0.5
    const hipX = (lh[0] + rh[0]) * 0.5
    return { x: -(shoulderX - hipX), z: 0, world: false }
  }

  return null
}

/**
 * Loads the Mixamo avatar rig, binds a live tracking session and WebSocket client,
 * and returns the scene root, animation updater, tracking input reader, and monitor controls.
 */
export async function createAvatar(
  assetUrl = `${import.meta.env.BASE_URL}assets/mixamo.glb`,
  onTrackingStatus?: (status: string) => void,
) {
  const runtime = await loadAvatar(assetUrl)
  runtime.root.traverse((node: T.Object3D) => {
    if (node instanceof T.Mesh) {
      node.castShadow = true
      node.receiveShadow = true
    }
  })

  // Mixamo GLB faces +Z; client world forward is -Z.
  const root = new T.Group()
  runtime.root.rotation.y = Math.PI
  root.add(runtime.root)

  const session = new Member5Session(runtime, { width: 640, height: 480, mirrored: true })
  let connected = false
  let lastLandmarksAt = -Infinity
  let throwTime = 0

  // Relative torso baseline for landmark-driven movement.
  let neutralSamples: { x: number; z: number; world: boolean }[] = []
  let neutral: { x: number; z: number; world: boolean } | null = null

  function resetBaseline() {
    neutralSamples = []
    neutral = null
  }

  function updateBaseline(offset: { x: number; z: number; world: boolean }) {
    if (neutral && neutral.world !== offset.world) {
      resetBaseline()
    }
    if (neutral) return
    neutralSamples.push(offset)
    if (neutralSamples.length >= CALIBRATION_SAMPLES) {
      const sameSpace = neutralSamples.filter(s => s.world === offset.world)
      const count = sameSpace.length || 1
      neutral = {
        x: sameSpace.reduce((sum, s) => sum + s.x, 0) / count,
        z: sameSpace.reduce((sum, s) => sum + s.z, 0) / count,
        world: offset.world,
      }
      onTrackingStatus?.('Tracking ready (calibrated)')
    } else {
      onTrackingStatus?.(`Calibrating ${neutralSamples.length}/${CALIBRATION_SAMPLES}`)
    }
  }

  const socket = new LiveSocket({
    onMessage: (message: unknown) => {
      const now = performance.now()
      const accepted = session.accept(message, now)
      if (!accepted) return
      const msg = message as { type?: string }
      if (msg.type === 'landmarks') {
        lastLandmarksAt = now
        const offset = torsoOffset(session.lastLandmarks as LandmarkFrame | null)
        if (offset && session.calibrator.confirmed && !session.calibrator.mismatch) {
          updateBaseline(offset)
        }
      }
    },
    onStatus: (status: string) => {
      connected = status === 'Connected'
      if (!connected && (status === 'Disconnected' || status.startsWith('Connection error'))) {
        session.reset()
        resetBaseline()
        lastLandmarksAt = -Infinity
      }
      onTrackingStatus?.(status)
    },
  })

  function getTrackingInput(): TrackingInput {
    const now = performance.now()
    const freshPose = connected && now - lastLandmarksAt <= POSE_FRESH_MS
    const ctrl = session.lastControl as
      | { action: string; grabbing: boolean; tracking_ok: boolean; direction: { x: number; y: number; z: number } }
      | null

    if (!connected || (!freshPose && !ctrl)) {
      return { moveX: 0, moveZ: 0, grabbing: false, active: false, calibrated: false }
    }

    const offset = freshPose ? torsoOffset(session.lastLandmarks as LandmarkFrame | null) : null
    let moveX = 0
    let moveZ = 0

    if (offset && neutral && offset.world === neutral.world) {
      const dead = offset.world ? WORLD_DEADZONE : IMAGE_DEADZONE
      const full = offset.world ? WORLD_FULL_LEAN : IMAGE_FULL_LEAN
      // Avatar-local world basis: +X is avatar left, +Z is toward camera (back).
      // Client drive basis: +X is right, -Z is forward.
      moveX = shapeAxis(-(offset.x - neutral.x), dead, full)
      moveZ = shapeAxis(offset.z - neutral.z, dead, full)
    } else if (ctrl && ctrl.tracking_ok) {
      moveX = clamp(ctrl.direction.x, -1, 1)
      moveZ = clamp(-ctrl.direction.z, -1, 1)
    }

    const grabbing = Boolean(ctrl && ctrl.action !== 'release' && ctrl.grabbing)
    return {
      moveX,
      moveZ,
      grabbing,
      active: true,
      calibrated: neutral !== null,
    }
  }

  function update(dt: number, speed: number, _pitch: number, holding: boolean) {
    throwTime = Math.max(0, throwTime - dt)
    const now = performance.now()
    const freshPose = connected && now - lastLandmarksAt <= POSE_FRESH_MS

    if (connected) {
      session.tick(now)
      if (!freshPose && !session.lastControl) {
        runtime.setState(holding ? 'grab' : speed > 0.12 ? 'move' : 'idle', 'Right')
      }
    } else if (throwTime > 0) {
      runtime.setState('interact', 'Right')
    } else {
      runtime.setState(holding ? 'grab' : speed > 0.12 ? 'move' : 'idle', 'Right')
    }

    runtime.update(dt)
  }

  function getMonitor(): TrackingMonitorSnapshot {
    const now = performance.now()
    const fresh = connected && now - lastLandmarksAt <= POSE_FRESH_MS
    const frame = fresh ? (session.lastLandmarks as LandmarkFrame | null) : null
    const inFrame = Boolean(frame?.bodyDetected)
    const leftHand = Boolean(frame?.hands?.left?.length === 21)
    const rightHand = Boolean(frame?.hands?.right?.length === 21)
    const width = frame?.image?.width || 640
    const height = frame?.image?.height || 480

    let label = 'Disconnected'
    let level: 'idle' | 'warn' | 'ok' = 'idle'
    if (connected) {
      if (!fresh) {
        label = 'Waiting for camera'
        level = 'warn'
      } else if (!inFrame) {
        label = 'Not in frame'
        level = 'warn'
      } else if (session.calibrator.mismatch) {
        label = 'Side mismatch'
        level = 'warn'
      } else if (!session.calibrator.confirmed) {
        label = session.calibrator.status ?? 'Face camera to calibrate'
        level = 'warn'
      } else if (!neutral) {
        label = `Calibrating ${neutralSamples.length}/${CALIBRATION_SAMPLES}`
        level = 'warn'
      } else {
        const hands = leftHand && rightHand ? 'L+R' : leftHand ? 'L' : rightHand ? 'R' : 'no hands'
        label = `In frame · ${hands}`
        level = 'ok'
      }
    }

    return {
      connected,
      inFrame,
      orientationConfirmed: Boolean(session.calibrator.confirmed && !session.calibrator.mismatch),
      mismatch: Boolean(session.calibrator.mismatch),
      calibrationSamples: neutral ? CALIBRATION_SAMPLES : neutralSamples.length,
      calibrationTarget: CALIBRATION_SAMPLES,
      calibrated: neutral !== null,
      leftHand,
      rightHand,
      label,
      level,
      width,
      height,
      keypoints: inFrame && frame ? frame.keypoints : null,
      hands: frame?.hands ?? null,
    }
  }

  const tracking: TrackingController = {
    connect: (url: string) => socket.connect(url),
    disconnect: () => socket.disconnect(),
    recalibrate: () => {
      resetBaseline()
      session.configure({ width: 640, height: 480, mirrored: true })
      onTrackingStatus?.('Face camera to recalibrate')
    },
    isConnected: () => connected,
    getMonitor,
  }

  return {
    root,
    runtime,
    tracking,
    getTrackingInput,
    update,
    throwObject: () => {
      throwTime = 0.25
    },
    dispose: () => {
      socket.disconnect()
      session.reset()
    },
  }
}
