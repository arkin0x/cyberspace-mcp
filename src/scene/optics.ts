// optics.ts: how ONOSENDAI's world camera sees, as plain numbers and pure
// functions, so a scene drawn here fades, shades and frames as a player's
// screen does. Nothing here draws.
//
// Every number is copied from ONOSENDAI (branch v2, 2026-12-21) and says
// where it came from. When the app changes one, change it here: a scene that
// is off by a fog or a field of view teaches an agent the wrong taste.
//
// Lengths are render cells unless said otherwise. At the zoom 2^0, where a
// walker and a pilot always are, a cell is one gibson. VIEW pulled further
// back than 96 cells has to zoom out, and there a cell is 2^n gibsons
// (zoomFor), which is why far pictures are clearer than their distance says.

/** The page behind the canvas (src/lib/palette.ts BG), sRGB bytes. */
export const BACKGROUND: readonly [number, number, number] = [0x05, 0x07, 0x0d]

// ---- the camera (src/scene/camera.ts, src/store/portraitFov.ts) ------------

/** The angle from top to bottom, degrees, on a screen as wide as tall or wider. */
export const FOV = 55
/** On a phone held upright the app opens the lens as wide as it goes: never past this from top to bottom. */
const FOV_VERTICAL_MAX = 120
/** ... nor past this across. */
const PORTRAIT_FOV_MAX = 100
/** Nothing nearer the camera than this is drawn. */
export const CAMERA_NEAR = 0.05
const CAMERA_FAR = 6000
/** The farthest VIEW's camera stands from what it looks at, at one zoom. */
export const ORBIT_MAX_DISTANCE = 96
/** The nearest. */
export const ORBIT_MIN_DISTANCE = 2

/** The angle from top to bottom, degrees, that a player who changed no setting gets on a screen this shape (lensFov, defaultAcross). */
export function verticalFov(width: number, height: number): number {
  const aspect = width / height
  if (aspect >= 1) return FOV
  const half = Math.PI / 360
  const across = Math.min(PORTRAIT_FOV_MAX, Math.round(Math.atan(Math.tan(FOV_VERTICAL_MAX * half) * aspect) / half))
  return Math.min(FOV_VERTICAL_MAX, Math.atan(Math.tan(across * half) / aspect) / half)
}

/** The near plane for a camera this far from what it looks at (buildZoom.ts cameraNear). */
export function cameraNear(distance: number): number {
  return CAMERA_NEAR * Math.max(1, distance / ORBIT_MAX_DISTANCE)
}

/** The zoom 2^n at which VIEW can stand `gibsons` back from what it looks at. */
export function zoomFor(gibsons: number): number {
  return Math.max(0, Math.ceil(Math.log2(gibsons / ORBIT_MAX_DISTANCE) - 1e-9))
}

/**
 * How high the default body's eye is over its feet, in gibsons
 * (src/lib/avatarEye.ts MARKER_EYE). A visitor may wear another body; this is
 * the one everybody starts with, and a ship's seat looks from the same eye.
 */
export const EYE_OVER_FEET = 0.875

// ---- the fog (src/scene/fog.ts, radialFog.ts) ------------------------------

/** Where the fog begins and where it is black, straight out from the camera. */
export interface Fog { near: number; far: number }

/** WALK's fog, which a ship has too: clear to 80, black at 300, wherever you look. */
export const EYE_FOG: Fog = { near: 80, far: 300 }

/** VIEW's fog, for a camera this far from what it looks at: it follows the zoom. */
export function orbitFog(distance: number): Fog {
  const far = Math.min(CAMERA_FAR * 0.8, 160 + 3.5 * distance)
  return { near: Math.min(40 + 1.5 * distance, far * 0.9), far }
}

/** GLSL's smoothstep. */
export function smoothstep(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)))
  return t * t * (3 - 2 * t)
}

/** The share of its colour a thing keeps in the fog. */
export function fogShare(fog: Fog, distance: number): number {
  return 1 - smoothstep(fog.near, fog.far, distance)
}

// ---- the headlamp (src/scene/headlamp.ts) ----------------------------------

const FACE_FLOOR = 0.9
const DISTANCE_FLOOR = 0.93

