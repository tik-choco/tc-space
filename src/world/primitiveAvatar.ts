// Default avatar built entirely from three.js primitives (no external assets):
// a capsule body plus a sphere head, tinted with the player's profile color.
// Two small eye spheres mark the front (+Z).
import * as THREE from 'three'

export const PRIMITIVE_AVATAR_HEIGHT = 1.55

export type PrimitiveAvatar = {
  group: THREE.Group
  /**
   * Head sphere + eyes as one node, so an immersive (WebXR) pose can move and
   * rotate the whole head. At rest it sits where the head always was.
   */
  head: THREE.Group
  /** Hand proxies (a primitive has no arm bones): hidden until a pose drives them. Order: left, right. */
  hands: [THREE.Group, THREE.Group]
  setColor(color: string): void
  dispose(): void
}

const EYE_COLOR = 0x14161c
const HEAD_REST_Y = 1.32

export function createPrimitiveAvatar(color: string): PrimitiveAvatar {
  const group = new THREE.Group()
  group.name = 'PrimitiveAvatar'

  const bodyMaterial = new THREE.MeshStandardMaterial({ roughness: 0.6, metalness: 0.05 })
  const headMaterial = new THREE.MeshStandardMaterial({ roughness: 0.5, metalness: 0.05 })
  const eyeMaterial = new THREE.MeshStandardMaterial({ color: EYE_COLOR, roughness: 0.35 })

  const bodyGeometry = new THREE.CapsuleGeometry(0.23, 0.62, 6, 16)
  const body = new THREE.Mesh(bodyGeometry, bodyMaterial)
  body.position.y = 0.54
  body.castShadow = true
  group.add(body)

  const head = new THREE.Group()
  head.position.y = HEAD_REST_Y
  group.add(head)

  const headGeometry = new THREE.SphereGeometry(0.21, 20, 16)
  const headMesh = new THREE.Mesh(headGeometry, headMaterial)
  headMesh.castShadow = true
  head.add(headMesh)

  const eyeGeometry = new THREE.SphereGeometry(0.035, 10, 8)
  for (const side of [-1, 1]) {
    const eye = new THREE.Mesh(eyeGeometry, eyeMaterial)
    eye.position.set(side * 0.075, 0.04, 0.185)
    head.add(eye)
  }

  // Hands: a palm block and a ball, same tint as the head so they read as "this player's".
  const palmGeometry = new THREE.BoxGeometry(0.07, 0.03, 0.11)
  const knuckleGeometry = new THREE.SphereGeometry(0.04, 12, 10)
  const makeHand = (): THREE.Group => {
    const hand = new THREE.Group()
    const palm = new THREE.Mesh(palmGeometry, headMaterial)
    // Fingers point +Z, the avatar's forward (a pose quaternion is already in that convention).
    palm.position.z = -0.02
    const ball = new THREE.Mesh(knuckleGeometry, headMaterial)
    ball.position.set(0, 0, 0.04)
    hand.add(palm, ball)
    hand.visible = false
    return hand
  }
  const hands: [THREE.Group, THREE.Group] = [makeHand(), makeHand()]
  group.add(hands[0], hands[1])

  const setColor = (c: string) => {
    const base = new THREE.Color(c)
    bodyMaterial.color.copy(base)
    headMaterial.color.copy(base).lerp(new THREE.Color(0xffffff), 0.35)
  }
  setColor(color)

  return {
    group,
    head,
    hands,
    setColor,
    dispose() {
      bodyGeometry.dispose()
      headGeometry.dispose()
      eyeGeometry.dispose()
      palmGeometry.dispose()
      knuckleGeometry.dispose()
      bodyMaterial.dispose()
      headMaterial.dispose()
      eyeMaterial.dispose()
    },
  }
}
