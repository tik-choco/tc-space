// Production wiring for src/avatar/share.ts (kept apart so share.ts and its
// tests stay free of IndexedDB / mistlib imports).
import { libraryTermsByChecksum, sha256Hex, vrmBytesByChecksum } from '../interop/vrmLibrary'
import { publishVrmBytes } from '../storage/vrmSource'
import type { ShareDeps } from './share'

export const defaultShareDeps: ShareDeps = {
  libraryTerms: libraryTermsByChecksum,
  libraryBytes: vrmBytesByChecksum,
  publish: publishVrmBytes,
  sha256: sha256Hex,
}