/** The share of its colour a face keeps when its normal's part along the view axis is `nz`: a hair darker as it turns away. */
export function facingShare(nz: number): number {
  return FACE_FLOOR + (1 - FACE_FLOOR) * Math.min(1, Math.abs(nz))
}

/** The headlamp's reach for a camera this far from what it looks at (0 for an eye). */
export function headlampReach(distance: number): number {
  return Math.min(ORBIT_MAX_DISTANCE, Math.max(8, distance))
}

/** The share of its colour anything keeps this far from the camera. */
export function distanceShare(distance: number, reach: number): number {
  return DISTANCE_FLOOR + (1 - DISTANCE_FLOOR) * Math.exp(-Math.max(0, distance - reach * 0.75) / (reach * 1.6))
}

// ---- points and glow (src/scene/pointDisc.ts, glowHalos.ts, glowBudget.ts) --

/** How a family of dots looks: a width in cells, held between two widths in screen (CSS) pixels, and how much brighter than its colour the middle is. */
export interface Disc { size: number; minPx: number; maxPx: number; glow: number }
/** The points of an object in points mode that names no point size. */
export const POINT_DISC: Disc = { size: 0.3, minPx: 1.6, maxPx: 10, glow: 1.1 }
/** The dots on the corners of a solid or lines object. */
export const CORNER_DISC: Disc = { size: 0.07, minPx: 0.7, maxPx: 2.4, glow: 0.25 }
/** How solid a corner dot is, times its object's opacity. */
export const CORNER_OPACITY = 0.55
/** Under this radius on screen, CSS pixels, an object's corner dots are left out (src/scene/farCull.ts LITE_BELOW_PX). */
export const CORNERS_BELOW_PX = 24
/** Under this one, a solid, still, opaque thing is drawn as its box in one colour (BOX_BELOW_PX there). */
export const BOX_BELOW_PX = 8

/** What one screen will draw of glow. */
export interface GlowLimits {
  /** Halos in one picture that strangers' objects may have between them. To a player, an agent's objects are a stranger's. */
  halos: number
  /** The most any one of a stranger's objects gets. */
  each: number
  /** Halo area altogether, in screens. */
  screens: number
  /** The largest halo's radius, as a share of the screen's height. */
  largest: number
  /** A halo smaller than this radius, CSS pixels, is not drawn. */
  smallestPx: number
  /** The widest a point with a point size is drawn, CSS pixels. */
  pointMaxPx: number
}
export const GLOW_PHONE: GlowLimits = { halos: 1333, each: 500, screens: 3, largest: 0.25, smallestPx: 2, pointMaxPx: 64 }
export const GLOW_DESKTOP: GlowLimits = { halos: 10_000, each: 2000, screens: 10, largest: 0.4, smallestPx: 2, pointMaxPx: 128 }
/** The narrowest a point with a point size is drawn, CSS pixels. */
export const POINT_MIN_PX = 1.5

// ---- the bloom (src/scene/worldBloom.tsx) ----------------------------------

/** Lines and dots bloom; faces and halos do not. */
export const BLOOM = { levels: 3, intensity: 2.6, radius: 0.85, threshold: 0.001 } as const

// ---- the screens -----------------------------------------------------------

export type Shape = 'phone' | 'wide'

/**
 * The two screens a scene is drawn for, in CSS pixels: a phone held upright, and a laptop. `dots` is how many of the
 * app's own pixels go to one of them (src/lib/tv/broadcast.ts viewDpr caps a phone at 1.5): a line is one of those
 * wide, and the bloom spreads by so many of them.
 */
export const SCREENS: Record<Shape, { width: number; height: number; glow: GlowLimits; dots: number }> = {
  phone: { width: 390, height: 844, glow: GLOW_PHONE, dots: 1.5 },
  wide: { width: 1440, height: 900, glow: GLOW_DESKTOP, dots: 1 },
}

/** Linear light as an sRGB byte, 0 to 255. The app hands palette colours to the screen as linear light, so a mid grey comes out lighter than its number. */
export function toSrgbByte(linear: number): number {
  const c = linear <= 0 ? 0 : linear >= 1 ? 1 : linear
  return 255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055)
}
