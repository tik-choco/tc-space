// What a headset wearer sees of the voice chat (the page's voice panel is not
// visible in VR): their own mic state, always, and who is talking right now.
// It rides the camera below the line of sight, so it also covers people behind
// the wearer. Drawn on a canvas, and only when what it shows changes.
import * as THREE from 'three'
import { t } from '../i18n'
import type { VoiceRow } from '../voice/types'
import type { MicState } from '../ui/uiContract'

export type XrVoice = {
  mic: MicState
  selfSpeaking: boolean
  rows: readonly Pick<VoiceRow, 'name' | 'color' | 'speaking' | 'muted'>[]
}
export type VoiceHudView = {
  mic: MicState
  selfSpeaking: boolean
  /** Who is talking, at most MAX_SPEAKERS; `muted` = we silenced them, so they are drawn dim. */
  speakers: { name: string; color: string; muted: boolean }[]
  /** How many more are talking than fit. */
  more: number
}

const MAX_SPEAKERS = 3

export function voiceHudView(v: XrVoice): VoiceHudView {
  // People we can hear come first, so a muted one never takes the last line from them.
  const talking = v.rows.filter((r) => r.speaking).sort((a, b) => Number(a.muted) - Number(b.muted))
  return {
    mic: v.mic,
    selfSpeaking: v.mic === 'on' && v.selfSpeaking,
    speakers: talking.slice(0, MAX_SPEAKERS).map(({ name, color, muted }) => ({ name, color, muted })),
    more: Math.max(0, talking.length - MAX_SPEAKERS),
  }
}

const PX_W = 768
const ROW_PX = 72
const GAP_PX = 10
const PX_H = (ROW_PX + GAP_PX) * (MAX_SPEAKERS + 1)
/** Makes the text about 2 degrees tall, like the settings panel's. */
const METERS_PER_PX = 0.95 / PX_W
const DISTANCE = 1.3
/** Height of the mic line relative to the eyes: about 25 degrees down, or above the settings panel while that is open. */
const MIC_Y = -0.62
const MIC_Y_MENU = 0.34

const MIC_LOOK: Record<MicState, { fill: string; label: () => string }> = {
  on: { fill: 'rgba(17,94,66,0.94)', label: () => t('voice.micOn') },
  off: { fill: 'rgba(122,32,40,0.94)', label: () => t('voice.micOff') },
  pending: { fill: 'rgba(120,80,10,0.94)', label: () => t('xr.voice.micPending') },
  error: { fill: 'rgba(122,32,40,0.94)', label: () => t('voice.micError') },
}

export class VoiceHud {
  readonly mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>
  /** What is on the panel now. */
  view: VoiceHudView = { mic: 'off', selfSpeaking: false, speakers: [], more: 0 }
  private readonly canvas = document.createElement('canvas')
  private readonly texture: THREE.CanvasTexture
  private drawn = ''

