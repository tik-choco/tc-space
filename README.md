# TC Space (tc-space)

[English](README.md) · [日本語](README.ja.md) · [简体中文](README.zh.md)

A P2P metaverse built only from assets that are safe to release publicly (successor to tc-vrsns).

Live: https://tik-choco.github.io/tc-space/

> This repository was formerly named `tc-vrsns2`. Storage keys, the IndexedDB
> name, P2P room names, and shared-bus identifiers keep the `tc-vrsns2` /
> `vrsns2` prefix on purpose, so existing local data and peers on older builds
> stay compatible.

- Preact + Vite + TypeScript
- mistlib (P2P/WASM) for state sync, text chat, and voice chat (live audio tracks)
- Walk/run motions are first-party clips made by tik-choco (from tc-vrsns); all other animation (idle/jump/fall) is **procedurally generated** in code. The default avatar is built from primitives — the repository ships no third-party models or motions
- Content management is compatible with tc-storage (defensively reads `tc-storage-snapshot-v1`, fetches VRM bytes by CID)
- VRM / profile / DID follow the data-contracts spec (`protocol/docs/data-contracts`) and interoperate with tc-storage, tc-pdf-viewer, tc-translate, tc-note, tc-chat, and tc-vrm-viewer (shared OPFS/mistlib store on the same origin)
- Render loop uses `renderer.setAnimationLoop` — shared with WebXR (see [Immersive VR](#immersive-vr))

## Role

TC Space is the shared space, not a character runtime.

- It reads tc-town's `character-index` shared-bus topic **read-only**
  (`src/interop/townCharacters.ts`) and never writes back to it — tc-town
  alone is the character source of record.
- From that roster it only equips the VRM as an avatar (`src/ui/panels/AvatarPanel.tsx`,
  `session.equipTownCharacter`); persona/voice fields carried in the topic are
  not consumed.
- **No AI runtime lives here.** There is no LLM/inference call in this
  repository; holding a conversation as a character is out of scope for
  TC Space.

## Architecture

| Layer | Path | Role |
|---|---|---|
| world | `src/world/` | three.js + @pixiv/three-vrm. Scene, character controls, procedural animation, remote player interpolation |
| net | `src/net/` | `RoomSession` — room join, state sync (AOI/updatePosition), chat, voice. All peer input is validated |
| storage/profile | `src/storage/` `src/profile/` `src/interop/` | Verbatim copies + adaptations per the data-contracts spec |
| ui | `src/ui/` `src/app.tsx` | Preact shell. `useSession` is the single integration point |
| shared | `src/shared/types.ts` `src/lib/mistNode.ts` | Cross-layer contract types and the MistNode singleton (one node per page) |

## Development

```sh
npm install
cp .env.example .env   # Optional: MISTLIB_LOCAL for local engine development
npm run dev
```

The engine and JS wrapper come from npm: `@tik-choco/mistlib` and `@tik-choco/mistlib-web`. The deploy ships the locked versions, or the latest wrapper and the engine it supports once that engine is newer.

Branches: `main` (release) / `develop` (work).

## Immersive VR

Experimental: checked with an emulated headset only, not yet on a real one. Separate from
the tabletop AR below.

Open TC Space over HTTPS (or `localhost`) in the headset's browser, join a room, and press
**Enter VR**. The button appears only where the browser reports `immersive-vr` support.
People in the same room on a PC or phone see your head and both hands move.

| Input | Action |
|---|---|
| Left stick | Walk, relative to where you look (2.2 m/s) |
| Right stick | Turn in 30° steps |
| Right A | Jump |
| Left X | Microphone on/off |
| B / Y | Settings: smooth or teleport movement, snap or smooth turning, exit |
| Trigger | Interact with the object you point at |

Low in your view, the headset shows your microphone (on, off, waiting for permission, error)
and the names of the people talking, including anyone behind you. While the settings are
open it moves above them.

With teleport movement, push the left stick forward to aim and release it to go. The edges
of the view darken while the stick moves you. Walking around your real room moves the
avatar by the same distance. Hand tracking without controllers shows your hands, but
movement needs controllers.

The default avatar shows a head and two hands. On a VRM, the arms follow your hands; the
legs, spine and wrists keep the normal animation. Head and hand positions go only to
people in the room, as `MSG_POSE` (`0x0d`, about 18 per second). Older builds ignore it and
still see where you stand.

When you join a room, you are placed about two metres from the people already there, facing
them. Once you move or look around yourself, you are not placed again.
`npm run test:e2e:newcomers` follows a PC, a phone and an emulated headset from the first
page to a conversation.

`npm run test:e2e:immersive` checks a build with an emulated Quest 3 (iwer), a PC and a
phone in one room.

## Voice

Voices come from where each person stands: full volume within 8 m, fading to silence at
60 m. Open the participant count at the top left to see who is speaking and to set each
person's volume (0–200%) or mute them. These settings affect only what you hear and last
until you reload the page.

Your voice goes only to the people in your room. It stops at once when somebody leaves or
changes rooms. When a connection just dies, it stops as soon as WebRTC notices (about 6–8
seconds in our test), and goes on once they are back.

`npm run test:e2e:voice` checks this with a synthetic microphone, and
`npm run test:e2e:voice-leave` checks leaving, changing rooms and losing the connection.

## Real-space mode (tabletop AR)

One resident lives on your desk, where you tapped it or on a printed marker. Open it
from the join form or directly with `?mode=real-space`. Code: `src/realspace/`.

1. Run `npm ci && npm run build && npm run preview`, then open
   `http://localhost:4173/?mode=real-space`.
2. Open the marker from the start card, print it at 100% (the black square is 80 mm
   wide) and lay it flat with the arrow pointing toward you.
3. Start the camera and send the resident to the usual seat or the lamp. Hide the
   marker and the overlay disappears; show it again and the resident is where it was.
4. Refuse the camera, or choose 3D, to see the same resident without AR.

Browsers only allow the camera over HTTPS or on `localhost`. To try an Android
phone, forward port 4173 over USB (`chrome://inspect` → Port forwarding) and open
the `localhost` URL on the phone. An iPhone needs an HTTPS host.

- The resident is a tc-town character whose VRM is already in this browser's shared
  library, or a built-in stand-in. Nothing is fetched over P2P.
- The normal app is not running in this mode: no room, discovery, microphone, or
  sending of video. Closing the mode stops the camera and does not rejoin a room.
- The marker defines the coordinates (1 unit = 10 cm at the printed size). The field
  of view is assumed to be 62° along the long side of the image, so the overlay may
  be slightly off on cameras that differ.
- External brains connect through `src/realspace/residentPort.ts` only: the commands
  are `goto` (`seat` / `lamp`) and `wait`, and snapshots carry no camera data. No
  transport is attached yet. With `?mode=real-space&debug` you can try it in the
  console: `__tcRealSpace.port.dispatch({ v: 1, type: 'goto', spot: 'lamp' })`.
- `npm run test:e2e:realspace` checks a production build with a simulated camera.

### AR without a marker (Chrome on Android)

Experimental: it has only been checked with a simulated device, not on a real phone yet.

It needs a phone that supports [ARCore](https://developers.google.com/ar/devices), and a
Chrome whose WebXR supports `immersive-ar` sessions with both `hit-test` (finding the desk)
and `dom-overlay` (showing the buttons over the camera). The page must be on HTTPS or on
`localhost` (port forwarding as above). The start card then shows **Start AR without a
marker (experimental)**. If `hit-test` or `dom-overlay` turns out to be missing when you
start, the resident is shown in 3D instead.

1. Move the phone slowly over the desk until a ring appears, then tap where the room
   should stand. Its front turns toward you, at the same 1 unit = 10 cm as the marker.
2. The seat, the lamp and Errands work as usual. **Choose another place** starts over.
3. While the phone loses track of the desk, the resident is hidden and waits. Leaving AR
   (the back button, or hiding the page) shows the same resident in 3D.

- The page asks for `hit-test`, `dom-overlay` and, if available, `anchors`. It does not
  ask for camera pixels or depth, so it never receives them.
- The tapped place is kept in memory only and is gone when AR ends. It is neither stored
  nor sent; MISTL still gets only `seat` or `lamp`. Two phones do not share one physical place.
- Not available on iPhone; use the marker there.
- `npm run test:e2e:webxr` checks a production build with a simulated WebXR device and a
  simulated MISTL. It says nothing about tracking on a real phone.

### MISTL Companion

Real-space mode can show one companion kept by a
[MISTL](https://github.com/tik-choco/mistl/blob/develop/docs/companion.md) daemon: hand it
a memo, close the page, and find the envelope later, in any paired browser. Code:
`src/companion/`.

1. On the MISTL machine, create an OpenClaw VM and a companion, then run
   `mistl companion pair ID --device NAME` once for each browser.
2. Add this page's origin (for example `http://localhost:4173`) to
   `companion.allowed_origins`. This needs a MISTL that has the setting: `develop` at
   [`131835f`](https://github.com/tik-choco/mistl/commit/131835f) or later. Releases up to
   v0.4.0-beta.1 do not have it.
3. Open real-space mode → **Errands**, then enter the address (default
   `http://127.0.0.1:6478`) and that browser's device token.

- A memo is sent only after you confirm its preview. Nothing in the envelope or the
  conversation is made up here: without a live VM the panel says "request only".
- While connected, the resident's place (`seat` or `lamp`) is the daemon's: choose it in
  one browser and it is the same in every paired one. Only that name is shared, and the
  VM and the Board never get it. Coordinates, a stop on the way, appearance, camera and
  voice stay in the browser.
- Without a connection, or with a daemon that does not report `spot`, the place is kept
  per browser as before. Moves made while the daemon is unreachable are local too, and
  its place wins when it is back.
- Only the address and the token are saved here (`tc-vrsns2:companion-v1`); the memo,
  envelope and conversation always come from the daemon. Disconnecting deletes the token.
- `npm run test:e2e:companion` runs the flow in two separate browsers against a real
  daemon and VM. The setup is at the top of `scripts/e2e-companion.mjs`.

## Networking

- Signaling: mistlib Nostr mode with an app-specific invite namespace; the relay
  list is fetched from mistlib's default relay list URL
  (`https://data.tik-choco.com/server/relays.json`). No dedicated signaling
  server is required.
- Peer discovery follows the tc-vrsns pattern: NEIGHBORS/OVERLAY/AOI events plus
  a 500 ms `getNeighbors()` presence poll; `aoiRange` is widened to 64 before
  `joinRoom` (mistlib's default of 10 culls peers early).
- The local player state streams continuously at ~10 Hz over unreliable
  delivery (doubles as the liveness signal); `updatePosition` feeds the AOI
  overlay at ~1 Hz.
- Cross-version compatibility shims (see `unwrapEnvelope` in
  `src/net/protocol.ts`): mistlib builds before the mistlib-dev#16 fix
  double-wrap app payloads in their overlay envelope, so inbound frames are
  defensively unwrapped app-side (a no-op with the fixed npm engine); and
  because targeted RELIABLE sends jam in those builds' seq-reorder buffers,
  chat/profile go out as seq-free reliable *broadcasts* and targeted hellos as
  unreliable sends with an app-level retry loop — both correct on every build.
- E2E verification: `npm run test:e2e` (Playwright; two headless browsers join
  a real room over Nostr signaling + WebRTC and assert discovery, position
  sync, and chat). Needs network access; not run in CI.
- The built page carries a Content-Security-Policy (`vite.config.ts`; the dev
  server does not). After adding a feature that loads scripts, workers or
  WebAssembly, run `npm run build && npm run test:e2e:csp`; it uses no network.

## Web Storage keys

- Shared localStorage (no prefix, kept exact): `tc-shared-profile-cid-v1`, `tc-shared-profile-v1`
- Read-only foreign localStorage: `tc-storage-snapshot-v1`
- App-local localStorage: `tc-vrsns2:profile-v1` (name/color/avatar CID), `tc-vrsns2:room-v1` (last room)
- App-local localStorage for VR comfort settings: `tc-vrsns2:xr-prefs-v1` (movement and turning mode)
- App-local localStorage for real-space mode: `tc-vrsns2:real-space-v1` (resident ID and position)
- App-local localStorage for the MISTL Companion connection: `tc-vrsns2:companion-v1` (address and device token)
- App-local **sessionStorage**: `tc-vrsns2:node-id` — per-tab on purpose; a
  localStorage node id would be shared by every tab of the origin, and two
  tabs with the same id drop each other's messages as "self"

Note: dev servers run on per-port origins, so localStorage/OPFS are NOT shared across apps in dev. Verify interop on same-origin static hosting.

## License

This repository is licensed under the [Mozilla Public License 2.0](LICENSE)
(the same license as mistlib, installed from npm alongside `@tik-choco/mistlib-web`).

Motion clips in `public/animations/` (walk/run) are first-party works created
by tik-choco and are covered by this repository's license. The repository
does not include any VRM models or third-party motion assets. VRM models loaded
by users are subject to their own license terms (the app surfaces each model's
VRM meta license information).

### Third-Party Licenses

- [three.js](https://github.com/mrdoob/three.js) — MIT License
- [@pixiv/three-vrm](https://github.com/pixiv/three-vrm) — MIT License
- [js-aruco2](https://github.com/damianofalcioni/js-aruco2) — MIT License
- [preact](https://github.com/preactjs/preact) — MIT License
- [lucide](https://github.com/lucide-icons/lucide) — ISC License