  constructor() {
    this.canvas.width = PX_W
    this.canvas.height = PX_H
    this.texture = new THREE.CanvasTexture(this.canvas)
    this.texture.colorSpace = THREE.SRGBColorSpace
    this.mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(PX_W * METERS_PER_PX, PX_H * METERS_PER_PX),
      new THREE.MeshBasicMaterial({ map: this.texture, transparent: true, depthTest: false, depthWrite: false }),
    )
    this.mesh.renderOrder = 1001 // over the comfort vignette, which would otherwise darken it while walking
    this.mesh.frustumCulled = false
    this.setMenuOpen(false)
  }

  setMenuOpen(open: boolean): void {
    // The mic line is the canvas's bottom row; speakers stack above it.
    const micRow = (PX_H / 2 - ROW_PX / 2) * METERS_PER_PX
    this.mesh.position.set(0, (open ? MIC_Y_MENU : MIC_Y) + micRow, -DISTANCE)
  }

  update(voice: XrVoice): void {
    this.view = voiceHudView(voice)
    // The label is part of the key so a language change is picked up too.
    const key = JSON.stringify([this.view, MIC_LOOK[this.view.mic].label()])
    if (key === this.drawn) return
    this.drawn = key
    this.draw()
  }

  dispose(): void {
    this.mesh.geometry.dispose()
    this.mesh.material.dispose()
    this.texture.dispose()
  }

  private draw(): void {
    const ctx = this.canvas.getContext('2d')
    if (!ctx) return
    const { mic, selfSpeaking, speakers, more } = this.view
    ctx.clearRect(0, 0, PX_W, PX_H)
    ctx.textBaseline = 'middle'
    ctx.textAlign = 'left'
    ctx.font = '600 40px system-ui, sans-serif'
    let y = PX_H - ROW_PX
    const look = MIC_LOOK[mic]
    this.pill(ctx, y, look.label(), look.fill, (x, cy) => drawMic(ctx, x, cy, mic !== 'on'), selfSpeaking)
    speakers.forEach((s, i) => {
      y -= ROW_PX + GAP_PX
      ctx.globalAlpha = s.muted ? 0.55 : 1
      const name = more && i === speakers.length - 1 ? `${s.name} +${more}` : s.name
      this.pill(ctx, y, name, 'rgba(18,22,32,0.92)', (x, cy) => {
        ctx.fillStyle = s.color
        ctx.beginPath()
        ctx.arc(x, cy, 13, 0, Math.PI * 2)
        ctx.fill()
      }, true)
      ctx.globalAlpha = 1
    })
    this.texture.needsUpdate = true
  }

  /** One centred line: icon, text, and sound waves while that person talks. */
  private pill(ctx: CanvasRenderingContext2D, y: number, text: string, fill: string, icon: (x: number, cy: number) => void, waves: boolean): void {
    const iconW = 70
    const wavesW = waves ? 64 : 0
    const label = fit(text, PX_W - iconW - wavesW - 40, (s) => ctx.measureText(s).width)
    const w = iconW + ctx.measureText(label).width + wavesW + 32
    const x = (PX_W - w) / 2
    const cy = y + ROW_PX / 2
    ctx.fillStyle = fill
    ctx.beginPath()
    ctx.roundRect(x + 2, y + 2, w - 4, ROW_PX - 4, ROW_PX / 2 - 2)
    ctx.fill()
    if (waves) {
      ctx.strokeStyle = '#7dffbf'
      ctx.lineWidth = 4
      ctx.stroke()
      ctx.fillStyle = '#7dffbf'
      ;[16, 32, 22].forEach((h, i) => ctx.fillRect(x + w - wavesW - 8 + i * 14, cy - h / 2, 7, h))
    }
    icon(x + 38, cy)
    ctx.fillStyle = '#ffffff'
    ctx.fillText(label, x + iconW, cy + 2)
  }
}

/** Shortens `text` with an ellipsis until it is no wider than `max`. */
export function fit(text: string, max: number, measure: (s: string) => number): string {
  if (measure(text) <= max) return text
  const chars = [...text]
  while (chars.length > 0 && measure(`${chars.join('')}…`) > max) chars.pop()
  return `${chars.join('')}…`
}

function drawMic(ctx: CanvasRenderingContext2D, x: number, cy: number, crossed: boolean): void {
  ctx.fillStyle = ctx.strokeStyle = '#ffffff'
  ctx.lineWidth = 4
  ctx.lineCap = 'round'
  ctx.beginPath()
  ctx.roundRect(x - 7, cy - 22, 14, 26, 7)
  ctx.fill()
  ctx.beginPath()
  ctx.arc(x, cy - 2, 14, 0, Math.PI)
  ctx.moveTo(x, cy + 12)
  ctx.lineTo(x, cy + 20)
  ctx.stroke()
  if (!crossed) return
  ctx.beginPath()
  ctx.moveTo(x - 18, cy - 20)
  ctx.lineTo(x + 18, cy + 18)
  ctx.stroke()
}
